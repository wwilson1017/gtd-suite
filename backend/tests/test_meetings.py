"""Morning meetings assembled by the server (meetings.py), over the agent link."""

import copy
import json
import re
import sqlite3
import threading
from urllib.parse import urlsplit

import pytest
from fastmcp.exceptions import ToolError

from backend import backup, board_links, boards, common, db, keys, meetings, sites
from backend.common import NotFoundError, ValidationError
from backend.tests.conftest import confirm_list, only, turn_on
from backend.tests.test_mcp import call
from scripts import admin, restore_list

EVIL = '</script><script>alert("x")</script>'
TEMPLATE = {
    "title": "Morning " + EVIL,
    "schedule": [1, 2, 3, 4, 5],
    "from": "2026-12-01",
    "slides": [
        {"type": "text", "title": "Good morning", "filled_by": "host"},
        {"type": "board", "title": EVIL, "board": "safety", "filled_by": "board"},
        {"type": "text", "title": "Waste", "filled_by": "rotating", "items": ["Defects", "Waiting"]},
        {"type": "text", "title": "Thank you", "nextup": True, "filled_by": "done"},
    ],
}
ANA, ODD = "Ana", "__FINISH_URL__"


@pytest.fixture()
def lid(acct, monkeypatch):
    monkeypatch.setenv("SITES_CONTENT_DOMAIN", "content.example")
    monkeypatch.setattr(sites, "FILL_SECONDS", 0)
    confirm_list(acct["id"])
    turn_on(acct["id"], "projects")
    with db.transaction() as conn:
        conn.execute("UPDATE lists SET sites_own_host = 1 WHERE id = ?", (acct["id"],))
    return acct["id"]


def run(lid, action, **kw):
    return meetings.run(lid, action, client_ref="daily", **kw)["meeting"]


def create(lid, **kw):
    return run(lid, "create", **{"template": copy.deepcopy(TEMPLATE), "hosts": [ANA, ODD], **kw})


def state(lid):
    return json.loads(db.get_db().execute("SELECT state FROM meetings WHERE list_id = ?", (lid,)).fetchone()[0])


def html(lid, page_id):
    return sites.get_site(lid, page_id)["content"]


def row(page_id):
    return dict(db.get_db().execute("SELECT * FROM sites WHERE id = ?", (page_id,)).fetchone())


def records(lid, page_id):
    return [r["data"] for r in sites.read_data(lid, page_id)["records"]]


def tokens():
    return [r[0] for r in db.get_db().execute("SELECT token FROM board_links ORDER BY rowid")]


def finish(page_id, record, **kw):
    name = row(page_id)
    path = f"{name['name']}-{name['code']}"
    return sites.finish(path, json.dumps(record).encode(), **kw)


def everything():
    """Every row an action could touch, to compare."""
    tables = ("sites", "site_data", "site_data_fields", "boards", "board_columns", "board_links", "meetings", "events")
    return {t: [tuple(r) for r in db.get_db().execute(f"SELECT * FROM {t} ORDER BY rowid")] for t in tables}


def broken(lid):
    """As a restore leaves it: the owner key and every grant off."""
    with db.transaction() as conn:
        conn.execute("UPDATE sites SET owner_key = NULL, fills = NULL WHERE list_id = ?", (lid,))


def check_pages(lid):
    """Every page filled, safe, and holding only what it may."""
    s = state(lid)
    key, token = row(s["store"])["owner_key"], (tokens() or [None])[-1]
    store, events = sites.get_site(lid, s["store"])["data_url"], sites.get_site(lid, s["events"])["data_url"]
    pages = {p: html(lid, p) for p in (s["meeting"], s["setup"], *s["builders"].values())}
    for page in pages.values():
        # ODD is a host's name that looks like a slot; FINISH below proves that slot was filled.
        assert not re.search(r'"__[A-Z_]+__"', page.replace(json.dumps(ODD), ""))
        assert "_JS*/" not in page and EVIL not in page and "Setting up" not in page
    assert key and key in pages[s["setup"]] and all(key not in h for p, h in pages.items() if p != s["setup"])
    assert store not in pages[s["meeting"]] and events in pages[s["meeting"]]
    assert (token or '"safety": null') in pages[s["meeting"]]  # a link that is off: the slide says so
    assert pages[s["meeting"]].count(sites.RECORD_SLOT) == 1
    for host, p in s["builders"].items():
        assert row(p)["fills"] == s["meeting"] and store in pages[p] and (token or "") in pages[p]
        assert f"HOST = {meetings._js(host)};" in pages[p]
        assert f"FINISH = {json.dumps(sites.get_site(lid, p)['finish_url'])}" in pages[p]
        deck = json.loads(re.search(r'id="deck">(.*?)</script>', pages[p], re.S)[1])
        assert 'EVENTS = ""' in deck and key not in deck
    return s


def test_create_makes_filled_pages_and_a_finish_publishes(lid):
    made = create(lid, boards={"safety": "Shop " + EVIL}, hosts=[ANA, ODD, EVIL])
    s = check_pages(lid)
    assert [b["host"] for b in made["builders"]] == [ANA, ODD, EVIL]
    assert [r["kind"] for r in records(lid, s["store"])] == ["template", "nextup"]
    assert records(lid, s["store"])[1] == {
        "kind": "nextup",
        "op": "roster",
        "hosts": [ANA, ODD, EVIL],
        "from": "2026-12-01",
    }
    assert [row(s[p])["data"] for p in ("store", "events", "meeting", "setup")] == ["owner", "shared", "", ""]
    assert [b["name"] for b in boards.list_boards(lid)] == ["Shop " + EVIL]
    done = finish(s["builders"][ANA], {"date": "2026-12-01", "host": ANA, "slides": []})
    assert run(lid, "refresh")["published"] == [{"date": "2026-12-01", "address": done["url"], "status": "published"}]


def test_a_retry_makes_nothing_and_a_second_meeting_reuses_the_board(lid):
    first = create(lid)
    before = everything()
    assert create(lid) == first
    for kw in ({"hosts": ["Someone else"]}, {"template": {**TEMPLATE, "title": "x"}}, {"boards": {"ofi": "x"}}):
        with pytest.raises(ValidationError, match="already another meeting") as refused:
            create(lid, **kw)
        assert "http" not in str(refused.value) and everything() == before
    meetings.run(lid, "create", client_ref="other", template=TEMPLATE, hosts=["Cy"])
    assert len(tokens()) == 1 and len(meetings.run(lid, "get")["meetings"]) == 2


@pytest.mark.parametrize("action", ["create", "refresh", "add_host", "repair", "revoke_host"])
def test_a_failure_anywhere_changes_nothing_and_the_retry_works(lid, monkeypatch, action):
    """Every write function fails on each of its calls in turn; each time, nothing at all is left."""
    kw = {"refresh": {"template": TEMPLATE}, "add_host": {"host": "Cy"}, "revoke_host": {"host": ODD},
          "repair": {"hosts": [ANA]}, "create": {"template": TEMPLATE, "hosts": [ANA]}}[action]  # fmt: skip
    if action != "create":
        create(lid)
    if action == "repair":
        broken(lid)
    before, failures = everything(), 0
    for module, name in ((sites, "_publish_in"), (sites, "_update_in"), (sites, "_add_record_in"),
                         (sites, "owner_key_in"), (sites, "link_template_in"), (sites, "new_address_in"),
                         (board_links, "link_in")):  # fmt: skip
        real = getattr(module, name)
        for nth in range(1, 30):
            calls = []

            def failing(*a, _real=real, _calls=calls, _nth=nth, **k):
                _calls.append(1)
                if len(_calls) == _nth:
                    raise RuntimeError("stop here")
                return _real(*a, **k)

            with monkeypatch.context() as m:
                m.setattr(module, name, failing)
                if nth > 12:
                    break
                try:
                    run(lid, action, **kw)
                except RuntimeError:
                    failures += 1
                    assert everything() == before, (name, nth)
                    continue
            break  # fewer calls than nth: it went through, so this function is done
        with db.transaction() as conn:  # put the account back for the next function
            if everything() != before:
                _reset(conn, before)
    assert failures >= 3
    run(lid, action, **kw)
    check_pages(lid)


def _reset(conn, rows):
    for table in (
        "meetings",
        "board_links",
        "site_data_fields",
        "site_data",
        "events",
        "board_columns",
        "boards",
        "sites",
    ):
        conn.execute(f"DELETE FROM {table}")
    for table in (
        "sites",
        "boards",
        "board_columns",
        "board_links",
        "site_data",
        "site_data_fields",
        "events",
        "meetings",
    ):
        for r in rows[table]:
            conn.execute(f"INSERT INTO {table} VALUES ({', '.join('?' * len(r))})", r)


BAD = [
    ({"hosts": []}, "hosts must list"),
    ({"hosts": ["Ana", "ana "]}, "different name"),
    ({"hosts": ["A\nB"]}, "A host is a name"),
    ({"template": None}, "template needs"),
    ({"template": {**TEMPLATE, "from": "soon"}}, "template.from"),
    ({"template": {**TEMPLATE, "schedule": [7]}}, "schedule"),
    ({"template": {**TEMPLATE, "schedule": []}}, "schedule"),
    ({"boards": {"Safety!": "x"}}, "boards must map"),
    ({"host": "Ana"}, "does not take host"),
    *(
        ({"template": {**TEMPLATE, "slides": [s]}}, text)
        for s, text in (
            ("words", "type must be"),
            ({"type": "text", "body": "x"}, "unknown fields body"),
            ({"type": "text", "when": "weekly"}, "when must be"),
            ({"type": "text", "when": [9]}, "when must be"),
            ({"type": "text", "filled_by": "rotating"}, "needs items"),
            ({"type": "board", "board": "sales"}, "board must be"),
            ({"type": "board", "board": ["x"]}, "board must be"),
            ({"type": "text", "filled_by": ["host"]}, "filled_by must be"),
            ({"type": "today", "section": "mail"}, "section must be"),
            ({"type": "video", "filled_by": "video"}, "needs youtube"),
            ({"type": "video", "youtube": "https://evil.example/"}, "not an address"),
            ({"type": "picture", "src": "javascript:alert(1)"}, "not an address"),
            ({"type": "text", "pictures": ["x"]}, "at most 4 pictures"),
        )
    ),
]


@pytest.mark.parametrize("kw,text", BAD, ids=[t for _, t in BAD])
def test_bad_input_is_refused_before_anything_is_made(lid, kw, text):
    before = everything()
    with pytest.raises(ValidationError, match=re.escape(text)):
        create(lid, **kw)
    assert everything() == before


def test_the_account_must_be_ready(lid):
    before = everything()
    only(lid, "todo", "sites")
    with pytest.raises(ValidationError, match="Projects GTD"):
        create(lid)
    turn_on(lid, "projects")
    board = boards.create_board(lid, "Safety")["id"]
    boards.update_board(lid, board, {"status": "archived"})
    with pytest.raises(ValidationError, match="archived"):
        create(lid)
    with db.transaction() as conn:
        conn.execute("UPDATE lists SET sites_own_host = 0 WHERE id = ?", (lid,))
    with pytest.raises(ValidationError, match="meeting_enable_own_address"):
        create(lid)
    assert everything()["sites"] == before["sites"] and not everything()["meetings"]


def test_refresh_saves_a_template_and_never_turns_a_link_back_on(lid):
    create(lid)
    board = boards.list_boards(lid)[0]["id"]
    boards.update_board(lid, board, {"name": "Shop floor"})  # renamed: still the same board
    board_links.link(lid, board, "off")
    key = row(state(lid)["store"])["owner_key"]
    for action, kw in (("refresh", {"template": {**TEMPLATE, "title": "New"}}), ("add_host", {"host": "Cy"}),
                       ("refresh", {}), ("revoke_host", {"host": "Cy"})):  # fmt: skip
        made = run(lid, action, **kw)
        assert tokens() == [] and len(boards.list_boards(lid)) == 1 and made["title"] == "New"
    assert '"safety": null' in html(lid, state(lid)["meeting"])  # the slide says its link is off
    board_links.link(lid, board, "rotate")  # the owner turns it on: the next refresh uses it
    run(lid, "refresh")
    s = check_pages(lid)
    assert row(s["store"])["owner_key"] == key
    assert [r["title"] for r in records(lid, s["store"]) if r["kind"] == "template"] == [TEMPLATE["title"], "New"]


def test_history_keeps_served_pages_only_and_attributes_refreshes(lid):
    create(lid, client="Creator")
    s = state(lid)
    assert all(p["version"] == 1 for p in sites.list_sites(lid))
    assert not db.get_db().execute("SELECT 1 FROM site_versions").fetchone()
    run(lid, "refresh", client="Updater")
    assert not db.get_db().execute("SELECT 1 FROM site_versions").fetchone()
    board_links.link(lid, boards.list_boards(lid)[0]["id"], "off")
    run(lid, "refresh", client="Updater")
    for sid in (s["meeting"], *s["builders"].values()):
        assert [(v["version"], v["by"]) for v in sites.history(lid, sid)] == [(2, "Updater"), (1, "Creator")]
    before = {p["id"]: p["version"] for p in sites.list_sites(lid)}
    run(lid, "revoke_host", host=ANA)
    assert {p["id"]: p["version"] for p in sites.list_sites(lid)} == before


def test_refresh_rebuilds_restored_markdown_pages_as_html(lid):
    create(lid)
    s = state(lid)
    pages = [s["meeting"], s["setup"], s["builders"][ANA]]
    for sid in pages:
        sites.update(lid, sid, content="Notes", fmt="markdown")
        sites.restore(lid, sid, 1)
        sites.restore(lid, sid, 2)
    run(lid, "refresh", client="Updater")
    for sid in pages:
        current, prior = sites.history(lid, sid)[:2]
        assert current["format"] == "html" and current["by"] == "Updater"
        assert prior["format"] == "markdown"
    check_pages(lid)


def test_refresh_makes_pages_switched_to_markdown_html_again(lid):
    create(lid)
    s = state(lid)
    pages = [s["meeting"], s["setup"], *s["builders"].values()]
    for page_id in pages:
        sites.update(lid, page_id, content="# Notes", fmt="markdown")
    run(lid, "refresh")
    assert [row(p)["format"] for p in pages] == ["html"] * len(pages)
    check_pages(lid)


def test_add_host_and_its_retry(lid):
    create(lid)
    made = run(lid, "add_host", host="Cy")
    s = state(lid)
    assert row(s["builders"]["Cy"])["version"] == 1
    assert [r[0] for r in db.get_db().execute("SELECT site_id FROM site_versions")] == [s["setup"]]
    assert [b["host"] for b in made["builders"]] == [ANA, ODD, "Cy"]
    assert run(lid, "add_host", host="Cy")["builders"] == made["builders"]
    s = check_pages(lid)
    assert records(lid, s["store"])[-1] == {"kind": "nextup", "op": "add", "host": "Cy"}
    with pytest.raises(ValidationError, match="different name"):
        run(lid, "add_host", host="cy")


def data_path(r):
    return f"{r['name']}-{r['code']}"


def unreachable(r):
    """The Store's address in `r`, a row as it was, answers nobody (every form over HTTP: test_sites_address.py)."""
    assert sites.lookup_host(r["host"]) is None
    with pytest.raises(NotFoundError):
        sites.page_data(data_path(r), [])
    with pytest.raises(NotFoundError):
        sites.add_record_owner_keyed(data_path(r), r["owner_key"] or "x", {"kind": "x"})
    return True


def test_revoke_moves_the_store(lid):
    create(lid, hosts=[ANA, "Ben", ODD])
    old, pages = state(lid), len(sites.list_sites(lid))
    store, key = row(old["store"]), row(old["store"])["owner_key"]
    meeting = html(lid, old["meeting"])
    for data in ({"kind": "nextup", "op": "out", "host": ANA}, {"kind": "today", "n": 1}, {"kind": "ideas", "n": 1}):
        sites.add_record(old["store"], "owner", data, list_id=lid)
    before, kept = records(lid, old["store"]), {h: html(lid, old["builders"][h]) for h in (ANA, "Ben")}
    setup = html(lid, old["setup"])
    with db.transaction() as conn:
        conn.execute("UPDATE sites SET updated_at = '1999' WHERE list_id = ?", (lid,))
    answer = meetings.run(lid, "revoke_host", client_ref="daily", host=ODD)
    s = check_pages(lid)
    now = row(s["store"])
    assert list(s["builders"]) == [ANA, "Ben"] and s["store"] == old["store"] and len(sites.list_sites(lid)) == pages
    assert (
        now["owner_key"] == key and (now["code"], now["host"]) != (store["code"], store["host"]) and unreachable(store)
    )
    for h in (ANA, "Ben"):  # the address changed in the other Builders, and nothing else did
        assert html(lid, s["builders"][h]) == kept[h].replace(store["code"], now["code"]) != kept[h]
    assert html(lid, s["meeting"]) == meeting
    assert html(lid, s["setup"]) == setup.replace(store["code"], now["code"]) != setup  # and so in Setup
    assert "Setup still lists" in answer["setup"] and ODD in answer["setup"]
    for p in (s["builders"][ANA], s["builders"]["Ben"], s["setup"]):
        assert row(p)["updated_at"] > "2000" and row(p)["bytes"] == len(html(lid, p).encode())
    assert row(old["builders"][ODD])["status"] == "unpublished"
    assert row(old["builders"][ODD])["fills"] is None
    with pytest.raises(NotFoundError):
        finish(old["builders"][ODD], {"date": "2026-12-01"})
    finish(s["builders"]["Ben"], {"date": "2026-12-01"})  # an open tab of another host still finishes
    assert records(lid, s["store"]) == [*before, {"kind": "nextup", "op": "remove", "host": ODD}]
    before = everything()
    again = meetings.run(lid, "revoke_host", client_ref="daily", host=ODD)  # a retry
    assert again["already_revoked"] is True and everything() == before and again["setup"] == answer["setup"]
    with pytest.raises(ValidationError, match="No Builder"):
        run(lid, "revoke_host", host="Nobody")
    run(lid, "refresh")
    assert "setup" not in meetings.run(lid, "revoke_host", client_ref="daily", host=ODD)  # no longer so
    assert sites.address(row(old["builders"][ODD])) not in html(lid, s["setup"])
    run(lid, "add_host", host=ODD)
    run(lid, "revoke_host", host=ODD)  # back, and revoked again: not taken for the retry
    assert list(check_pages(lid)["builders"]) == [ANA, "Ben"]


def test_a_host_is_revoked_on_a_full_account(lid, monkeypatch):
    create(lid)
    old = state(lid)["builders"][ODD]
    monkeypatch.setattr(common, "text_cap_for", lambda *args: 1)
    with pytest.raises(ValidationError, match="total text limit"):
        run(lid, "add_host", host="Cy")
    run(lid, "revoke_host", host=ODD)
    assert row(old)["status"] == "unpublished" and row(old)["fills"] is None


@pytest.mark.parametrize("how", ["turned back on", "restored", "deleted"])
def test_a_removed_hosts_builder_that_is_back_goes_down_again(lid, capsys, how):
    create(lid, hosts=[ANA, "Cy"])
    gone, snapshot = state(lid)["builders"]["Cy"], backup.snapshot()
    run(lid, "revoke_host", host="Cy")
    if how == "restored":
        restore_list.restore(snapshot, lid, db.db_path())
    elif how == "deleted":
        sites.delete_site(lid, gone)
    else:
        sites.update(lid, gone, status="published")
        with pytest.raises((NotFoundError, ValidationError)):  # unlinked: publishing it gives nobody Finish
            finish(gone, {"date": "2026-12-01"})
        sites.link_template(lid, gone, state(lid)["meeting"])  # even linked again by hand
    assert meetings.run(lid, "revoke_host", client_ref="daily", host="Cy")["already_revoked"] is True
    if how != "deleted":
        assert row(gone)["status"] == "unpublished" and row(gone)["fills"] is None
    ana = row(state(lid)["builders"][ANA])
    assert ana["status"] == "published" and (how == "restored" or ana["fills"] == state(lid)["meeting"])


def test_a_host_added_back_keeps_their_new_builder(lid):
    create(lid, hosts=[ANA, "Cy"])
    first = state(lid)["builders"]["Cy"]
    run(lid, "revoke_host", host="Cy")
    run(lid, "revoke_host", host=ANA)
    run(lid, "add_host", host="Cy")
    second = state(lid)["builders"]["Cy"]
    sites.update(lid, first, status="published")
    meetings.run(lid, "revoke_host", client_ref="daily", host=ANA)  # another host's retry
    assert row(second)["status"] == "published" and row(second)["fills"] == state(lid)["meeting"]
    assert row(first)["status"] == "published"  # only that host's pages
    assert second in check_pages(lid)["builders"].values()
    run(lid, "revoke_host", host="Cy")  # both of Cy's go
    assert [row(p)["status"] for p in (first, second)] == ["unpublished"] * 2


def test_a_new_project_gets_a_link_and_an_existing_one_without_a_link_is_refused(lid):
    old = boards.create_board(lid, "Safety")["id"]
    before = everything()
    with pytest.raises(
        ValidationError, match="no board link turned on.*board_link.*board slide out.*another project"
    ) as refused:
        create(lid)
    assert "Nothing was changed" in str(refused.value) and everything() == before
    board_links.link(lid, old, "rotate")  # turned on by the owner: reused, not minted again
    held = tokens()
    create(lid)
    assert tokens() == held and state(lid)["boards"]["safety"]["id"] == old
    made = run(
        lid, "refresh", template={**TEMPLATE, "slides": [*TEMPLATE["slides"], {"type": "board", "board": "ofi"}]}
    )
    ofi = state(lid)["boards"]["ofi"]["id"]  # a project this call made, and its link
    assert len(tokens()) == 2 and boards.get_board(lid, ofi)["name"] == "OFI" and made
    check_pages(lid)


def test_the_same_boards_sent_again_keep_the_meetings_own_project(lid, capsys):
    create(lid)
    board = state(lid)["boards"]["safety"]["id"]
    board_links.link(lid, board, "off")
    for kw in ({"boards": {"safety": "Safety"}}, {"boards": {"safety": "SAFETY"}, "template": TEMPLATE}):
        run(lid, "refresh", **kw)
        assert tokens() == [] and state(lid)["boards"]["safety"]["id"] == board
        assert '"safety": null' in html(lid, state(lid)["meeting"])  # the slide says its link is off
    restore_list.restore(backup.snapshot(), lid, db.db_path())
    run(lid, "repair", hosts=[ANA, ODD], boards={"safety": "Safety"})
    assert tokens() == [] and state(lid)["boards"]["safety"]["id"] == board and len(boards.list_boards(lid)) == 1
    check_pages(lid)


def test_a_board_renamed_in_the_call_is_made_with_its_link(lid):
    create(lid)
    run(lid, "refresh", boards={"safety": "Floor safety"})  # no template: the boards sent are this call's
    made = state(lid)["boards"]["safety"]["id"]
    assert boards.get_board(lid, made)["name"] == "Floor safety" and len(tokens()) == 2
    check_pages(lid)


@pytest.mark.parametrize("name", ["Payroll", "Safety plan"])
def test_only_a_project_of_that_name_is_reused(lid, name):
    other = boards.create_board(lid, name)["id"]
    board_links.link(lid, other, "rotate")
    held = tokens()
    create(lid, boards={"safety": str(other)} if name == "Payroll" else None)  # a number is a name, never an id
    made = state(lid)["boards"]["safety"]["id"]
    assert made != other and len(tokens()) == len(held) + 1
    assert boards.get_board(lid, made)["name"] == ("Safety" if name != "Payroll" else str(other))


def test_a_project_named_in_another_case_is_that_project(lid):
    other = boards.create_board(lid, "SAFETY")["id"]
    board_links.link(lid, other, "rotate")
    held = tokens()
    create(lid)
    assert state(lid)["boards"]["safety"]["id"] == other and tokens() == held


def test_store_content_never_makes_a_project_or_a_link(lid):
    create(lid)
    ofi = boards.create_board(lid, "OFI")["id"]  # unlinked, as finding 2 had it
    s, held, projects = state(lid), tokens(), len(boards.list_boards(lid))
    bad = {"kind": "template", **TEMPLATE, "slides": [*TEMPLATE["slides"], {"type": "board", "board": "ofi"},
                                                       {"type": "board", "board": "henkaten"}]}  # fmt: skip
    sites.add_record(s["store"], "owner", bad, list_id=lid)  # as a write key or Setup's key could
    for action, kw in (("refresh", {}), ("add_host", {"host": "Cy"})):
        run(lid, action, **kw)
    assert (
        tokens() == held
        and len(boards.list_boards(lid)) == projects
        and board_links.link(lid, ofi, "get")["url"] is None
    )
    meeting = html(lid, s["meeting"])
    assert '"ofi": null' not in meeting and held[0] in meeting  # no link for it at all; safety's as before


@pytest.mark.parametrize(
    "ops, listed",
    [
        ([], False),
        ([{"op": "add", "host": "Cy"}], True),
        ([{"op": "add", "host": "Cy"}, {"op": "remove", "host": "Cy"}], False),
        ([{"op": "roster", "hosts": [ANA, "Cy"]}], True),
        ([{"op": "roster", "hosts": [ANA, "Cy"]}, {"op": "roster", "hosts": [ANA]}], False),
        ([{"op": "add", "host": "Cy"}, {"op": "roster", "hosts": "Cy"}, {"op": "out", "host": "Cy"}], True),
        ([{"op": "add", "host": "Di"}], False),
        ([{"op": "roster", "hosts": "Cyan"}], False),
        ([{"op": "add", "host": "Cy"}, {"op": "remove", "host": "Di"}], True),
    ],
)
def test_revoking_a_host_the_owner_put_back_in_next_up_takes_them_out_again(lid, monkeypatch, ops, listed):
    create(lid, hosts=[ANA, "Cy"])
    run(lid, "revoke_host", host="Cy")
    store = state(lid)["store"]
    for op in ops:
        sites.add_record(store, "owner", {"kind": "nextup", **op}, list_id=lid)
    sites.add_record(store, "owner", {"kind": "other", "op": "add", "host": "Cy"}, list_id=lid)
    before, address = records(lid, store), row(store)["code"]
    with monkeypatch.context() as m:
        m.setattr(sites.common, "site_data_caps_for", lambda *a: (1, 1000))
        full = meetings.run(lid, "revoke_host", client_ref="daily", host="Cy")
    assert ("next_up" in full) == listed and records(lid, store) == before
    again = meetings.run(lid, "revoke_host", client_ref="daily", host="Cy")
    assert again["already_revoked"] is True and "next_up" not in again and row(store)["code"] == address
    assert records(lid, store) == [*before, *([{"kind": "nextup", "op": "remove", "host": "Cy"}] if listed else [])]
    assert "offers Cy under Add host" in again["setup"]


@pytest.mark.parametrize("how", ["cut off", "replaced"])
def test_a_revoke_never_writes_the_key(lid, how):
    create(lid, hosts=[ANA, "Cy"])
    s = state(lid)
    if how == "cut off":
        sites.owner_key(lid, s["store"], "rotate")
    else:
        sites.update(lid, s["setup"], content="<p>Cy and I</p>", fmt="html")
    key, setup, old = row(s["store"])["owner_key"], html(lid, s["setup"]), row(s["store"])["code"]
    assert key not in setup
    answer = meetings.run(lid, "revoke_host", client_ref="daily", host="Cy")
    assert ("setup" in answer) == (how == "cut off")  # a Setup that lists nobody needs no warning
    assert html(lid, s["setup"]) == setup.replace(old, row(s["store"])["code"])
    assert row(s["store"])["owner_key"] == key and all(key not in html(lid, p["id"]) for p in sites.list_sites(lid))


def test_a_revoke_reaches_builders_filled_under_another_base_address(lid, monkeypatch):
    create(lid, hosts=[ANA, "Cy"])
    s = state(lid)
    old, before = row(s["store"]), html(lid, s["builders"][ANA])
    monkeypatch.setenv("SITES_SHORT_URL", "https://short.example")
    run(lid, "revoke_host", host="Cy")
    assert html(lid, s["builders"][ANA]) == before.replace(old["code"], row(s["store"])["code"]) != before


def test_a_revoke_changes_only_the_stores_whole_path(lid):
    create(lid, hosts=[ANA, "Cy"])
    s = state(lid)
    path = "/{name}-{code}".format(**row(s["store"]))
    near = f"<p>{path}/dat {path}x/data x{path[1:]}/data</p>"
    sites.update(lid, s["builders"][ANA], content=near + path + "/data", fmt="html")
    run(lid, "revoke_host", host="Cy")
    now = "/{name}-{code}/data".format(**row(s["store"]))
    assert html(lid, s["builders"][ANA]) == near + now


def test_a_restore_turns_every_grant_off_until_repair(lid, capsys):
    create(lid)
    first, snapshot = row(state(lid)["store"]), backup.snapshot()
    run(lid, "revoke_host", host=ODD)
    second = row(state(lid)["store"])
    run(lid, "add_host", host="Cy")
    after = state(lid)
    restore_list.restore(snapshot, lid, db.db_path())
    assert tokens() == [] and not db.get_db().execute("SELECT 1 FROM sites WHERE fills OR owner_key").fetchone()
    assert unreachable(first)  # the address the revoked host had, before the repair
    before = everything()
    for action, kw in (("refresh", {}), ("add_host", {"host": "Di"}),
                       ("create", {"template": TEMPLATE, "hosts": [ANA, ODD]})):  # fmt: skip
        with pytest.raises(ValidationError, match="repair"):
            run(lid, action, **kw)
    assert everything() == before  # nothing was turned back on
    (listed,) = meetings.run(lid, "get")["meetings"]
    assert listed["needs"] == "repair" and "http" not in json.dumps(listed)
    made = run(lid, "repair", hosts=[ANA, "Cy"])
    assert tokens() == []  # the restore turned the board link off, and repair turns on none
    s = check_pages(lid)
    assert [b["host"] for b in made["builders"]] == [ANA, "Cy"] and s["builders"][ANA] not in after["builders"].values()
    live = [r["id"] for r in sites.list_sites(lid) if r["status"] == "published"]
    assert sorted(live) == sorted([s["meeting"], s["events"], s["setup"], s["store"], *s["builders"].values()])
    ops = [(r["op"], r.get("host")) for r in records(lid, s["store"]) if r["kind"] == "nextup"]
    assert ops == [("roster", None), ("remove", ODD), ("add", ANA), ("add", "Cy")]
    assert unreachable(first) and unreachable(second) and s["store"] == after["store"]
    finish(s["builders"]["Cy"], {"date": "2026-12-01"})


def test_repair_after_a_restore_from_before_the_meeting(lid, capsys):
    snapshot = backup.snapshot()
    create(lid)
    restore_list.restore(snapshot, lid, db.db_path())
    sites.publish(lid, "# Someone else's page")  # ids are never reused
    with pytest.raises(ValidationError, match="send `template` too"):
        run(lid, "repair", hosts=[ANA])
    run(lid, "repair", hosts=[ANA], template=TEMPLATE)
    assert all(p["version"] == 1 for p in sites.list_sites(lid))
    assert not db.get_db().execute("SELECT 1 FROM site_versions").fetchone()
    s = check_pages(lid)
    assert [r["kind"] for r in records(lid, s["store"])] == ["template", "nextup"]


def test_the_row_goes_with_the_account(lid):
    create(lid)
    with db.transaction() as conn:
        for table in admin._LIST_TABLES:
            conn.execute(f"DELETE FROM {table} WHERE list_id = ?", (lid,))
        conn.execute("DELETE FROM lists WHERE id = ?", (lid,))
    assert not db.get_db().execute("SELECT 1 FROM meetings").fetchone()


@pytest.mark.anyio
async def test_over_mcp_and_commands_with_no_key_or_token_in_any_answer(connect, http, lid, acct):
    answers = []
    async with connect(f"http://testserver{acct['path']}") as c:
        kw = {"client_ref": "daily"}
        for args in (
            {"action": "create", "template": TEMPLATE, "hosts": [ANA, ODD], **kw},
            {"action": "refresh", **kw},
            {"action": "add_host", "host": "Cy", **kw},
            {"action": "revoke_host", "host": ODD, **kw},
            {"action": "repair", "hosts": [ANA, "Cy"], **kw},
            {"action": "repair", "hosts": [ANA, "Cy"], **kw},
            {"action": "get"},
        ):
            if len(answers) == 4:
                broken(lid)
            before = [r[0] for r in db.get_db().execute("SELECT owner_key FROM sites WHERE owner_key IS NOT NULL")]
            answers.append((json.dumps(await call(c, "meeting_setup", **args)), before))
            store_key = [r[0] for r in db.get_db().execute("SELECT owner_key FROM sites WHERE owner_key IS NOT NULL")]
            for secret in {*before, *store_key, *tokens()}:
                assert secret not in answers[-1][0], args["action"]
            assert "data_url" not in answers[-1][0] and "finish_url" not in answers[-1][0]
        with pytest.raises(ToolError, match="No meeting") as refused:
            await c.call_tool("meeting_setup", {"action": "refresh", "client_ref": "nope"})
        assert not any(t in str(refused.value) for t in tokens())
    res = await http.post(f"{acct['path']}?cmd=MEETING_SETUP", json={"action": "get"})
    assert res.status_code == 200 and not any(t in res.text for t in tokens())
    assert (await http.get(f"{acct['path']}?cmd=MEETING_SETUP")).status_code == 405
    res = await http.post(f"{acct['path']}?cmd=MEETING_SETUP", json={"action": "get", "client": "you"})
    assert res.status_code == 400
    page = urlsplit(json.loads(answers[0][0])["meeting"]["builders"][0]["address"])
    assert page.netloc.endswith(".content.example")


@pytest.mark.anyio
async def test_only_the_main_link(connect, http, lid, acct):
    create(lid)
    before = everything()
    key = keys.create(lid, "Helper", app="all", access="write")["key"]
    headers = {"Authorization": f"Bearer {key}"}
    for args in ({"action": "get"}, {"action": "refresh", "client_ref": "daily"}):
        async with connect("http://testserver/mcp", headers=headers) as c:
            assert "meeting_setup" not in {t.name for t in await c.list_tools()}
            with pytest.raises(ToolError, match="main agent link"):
                await c.call_tool("meeting_setup", args)
        res = await http.post("/api/v1/tools/meeting_setup", headers=headers, json=args)
        assert res.status_code == 403 and "main agent link" in res.json()["error"]
    # Commands run on the main link alone: a key there, as a bearer or in the path, reaches none of them.
    body = {"action": "refresh", "client_ref": "daily"}
    for path, h in (("/mcp?cmd=MEETING_SETUP", headers), (f"/link/{key}?cmd=MEETING_SETUP", {})):
        res = await http.post(path, headers=h, json=body)
        assert res.status_code >= 400 and "builders" not in res.text
    assert everything() == before


@pytest.mark.anyio
async def test_finish_and_fill_can_refuse_to_replace_a_deck(connect, http, lid, acct):
    s = (create(lid), state(lid))[1]
    page = urlsplit(sites.get_site(lid, s["builders"][ANA])["finish_url"])
    headers = {"Host": page.netloc, "Origin": "https://builder.content.example"}

    async def post(query, text):
        record = {"date": "2026-12-01", "slides": [{"type": "text", "text": text}]}
        return await http.post(page.path + query, headers=headers, content=json.dumps(record))

    first = await post("?new=1", "one")
    assert first.status_code == 200
    held = records(lid, s["builders"][ANA])
    refused = await post("?new=1", "two")
    assert refused.status_code == 409 and refused.json()["exists"] is True and "url" not in refused.json()
    assert refused.headers["access-control-allow-origin"] == "*" and records(lid, s["builders"][ANA]) == held
    out = db.get_db().execute("SELECT site_id FROM template_outputs").fetchone()[0]
    assert '"one"' in html(lid, out)
    assert (await post("", "three")).json()["url"] == first.json()["url"]  # an old Builder, or Replace it
    assert '"three"' in html(lid, out)
    async with connect(f"http://testserver{acct['path']}") as c:
        record = {"date": "2026-12-01", "host": ANA, "slides": []}
        with pytest.raises(ToolError, match="already has a deck"):
            await c.call_tool("site_fill", {"template": s["meeting"], "record": record, "new": True})
        assert '"three"' in html(lid, out)
        assert (await call(c, "site_fill", template=s["meeting"], record=record))["site_id"] == out
    link = f"{acct['path']}?cmd=SITE_FILL&id={s['meeting']}"
    res = await http.post(link, json={"record": record, "new": True})
    assert res.status_code == 400 and "already has a deck" in res.json()["error"]
    assert (await http.post(link, json={"record": record, "new": "yes"})).status_code == 400


# ── Pages the owner took down, hostile values, and what a revoke does regardless ──


def unpublish(lid, page_id):
    sites.update(lid, page_id, status="unpublished")


def test_repair_is_refused_while_the_meeting_works(lid):
    create(lid, hosts=[ANA, "Ben", "Cy"])
    before = everything()
    for hosts in ([ANA], [ANA, "Ben", "Cy"]):
        with pytest.raises(ValidationError, match="Nothing to repair"):
            run(lid, "repair", hosts=hosts)
    assert everything() == before
    broken(lid)
    run(lid, "repair", hosts=[ANA, "Ben"])  # as after a restore: the owner's roster stands
    before = everything()
    again = meetings.run(lid, "repair", client_ref="daily", hosts=[ANA, "Ben"])
    assert again["already_repaired"] is True and everything() == before
    with pytest.raises(ValidationError, match="Nothing to repair"):
        run(lid, "repair", hosts=[ANA])
    run(lid, "revoke_host", host="Ben")
    with pytest.raises(ValidationError, match="Nothing to repair"):  # no longer that repair's retry
        run(lid, "repair", hosts=[ANA, "Ben"])


@pytest.mark.parametrize("role", ["meeting", "events", "setup", "store"])
def test_repair_when_a_core_page_is_gone(lid, role):
    create(lid)
    sites.delete_site(lid, state(lid)[role])
    assert meetings.run(lid, "get")["meetings"][0]["needs"] == "repair"
    run(lid, "repair", hosts=[ANA, ODD], template=TEMPLATE)
    check_pages(lid)


@pytest.mark.parametrize("how", ["missing", "unpublished", "unlinked from the meeting", "saving is off"])
def test_one_builder_down_does_not_lock_the_meeting(lid, how):
    create(lid, hosts=[ANA, "Ben", "Cy"])
    ben = state(lid)["builders"]["Ben"]
    if how == "missing":
        sites.delete_site(lid, ben)
    elif how == "unpublished":
        unpublish(lid, ben)
    elif how == "saving is off":
        sites.update(lid, ben, data="off")
    else:
        sites.link_template(lid, ben, None)

    def held():
        return how != "missing" and [row(ben)[k] for k in ("status", "fills", "data")]

    before = held()
    for made in (run(lid, "refresh"), run(lid, "add_host", host="Di"), meetings.run(lid, "get")["meetings"][0]):
        shown = {b["host"]: b for b in made["builders"]}
        assert shown["Ben"] == {"host": "Ben", "id": ben, "not_working": how} and shown[ANA]["address"]
    assert held() == before  # never relinked or republished
    assert '"Ben"' not in re.search(r'id="cfg">(.*?)</script>', html(lid, state(lid)["setup"]))[1]
    with pytest.raises(ValidationError, match=how):
        run(lid, "add_host", host="Ben")
    made = run(lid, "revoke_host", host="Ben")
    assert [b["host"] for b in made["builders"]] == [ANA, "Cy", "Di"]
    assert run(lid, "add_host", host="Ben")["builders"][-1]["address"]


@pytest.mark.parametrize("role", ["meeting", "events", "setup", "store"])
def test_a_core_page_the_owner_took_down_refuses_and_is_named(lid, role):
    create(lid)
    page = state(lid)[role]
    unpublish(lid, page)
    before = everything()
    for action, kw in (("refresh", {}), ("add_host", {"host": "Di"}), ("repair", {"hosts": [ANA, ODD]}),
                       ("create", {"template": TEMPLATE, "hosts": [ANA, ODD]})):  # fmt: skip
        with pytest.raises(
            ValidationError, match=rf"The {role.capitalize()} page \(id {page}\) is unpublished.*Simple"
        ):
            run(lid, action, **kw)
    (listed,) = meetings.run(lid, "get")["meetings"]
    assert "unpublished" in listed["problem"] and "needs" not in listed and "http" not in json.dumps(listed)
    assert everything() == before


@pytest.mark.parametrize("role", ["meeting", "events", "setup", "store"])
def test_repair_leaves_a_core_page_the_owner_took_down(lid, role):
    create(lid)
    broken(lid)
    unpublish(lid, state(lid)[role])
    before = everything()
    with pytest.raises(ValidationError, match=f"{role.capitalize()} page .* is unpublished"):
        run(lid, "repair", hosts=[ANA])
    assert everything() == before


def test_a_locked_meeting_page_is_named(lid):
    create(lid)
    with db.transaction() as conn:
        conn.execute("UPDATE sites SET password_hash = 'x' WHERE id = ?", (state(lid)["meeting"],))
    with pytest.raises(ValidationError, match="locked with a password"):
        run(lid, "refresh")


@pytest.mark.parametrize(
    "why",
    ["page cap", "archived", "link off", "no project", "projects off", "own address off", "bad slides", "bad slide",
     "no template", "meeting gone", "events gone", "setup gone", "store gone", "key off", "restored"],
)  # fmt: skip
def test_nothing_else_about_the_meeting_stops_a_revoke(lid, monkeypatch, why):
    create(lid, hosts=[ANA, "Ben", "Cy"])
    s, board = state(lid), boards.list_boards(lid)[0]["id"]
    old, held = row(s["store"]), tokens()
    if why == "page cap":
        count = len(sites.list_sites(lid))
        monkeypatch.setattr(sites.common, "site_caps_for", lambda *a: (count, 0))
    elif why == "archived":
        boards.update_board(lid, board, {"status": "archived"})
    elif why == "link off":
        board_links.link(lid, board, "off")
        held = []
    elif why == "no project":
        with db.transaction() as conn:
            state_now = {**s, "boards": {"safety": {"name": "Safety", "id": 9999}}}
            conn.execute("UPDATE meetings SET state = ?", (json.dumps(state_now),))
    elif why == "projects off":
        only(lid, "todo", "sites")
    elif why == "own address off":
        sites_own(lid, 0)
    elif why == "bad slides":
        sites.add_record(s["store"], "owner", {"kind": "template", "slides": 5}, list_id=lid)
    elif why == "bad slide":
        bad = {"kind": "template", **TEMPLATE, "slides": [{"type": "board", "board": ["x"]}, "words"]}
        sites.add_record(s["store"], "owner", bad, list_id=lid)
    elif why == "no template":
        sites.clear_data(lid, s["store"])
    elif why.endswith("gone"):
        sites.delete_site(lid, s[why.split()[0]])
    elif why == "key off":
        sites.owner_key(lid, s["store"], "off")
    else:
        broken(lid)
    other, projects = html(lid, s["builders"]["Ben"]), len(everything()["boards"])
    answer = meetings.run(lid, "revoke_host", client_ref="daily", host="Cy")
    now = state(lid)
    assert list(now["builders"]) == [ANA, "Ben"] and "Cy" not in answer["meeting"].get("hosts", [])
    assert row(s["builders"]["Cy"])["status"] == "unpublished" and "next_up" not in answer
    assert tokens() == held and len(everything()["boards"]) == projects  # nothing made, nothing turned on
    for host in (ANA, "Ben"):  # everyone else is as they were
        b = row(s["builders"][host])
        assert b["status"] == "published" and b["fills"] == (None if why == "restored" else s["meeting"])
    if why != "store gone":
        code = row(s["store"])["code"]
        assert unreachable(old) and html(lid, s["builders"]["Ben"]) == other.replace(old["code"], code) != other
        assert row(s["store"])["owner_key"] == (None if why in ("key off", "restored") else old["owner_key"])
        assert records(lid, s["store"])[-1] == {"kind": "nextup", "op": "remove", "host": "Cy"}
    assert ("setup" in answer) == (why != "setup gone")
    if why in ("meeting gone", "events gone", "setup gone", "store gone", "key off", "restored"):
        assert answer["meeting"]["needs"] == "repair"


def test_a_full_account_still_revokes_and_says_next_up_lists_the_host(lid, monkeypatch):
    create(lid, hosts=[ANA, "Ben", "Cy"])
    s = state(lid)
    old, before = row(s["store"]), records(lid, s["store"])
    with monkeypatch.context() as m:
        m.setattr(sites.common, "site_data_caps_for", lambda *a: (1, 1000))
        answer = meetings.run(lid, "revoke_host", client_ref="daily", host="Cy")
    assert "Cy is removed, but Next Up still lists them" in answer["next_up"] and "full" in answer["next_up"]
    assert f"never the Store: Clear all on the page with id {s['store']} destroys" in answer["next_up"]
    assert "Use Clear all" not in answer["next_up"] and "clearing other pages" in answer["next_up"]
    assert [b["host"] for b in answer["meeting"]["builders"]] == [ANA, "Ben"]
    assert unreachable(old) and records(lid, s["store"]) == before
    check_pages(lid)


@pytest.mark.parametrize("error", [sqlite3.OperationalError("database is locked"), ZeroDivisionError("bug")])
def test_an_unexpected_error_in_a_revoke_changes_nothing_and_the_retry_works(lid, monkeypatch, error):
    create(lid, hosts=[ANA, "Ben", "Cy"])
    before = everything()
    with monkeypatch.context() as m:
        m.setattr(meetings._Work, "record", lambda *a: (_ for _ in ()).throw(error))
        with pytest.raises(type(error)):
            run(lid, "revoke_host", host="Cy")
    assert everything() == before
    run(lid, "revoke_host", host="Cy")
    assert list(check_pages(lid)["builders"]) == [ANA, "Ben"]


@pytest.mark.parametrize("role", ["store", "meeting", "events", "setup"])
def test_a_revoke_never_republishes_a_page_and_says_it_is_down(lid, role):
    create(lid)
    s = state(lid)
    old, key = row(s["store"]), row(s["store"])["owner_key"]
    unpublish(lid, s[role])
    answer = meetings.run(lid, "revoke_host", client_ref="daily", host=ODD)
    assert row(s[role])["status"] == "unpublished" and "unpublished" in answer["meeting"]["problem"]
    assert row(s["store"])["owner_key"] == key and row(s["store"])["code"] != old["code"]
    sites.update(lid, s[role], status="published")  # back up, and the host's old address still answers nobody
    assert unreachable(old) and list(check_pages(lid)["builders"]) == [ANA]


def test_repair_never_drops_a_working_host(lid):
    """Key off and a page gone leave the Builders linked; a restore unlinks every one."""
    create(lid, hosts=[ANA, "Ben", "Cy"])

    def key_off():
        return sites.owner_key(lid, state(lid)["store"], "off")

    def gone():
        return sites.delete_site(lid, state(lid)["events"])

    def meeting_gone():
        return sites.delete_site(lid, state(lid)["meeting"])

    for damage in (key_off, gone, meeting_gone):
        damage()
        before = everything()
        with pytest.raises(ValidationError, match="Ben, Cy has a working Builder.*revoke_host"):
            run(lid, "repair", hosts=[ANA])
        assert everything() == before
        assert [b["host"] for b in run(lid, "repair", hosts=[ANA, "Ben", "Cy"])["builders"]] == [ANA, "Ben", "Cy"]
    key_off()
    unpublish(lid, state(lid)["builders"]["Cy"])  # not working: the owner took it down, so it may be left out
    run(lid, "repair", hosts=[ANA, "Ben"])
    key_off()
    unpublish(lid, state(lid)["store"])  # a takedown is never undone, whatever the roster
    for hosts in ([ANA], [ANA, "Ben"]):
        before = everything()
        with pytest.raises(ValidationError, match="Store page .* is unpublished|working Builder"):
            run(lid, "repair", hosts=hosts)
        assert everything() == before


def test_after_a_restore_the_owners_roster_stands(lid, capsys):
    create(lid, hosts=[ANA, "Ben", "Cy"])
    restore_list.restore(backup.snapshot(), lid, db.db_path())
    for page in state(lid)["builders"].values():
        assert row(page)["status"] == "published" and row(page)["fills"] is None
    assert [b["host"] for b in run(lid, "repair", hosts=[ANA])["builders"]] == [ANA]
    check_pages(lid)


def test_a_second_restore_is_not_taken_for_the_repairs_retry(lid, capsys):
    create(lid)
    snapshot = backup.snapshot()
    for _ in range(2):
        restore_list.restore(snapshot, lid, db.db_path())
        answer = meetings.run(lid, "repair", client_ref="daily", hosts=[ANA, ODD])
        assert "already_repaired" not in answer
        check_pages(lid)


def test_a_store_deleted_then_restored_moves_at_the_repair(lid, capsys):
    """Readable at its old address until the repair: the restore has no live row to keep (the guide says so)."""
    create(lid)
    old, snapshot = row(state(lid)["store"]), backup.snapshot()
    run(lid, "revoke_host", host=ODD)
    sites.delete_site(lid, state(lid)["store"])
    restore_list.restore(snapshot, lid, db.db_path())
    assert sites.page_data(data_path(old), [])["records"]
    with pytest.raises(sites.OwnerKeyRefused):
        sites.add_record_owner_keyed(data_path(old), old["owner_key"], {"kind": "x"})
    run(lid, "repair", hosts=[ANA])
    assert unreachable({**old, "host": row(state(lid)["store"])["host"] + "x"}) and unreachable(old)
    check_pages(lid)


def test_a_replaced_store_that_a_restore_brings_back_is_used_and_moved(lid, capsys):
    create(lid)
    first, snapshot = state(lid)["store"], backup.snapshot()
    old = row(first)
    sites.delete_site(lid, first)
    run(lid, "repair", hosts=[ANA, ODD], template=TEMPLATE)
    second = state(lid)["store"]
    restore_list.restore(snapshot, lid, db.db_path())  # the first is back, the second is gone
    run(lid, "repair", hosts=[ANA, ODD])
    assert state(lid)["store"] == first != second and unreachable(old)
    check_pages(lid)
    ids = [r["id"] for r in sites.list_sites(lid) if r["status"] == "published"]
    s = state(lid)
    assert sorted(ids) == sorted([s["meeting"], s["events"], s["setup"], s["store"], *s["builders"].values()])


@pytest.mark.parametrize("bad", [{"type": "board", "board": ["x"]}, "words"])
def test_a_repair_with_a_bad_saved_slide_says_the_way_out_and_it_works(lid, bad):
    create(lid)
    template = {"kind": "template", **TEMPLATE, "slides": [bad]}
    sites.add_record(state(lid)["store"], "owner", template, list_id=lid)
    broken(lid)
    with pytest.raises(ValidationError, match="send a corrected `template` with refresh or repair"):
        run(lid, "repair", hosts=[ANA, ODD])
    run(lid, "repair", hosts=[ANA, ODD], template=TEMPLATE)
    check_pages(lid)


def test_a_cleared_store_says_so_and_takes_the_template(lid):
    create(lid)
    sites.clear_data(lid, state(lid)["store"])
    for act in ("refresh", "repair"):
        if act == "repair":
            broken(lid)
        with pytest.raises(ValidationError, match="its Store is gone or was cleared"):
            run(lid, act, **({"hosts": [ANA, ODD]} if act == "repair" else {}))
    run(lid, "repair", hosts=[ANA, ODD], template=TEMPLATE)
    assert [r["kind"] for r in records(lid, check_pages(lid)["store"])] == ["template", "nextup"]


@pytest.mark.parametrize("role", ["meeting", "events", "setup", "store"])
@pytest.mark.parametrize("column", ["suspended_at", "expires_at"])
def test_a_suspended_or_expired_page_is_named_with_what_lifts_it(lid, role, column):
    create(lid)
    page = state(lid)[role]
    with db.transaction() as conn:
        conn.execute(f"UPDATE sites SET {column} = '2020-01-01T00:00:00Z' WHERE id = ?", (page,))
    told = f"{role.capitalize()} page .* not being served.*doesn't lift that"
    with pytest.raises(ValidationError, match=told):
        run(lid, "refresh")
    broken(lid)
    with pytest.raises(ValidationError, match=told):
        run(lid, "repair", hosts=[ANA, ODD])


@pytest.mark.parametrize("role", ["events", "store"])
@pytest.mark.parametrize("mode", ["off", "collect"])
def test_a_store_or_events_page_with_its_data_changed_is_named(lid, role, mode):
    create(lid)
    sites.update(lid, state(lid)[role], data=mode)
    (listed,) = meetings.run(lid, "get")["meetings"]
    assert f"{role.capitalize()} page" in listed["problem"] and f"set to data {mode}" in listed["problem"]
    assert "http" not in json.dumps(listed)
    with pytest.raises(ValidationError, match=f"set to data {mode}"):
        run(lid, "refresh")


def sites_own(lid, on):
    with db.transaction() as conn:
        conn.execute("UPDATE lists SET sites_own_host = ? WHERE id = ?", (on, lid))


def test_a_refused_revoke_of_nobody_cuts_nothing(lid):
    create(lid)
    before = everything()
    for kw in ({"host": "Nobody"}, {"host": ANA, "client_ref": "nope"}, {"host": ANA, "template": TEMPLATE}):
        with pytest.raises(ValidationError):
            meetings.run(lid, "revoke_host", **{"client_ref": "daily", **kw})
    assert everything() == before


@pytest.mark.parametrize("bad", [{"type": "board", "board": ["x"]}, "words"])
def test_a_bad_saved_slide_is_refused_plainly(lid, bad):
    create(lid)
    template = {"kind": "template", **TEMPLATE, "slides": [*TEMPLATE["slides"], bad]}
    sites.add_record(state(lid)["store"], "owner", template, list_id=lid)
    for action, kw in (("refresh", {}), ("add_host", {"host": "Di"})):
        with pytest.raises(ValidationError, match="saved template"):
            run(lid, action, **kw)
    run(lid, "refresh", template=TEMPLATE)


@pytest.mark.parametrize("hosts", [5, "Ana", {"a": 1}, [["x"]]])
def test_a_bad_saved_roster_does_not_stop_a_repair(lid, hosts):
    create(lid)
    sites.add_record(state(lid)["store"], "owner", {"kind": "nextup", "op": "roster", "hosts": hosts}, list_id=lid)
    broken(lid)
    run(lid, "repair", hosts=[ANA])
    check_pages(lid)


@pytest.mark.parametrize(
    "kw",
    [{"client_ref": "x\ud800"}, {"boards": {"safety": "x\ud800"}}, {"hosts": ["x\ud800"]}, {"action": "\ud800"},
     {"template": {**TEMPLATE, "title": "\ud800"}},
     {"template": {**TEMPLATE, "slides": [{"type": ["x"]}]}}, {"template": {**TEMPLATE, "slides": [{"type": {}}]}},
     {"action": ["create"]}, {"client_ref": ["x"]}, {"hosts": {"a": 1}}, {"boards": ["x"]}, {"template": "x"}],
)  # fmt: skip
def test_a_hostile_value_is_a_plain_refusal(lid, kw):
    before = everything()
    args = {"action": "create", "client_ref": "daily", "template": TEMPLATE, "hosts": [ANA], **kw}
    with pytest.raises(ValidationError, match="Nothing was changed") as refused:
        meetings.run(lid, args.pop("action"), **args)
    str(refused.value).encode()
    assert everything() == before


def test_two_creates_at_once_make_one_meeting(lid):
    gate, answers = threading.Barrier(2), []

    def go():
        gate.wait()
        try:
            kw = {"client_ref": "daily", "template": copy.deepcopy(TEMPLATE), "hosts": [ANA, ODD]}
            answers.append(meetings.run(lid, "create", **kw))
        except (ValidationError, sqlite3.IntegrityError) as e:
            answers.append(e)

    threads = [threading.Thread(target=go) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(30)
    assert all(isinstance(a, dict) for a in answers), answers
    assert answers[0]["meeting"] == answers[1]["meeting"]
    assert sorted("already_existed" in a for a in answers) == [False, True]
    assert len(everything()["meetings"]) == 1 and len(sites.list_sites(lid)) == 6
    check_pages(lid)


SLOTS = {
    "meeting.html": ["BOARDS", "EVENTS_URL"],
    "builder.html": ["DECK_JSON", "STORE_DATA", "EVENTS_DATA", "CATALOG_JSON", "FINISH_URL", "HOST"],
    "setup.html": ["STORE_DATA", "EVENTS_DATA", "OWNER_KEY", "BUILDERS_JSON"],
}


def test_each_slot_is_in_the_kit_exactly_once():
    for name, slots in SLOTS.items():
        text = meetings._KIT[name]
        assert [text.count(f'"__{slot}__"') for slot in slots] == [1] * len(slots), name
        assert sorted(re.findall(r'"__([A-Z_]+)__"', text)) == sorted(slots), name
        for script in ("RENDER", "NEXTUP", "RULES"):
            expected = {"meeting.html": ["RENDER"], "builder.html": ["NEXTUP", "RULES"], "setup.html": ["NEXTUP"]}
            assert text.count(f"/*{script}_JS*/") == (script in expected[name]), (name, script)


@pytest.mark.anyio
async def test_a_chat_client_goes_from_own_address_to_a_published_deck(connect, acct, monkeypatch):
    monkeypatch.setenv("SITES_CONTENT_DOMAIN", "content.example")
    confirm_list(acct["id"])
    turn_on(acct["id"], "projects")
    async with connect(f"http://testserver{acct['path']}") as c:
        kw = {"action": "create", "client_ref": "daily", "template": TEMPLATE, "hosts": [ANA, ODD]}
        with pytest.raises(ToolError, match="meeting_enable_own_address"):
            await c.call_tool("meeting_setup", kw)
        assert (await call(c, "meeting_enable_own_address"))["sites_own_host"] is True
        made = (await call(c, "meeting_setup", **kw))["meeting"]
        record = {"date": "2026-12-01", "host": ANA, "slides": []}
        out = await call(c, "site_fill", template=made["meeting_id"], record=record, new=True)
        listed = (await call(c, "meeting_setup", action="get"))["meetings"][0]
    assert listed["published"] == [{"date": "2026-12-01", "address": out["url"], "status": "published"}]
    check_pages(acct["id"])


@pytest.mark.anyio
async def test_a_chat_revoke_of_a_meeting_made_the_old_way(connect, lid, acct):
    """The guide's way for a meeting meeting_setup doesn't know, with a chat client's tools, on pages made as
    setup.py and the old guide made them: one title for all, no note, told apart by the address alone."""
    made = {}
    async with connect(f"http://testserver{acct['path']}") as c:
        placeholder = "<!doctype html><title>Setting up</title><p>Setting up.</p>"
        for name, data in (("setup", "off"), ("store", "owner"), ("events", "shared"), ("meeting", "off"),
                           ("builder", "collect"), ("builder", "collect")):  # fmt: skip
            page = (await call(c, "site_publish", content=placeholder, format="html", name=name, data=data))["page"]
            made.setdefault(name, []).append(page["id"])
        for builder in made["builder"]:
            await call(c, "site_template", builder=builder, template=made["meeting"][0])
        sites.add_record(made["store"][0], "owner", {"kind": "template"}, list_id=lid)
        listed = (await call(c, "site_list"))["sites"]
        assert {(p["title"], p["note"]) for p in listed} == {("Setting up", "")}

        def starts(kind):
            return [p for p in listed if p["address"].startswith(f"https://{kind}-")]

        for kind, ids in made.items():
            assert sorted(p["id"] for p in starts(kind)) == sorted(ids)
        said = sites.address(row(made["builder"][1]))  # the owner says which Builder is that host's
        (builder,) = [p for p in listed if p["address"] == said]
        (store,) = starts("store")
        old = row(store["id"])
        for page in (builder, store):
            await call(c, "site_unpublish", id=page["id"])
    with pytest.raises(NotFoundError):
        finish(builder["id"], {"date": "2026-12-01"})
    with pytest.raises(NotFoundError):
        sites.page_data(data_path(old), [])
    assert row(made["builder"][0])["status"] == "published"
    guide = (meetings.KIT_DIR / "guide.md").read_text()
    steps = guide[guide.index("doesn't know\n") :]
    assert "`site_get`" not in steps.replace("Never `site_get`", "")
    assert all(f"`{kind}-`" in steps for kind in made)
