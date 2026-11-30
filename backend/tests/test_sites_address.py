"""A page's address: new_address_in, and what a one-list restore does with it."""

import json
import sqlite3
from urllib.parse import urlsplit

import pytest

from backend import backup, db, lists, sites
from backend.tests.conftest import confirm_list
from backend.tests.test_mcp import anyio_backend, app, http  # noqa: F401 (fixtures)
from backend.tests.test_sites import acct, served  # noqa: F401 (fixtures)
from scripts import restore_list

pytestmark = pytest.mark.anyio


@pytest.fixture()
def lid(acct, monkeypatch):  # noqa: F811
    monkeypatch.setenv("SITES_CONTENT_DOMAIN", "content.example")
    confirm_list(acct["id"])
    with db.transaction() as conn:
        conn.execute("UPDATE lists SET sites_own_host = 1 WHERE id = ?", (acct["id"],))
    return acct["id"]


def make(lid, name="store"):
    page = sites.publish(lid, "<p>x</p>", "html", name=name, data="owner")
    sites.add_record(page["id"], "owner", {"kind": "template"}, list_id=lid)
    return page["id"]


def row(i):
    return dict(db.get_db().execute("SELECT * FROM sites WHERE id = ?", (i,)).fetchone())


def move(lid, *ids):
    with db.transaction() as conn:
        for i in ids:
            sites.new_address_in(conn, lid, i)


def restore(snapshot, lid):
    restore_list.restore(snapshot, lid, db.db_path())


async def answers(http, r):  # noqa: F811
    """What each form of the address in `r` (a row as it was) answers: the path, its data read and owner
    write, the bare code, the own host (plain, and to a browser holding a cached copy) and data there."""
    short, own = {"Host": urlsplit(sites._path_address(r)).netloc}, {"Host": f"{r['host']}.content.example"}
    path, query = f"/{r['name']}-{r['code']}", "?by=owner&since-id=0&last=20"
    write = {**short, "X-Owner-Key": r["owner_key"] or "none"}
    return [
        (await http.get(path, headers=short)).status_code,
        (await http.get(f"{path}/data{query}", headers=short)).status_code,
        (await http.post(f"{path}/data", headers=write, content=json.dumps({"kind": "x"}))).status_code,
        (await http.get(f"/{r['code']}/data{query}", headers=short)).status_code,
        (await http.get("/", headers=own)).status_code,
        (await http.get("/", headers={**own, "If-None-Match": "*"})).status_code,
        (await http.get(f"/data{query}", headers=own)).status_code,
    ]


GONE = [404] * 7
UP = [302, 200, 200, 404, 200, 304, 404]  # no bare code (the name is part of the path), no data on the own host


async def test_a_moved_page_answers_only_at_its_new_address(http, lid):  # noqa: F811
    page = make(lid)
    sites.owner_key(lid, page, "rotate")
    old = row(page)
    assert await answers(http, old) == UP
    move(lid, page)
    new = row(page)
    assert await answers(http, old) == GONE and await answers(http, new) == UP
    assert new["owner_key"] == old["owner_key"] and new["data_records"] == old["data_records"] + 1  # the UP write


async def test_a_read_past_its_lookup_shows_nothing_after_a_move(lid, monkeypatch):
    page = make(lid)
    old, found = row(page), sites._data_page

    def moved_after(path, **kw):
        r = found(path, **kw)
        move(lid, page)
        return r

    monkeypatch.setattr(sites, "_data_page", moved_after)
    assert sites.page_data(f"{old['name']}-{old['code']}", [("by", "owner"), ("since-id", "0")])["records"] == []


async def test_a_moved_page_keeps_its_name_in_its_new_host(lid):
    page = make(lid, "setup")
    old = row(page)
    move(lid, page)
    assert row(page)["host"].startswith("setup-") and row(page)["host"] != old["host"]


async def test_a_restore_from_before_the_move_does_not_bring_the_old_address_back(http, lid, capsys):  # noqa: F811
    page = make(lid)
    sites.owner_key(lid, page, "rotate")
    old, snapshot = row(page), backup.snapshot()
    move(lid, page)
    new = row(page)
    restore(snapshot, lid)
    assert await answers(http, old) == GONE
    assert (row(page)["code"], row(page)["host"]) == (new["code"], new["host"])
    assert (await answers(http, {**new, "owner_key": None}))[:3] == [302, 200, 403]  # the records are back; no key is


async def test_a_page_that_never_moved_gets_the_same_address_back(http, lid, capsys):  # noqa: F811
    page = make(lid)
    before, snapshot = row(page), backup.snapshot()
    sites.update(lid, page, content="<p>changed</p>", title="Changed")
    restore(snapshot, lid)
    after = row(page)
    assert [after[k] for k in ("code", "host", "body", "title")] == [
        before[k] for k in ("code", "host", "body", "title")
    ]


async def test_a_page_deleted_since_the_snapshot_still_comes_back(http, lid, capsys):  # noqa: F811
    kept, gone = make(lid), make(lid, "other")
    before, snapshot = row(gone), backup.snapshot()
    sites.delete_site(lid, gone)
    move(lid, kept)
    restore(snapshot, lid)
    assert row(gone)["code"] == before["code"] and row(gone)["host"]


async def test_a_page_made_since_the_snapshot_still_goes(lid, capsys):
    snapshot = backup.snapshot()
    page = make(lid)
    move(lid, page)
    restore(snapshot, lid)
    assert not db.get_db().execute("SELECT 1 FROM sites WHERE id = ?", (page,)).fetchone()


async def test_links_and_other_accounts_are_untouched(lid, capsys):
    link = sites.shorten(lid, "https://example.com/")["id"]
    other = lists.create_list("UTC")["list_id"]
    page = sites.publish(other, "# theirs")["id"]
    before, snapshot = (row(link)["code"], row(page)), backup.snapshot()
    restore(snapshot, lid)
    assert (row(link)["code"], row(page)) == before


@pytest.mark.parametrize("flip", [False, True])
async def test_codes_that_changed_hands_do_not_clash(lid, capsys, flip):
    """A page now has another page's snapshot code (a chance of 1 in 62**10, forced here), even both ways."""
    a, b = make(lid), make(lid, "other")
    code_a, code_b, snapshot = row(a)["code"], row(b)["code"], backup.snapshot()
    with db.transaction() as conn:
        for i, code in ((a, "xxxxxxxxxx"), (b, code_a), (a, code_b if flip else "yyyyyyyyyy")):
            conn.execute("UPDATE sites SET code = ? WHERE id = ?", (code, i))
    restore(snapshot, lid)
    assert (row(a)["code"], row(b)["code"]) == (code_b if flip else "yyyyyyyyyy", code_a)


async def test_a_deleted_pages_code_that_another_page_has_rolls_the_restore_back(lid, capsys):
    """As before: such a restore is refused whole, with nothing changed (forced; it can't be planned for)."""
    kept, gone = make(lid), make(lid, "other")
    code, snapshot = row(gone)["code"], backup.snapshot()
    sites.delete_site(lid, gone)
    with db.transaction() as conn:
        conn.execute("UPDATE sites SET code = ? WHERE id = ?", (code, kept))
    before = row(kept)
    with pytest.raises(sqlite3.IntegrityError):
        restore(snapshot, lid)
    assert row(kept) == before
