"""Optional owner deadlines, independent of the unconfirmed site's lifetime."""

import pytest
from fastmcp.exceptions import ToolError

from backend import common, db, sites
from backend.common import NotFoundError, ValidationError
from backend.tests import test_mcp, test_site_template, test_sites, test_sites_lifecycle
from backend.tests.conftest import confirm_list
from backend.tests.test_files import store as store
from backend.tests.test_site_sync import publish as sync_files

anyio_backend, app, http = test_mcp.anyio_backend, test_mcp.app, test_mcp.http
call, connect = test_mcp.call, test_mcp.connect
acct, served = test_sites.acct, test_sites.served
account, kit = test_sites_lifecycle.account, test_site_template.kit

START = "2026-11-11T12:00:00.000Z"
HOUR = "2026-11-11T13:00:00.000Z"
DAY = "2026-11-12T12:00:00.000Z"
WEEK = "2026-11-18T12:00:00.000Z"


@pytest.mark.parametrize(
    "expires, expected",
    [
        ("30m", "2026-11-11T12:30:00.000Z"),
        ("12h", "2026-11-12T00:00:00.000Z"),
        ("7d", WEEK),
        (" 7D ", WEEK),
        ("2026-12-01", "2026-12-01T00:00:00.000Z"),
        ("2026-11-11T13:00", HOUR),
        ("2026-11-11T13:00:00Z", HOUR),
        ("2026-11-11T15:00:00+02:00", HOUR),
        ("", None),
        ("   ", None),
        ("2026-11-11T12:00:00.001Z", "2026-11-11T12:00:00.001Z"),
    ],
)
def test_durations_and_dates(L, freeze, expires, expected):
    freeze(START)
    assert sites.publish(L, "hello", expires=expires)["owner_expires_at"] == expected


@pytest.mark.parametrize(
    "bad",
    [
        "soon",
        "7",
        "7w",
        "0d",
        "-1d",
        "1234567d",
        "2020-01-01",
        "0999-12-31",
        "9999-12-31T23:00:00-02:00",
        START,
        "2026-11-11T12:00:00.0004+00:00",
        5,
        "x" * 41,
        0,
        False,
        [],
        {},
    ],
)
def test_invalid_expiry_changes_nothing(L, freeze, bad):
    freeze(START)
    confirm_list(L)
    for create, value in ((sites.publish, "hello"), (sites.shorten, "https://example.com")):
        with pytest.raises(ValidationError, match="Nothing was changed"):
            create(L, value, expires=bad)
    assert sites.list_sites(L) == []
    made = sites.publish(L, "hello", expires="1d")
    with pytest.raises(ValidationError, match="Nothing was changed"):
        sites.update(L, made["id"], expires=bad, title="New")
    after = sites.get_site(L, made["id"])
    assert after["title"] == made["title"] and after["owner_expires_at"] == DAY


@pytest.mark.parametrize("domain", ["", "content.example"])
def test_all_addresses_and_visitor_data_stop_before_tick(account, client, freeze, monkeypatch, domain):
    monkeypatch.setenv("SITES_CONTENT_DOMAIN", domain)
    monkeypatch.setenv("FREE_MAX", "true")
    freeze(START)
    confirm_list(account)
    page = sites.publish(account, "hello", data="shared", expires="1h")
    link = sites.shorten(account, "https://example.com", short_name="sample-link", expires="1h")
    addresses = [page["address"], link["address"], "https://sites.example/SAMPLE-LINK"]
    for site in (page, link):
        addresses.extend(f"https://{host}/{site['code']}" for host in ("ss.example", "sites.example"))
    freeze("2026-11-11T12:59:59.999Z")
    for url in addresses:
        assert client.get(url, follow_redirects=False).status_code in (200, 302)
    data = page["data_url"]
    assert client.post(data, json={"answer": 42}).status_code == 200
    assert client.get(data).json()["records"][0]["data"] == {"answer": 42}
    stale = sites._data_page(page["code"])
    freeze(HOUR)
    # An expired Super Short name is a miss, as a taken-down one: the short host sends it on
    # to the same path on the Sites host, which shows its own front page, never the target.
    moved = client.get(link["address"], follow_redirects=False)
    assert moved.status_code == 302 and moved.headers["location"] == "https://sites.example/sample-link"
    for url in (moved.headers["location"], addresses[2]):
        miss = client.get(url, follow_redirects=False)
        assert miss.status_code in (200, 503) and "location" not in miss.headers  # 503: no built bundle
    for url in [addresses[0], *addresses[3:]]:
        assert client.get(url, follow_redirects=False).status_code == 404
    if domain:
        assert "clear-site-data" in client.get(page["address"]).headers
    assert client.get(data).status_code == client.post(data, json={}).status_code == 404
    with pytest.raises(NotFoundError):
        sites.add_record(page["code"], "visitor", {})
    assert len(sites.read_data(account, page["id"])["records"]) == 1
    assert sites.get_site(account, page["id"])["status"] == "unpublished"
    assert {row["status"] for row in sites.list_sites(account)} == {"unpublished"}
    assert db.get_db().execute("SELECT count(*) FROM sites WHERE status = 'published'").fetchone()[0] == 2
    monkeypatch.setattr(sites, "_data_page", lambda *a, **k: stale)
    assert sites.page_data(page["code"], [])["records"] == []


def test_tick_keeps_content_deadline_and_timestamp(L, freeze):
    freeze(START)
    confirm_list(L)
    page = sites.publish(L, "hello", expires="1h")
    link = sites.shorten(L, "https://example.com", expires="1h")
    later = sites.publish(L, "later", expires="7d")
    never = sites.publish(L, "never")
    manual = sites.publish(L, "manual", expires="1h")
    sites.update(L, manual["id"], status="unpublished")
    freeze(HOUR)
    assert sites.expire_due() == 2
    assert sites.expire_due() == 0
    assert dict(db.get_db().execute("SELECT id,status FROM sites")) == {
        page["id"]: "unpublished",
        link["id"]: "unpublished",
        later["id"]: "published",
        never["id"]: "published",
        manual["id"]: "unpublished",
    }
    after = sites.get_site(L, page["id"])
    assert after["content"] == "hello"
    assert (after["owner_expires_at"], after["updated_at"]) == (HOUR, START)
    plan = db.get_db().execute("EXPLAIN QUERY PLAN " + sites._DUE, (common.now_iso(),))
    assert "idx_sites_owner_expires" in " ".join(r[3] for r in plan)


@pytest.mark.parametrize("tick,replacement", [(True, None), (False, None), (False, "1d")])
def test_republish_at_same_address(account, client, freeze, tick, replacement):
    freeze(START)
    made = sites.publish(account, "hello", expires="1h")
    sites.update(account, made["id"], status="unpublished")
    assert sites.update(account, made["id"], status="published")["owner_expires_at"] == HOUR
    freeze(HOUR)
    if tick:
        sites.expire_due()
    after = sites.update(account, made["id"], status="published", expires=replacement)
    assert after["status"] == "published" and after["updated_at"] == HOUR
    assert after["owner_expires_at"] == ("2026-11-12T13:00:00.000Z" if replacement else None)
    assert client.get(made["address"]).status_code == 200


@pytest.mark.parametrize("replacement", ["", "7d"])
def test_edit_before_tick_cannot_revive_a_page(L, freeze, replacement):
    freeze(START)
    made = sites.publish(L, "hello")
    freeze(HOUR)
    assert sites.update(L, made["id"], expires="23h")["updated_at"] == START
    freeze(DAY)
    after = sites.update(L, made["id"], expires=replacement)
    assert after["owner_expires_at"] == ("2026-11-19T12:00:00.000Z" if replacement else None)
    assert after["status"] == "unpublished" and after["updated_at"] == START
    assert sites.lookup(made["code"]) is None
    edited = sites.publish(L, "replacement", site_id=made["id"], expires="1h")
    assert edited["updated_at"] == DAY and edited["status"] == "unpublished"
    assert edited["owner_expires_at"] == "2026-11-12T13:00:00.000Z"


def test_short_name_change_keeps_timestamp_and_expiry(account, freeze, monkeypatch):
    monkeypatch.setenv("FREE_MAX", "true")
    freeze(START)
    confirm_list(account)
    page = sites.publish(account, "hello", expires="1d")
    freeze(HOUR)
    renamed = sites.update(account, page["id"], short_name="lunch")
    assert renamed["updated_at"] == START and renamed["owner_expires_at"] == DAY
    freeze(DAY)
    edited = sites.publish(account, "new menu", site_id=page["id"])
    assert edited["status"] == "unpublished" and edited["owner_expires_at"] == DAY
    assert sites.expire_due() == 0
    assert sites.lookup_short("lunch") is None


def test_sweep_never_deletes_a_page_with_an_owner_expiry(L, freeze):
    freeze(START)
    page = sites.publish(L, "hello", expires="1h")
    assert page["expires_at"] == WEEK
    with db.transaction() as conn:  # a second page past the unconfirmed cap of one
        conn.execute(
            "INSERT INTO sites (list_id, kind, code, body, status, expires_at, created_at, updated_at) "
            "SELECT list_id, kind, 'plain1', body, status, expires_at, created_at, updated_at FROM sites WHERE id = ?",
            (page["id"],),
        )
    plain = db.get_db().execute("SELECT id FROM sites WHERE code = 'plain1'").fetchone()
    freeze("2026-12-15T12:00:00Z")
    assert sites.expire_due() == 1
    assert sites.expire_sites() == 0
    freeze("2026-12-19T12:00:00Z")
    assert sites.expire_sites() == 1
    with pytest.raises(NotFoundError):
        sites.get_site(L, plain["id"])
    kept = sites.get_site(L, page["id"])
    assert kept["status"] == "unpublished" and kept["owner_expires_at"] == HOUR
    assert kept["content"] == "hello"


def test_an_expired_folder_site_does_not_block_turning_own_addresses_off(client, monkeypatch, freeze):
    monkeypatch.setenv("SITES_BASE_URL", "http://testserver")
    freeze(START)
    client.post("/api/lists", json={})
    lid = client.get("/api/app/session").json()["list_id"]
    client.headers["X-List"] = str(lid)
    page = sites.publish(lid, "Folder", expires="1h")
    with db.transaction() as conn:
        conn.execute("UPDATE sites SET layout = 'files' WHERE id = ?", (page["id"],))
    assert client.put("/api/app/sites/own-host", json={"on": False}).status_code == 409
    freeze(HOUR)
    stored = db.get_db().execute("SELECT status FROM sites WHERE id = ?", (page["id"],)).fetchone()
    assert stored["status"] == "published"  # before the minute tick
    assert client.put("/api/app/sites/own-host", json={"on": False}).status_code == 200


def test_confirmation_removes_only_trial_deadline(L, freeze):
    freeze(START)
    page = sites.publish(L, "hello", expires="8d")
    freeze(WEEK)
    assert sites.lookup(page["code"]) is None
    assert sites.expire_due() == 0
    confirm_list(L)
    assert sites.lookup(page["code"]) is not None
    freeze("2027-01-01T12:00:00Z")
    assert sites.expire_due() == 1
    assert sites.expire_sites() == 0
    after = sites.get_site(L, page["id"])
    assert after["expires_at"] is None and after["owner_expires_at"] == "2026-11-19T12:00:00.000Z"


def test_file_sync_republishes_and_only_clears_passed_deadline(store, account, freeze):
    freeze(START)
    page = sync_files(store, account)
    sites.update(account, page["id"], expires="1h")
    assert sync_files(store, account)["owner_expires_at"] == HOUR
    freeze(HOUR)
    after = sync_files(store, account)
    assert after["status"] == "published" and after["owner_expires_at"] is None
    assert after["expires_at"] == WEEK


def test_expired_meeting_refuses_fill_before_tick_and_rolls_back(kit, freeze):
    freeze(START)
    record = {"date": "2026-11-11"}
    out = sites.fill_template(kit.lid, kit.template["id"], record)
    sites.update(kit.lid, out["site_id"], expires="1h")
    freeze(HOUR)
    with pytest.raises(sites.FillConflict):
        test_site_template.finish(kit.builder, record)
    assert sites.read_data(kit.lid, kit.builder["id"])["records"] == []


@pytest.mark.anyio
async def test_agents_set_clear_and_republish_over_mcp(connect, acct, freeze):
    freeze(START)
    confirm_list(acct["id"])
    async with connect(f"http://testserver{acct['path']}") as c:
        made = (await call(c, "site_publish", content="# x", expires="7d"))["page"]
        assert made["owner_expires_at"] == WEEK
        assert (await call(c, "site_edit", id=made["id"], expires=""))["site"]["owner_expires_at"] is None
        with pytest.raises(ToolError, match="Nothing was changed"):
            await c.call_tool("site_edit", {"id": made["id"], "expires": "nope"})
        link = (await call(c, "link_create", url="https://example.com", expires="1h"))["link"]
        assert link["owner_expires_at"] == HOUR
        freeze(HOUR)
        after = (await call(c, "site_republish", id=link["id"]))["site"]
        assert after["owner_expires_at"] is None and after["status"] == "published"


@pytest.mark.anyio
async def test_commands_take_expires(http, acct, freeze):
    freeze(START)
    base = acct["path"]
    res = await http.post(f"{base}?cmd=PUBLISH", json={"content": "# x", "expires": 0})
    assert res.status_code == 400 and sites.list_sites(acct["id"]) == []
    res = await http.post(f"{base}?cmd=PUBLISH", json={"content": "# x", "expires": "7d"})
    made = res.json()["page"]
    assert made["owner_expires_at"] == WEEK
    edit = f"{base}?cmd=EDIT_SITE&id={made['id']}"
    assert (await http.post(edit, json={"expires": ""})).json()["site"]["owner_expires_at"] is None
    confirm_list(acct["id"])
    res = await http.post(f"{base}?cmd=SHORTEN", json={"url": "https://example.com", "expires": "1d"})
    link = res.json()["link"]
    assert link["owner_expires_at"] == DAY
    res = await http.post(edit, json={"expires": "nope"})
    assert res.status_code == 400 and "www-authenticate" not in res.headers
    assert (await http.get(edit)).status_code == 405
    assert "expire" in (await http.get(base)).json()["howto"]
    freeze(DAY)
    res = await http.post(f"{base}?cmd=REPUBLISH&id={link['id']}", json={})
    assert res.json()["site"]["owner_expires_at"] is None


def test_browser_api_accepts_expires(served, new_list, freeze):
    freeze(START)
    account = new_list()
    lid, c = account["list_id"], account["client"]
    res = c.post("/api/app/sites", json={"content": "# x", "expires": "1h"})
    assert res.status_code == 200 and res.json()["owner_expires_at"] == HOUR
    path = f"/api/app/sites/{res.json()['id']}"
    res = c.put(path, json={"expires": "7d"})
    assert res.status_code == 200 and res.json()["owner_expires_at"] == WEEK
    assert res.headers["cache-control"] == "no-store"
    res = c.put(path, json={"expires": "nope"})
    assert res.status_code == 400 and res.headers["cache-control"] == "no-store"
    assert c.put(path, json={"expires": "x" * 41}).status_code == 422
    assert c.put(path, json={"expires": ""}).json()["owner_expires_at"] is None
    confirm_list(lid)
    res = c.post("/api/app/sites/links", json={"url": "https://example.com", "expires": "1d"})
    assert res.status_code == 200 and res.json()["owner_expires_at"] == DAY
