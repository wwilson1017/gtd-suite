"""Sites history: retained states, restore, migration and every caller surface."""

import pytest

from backend import backup, common, db, keys, lists, sites
from backend.common import NotFoundError, ValidationError
from backend.tests import test_sites
from backend.tests.conftest import confirm_list, drop_text_triggers
from backend.tests.test_mcp import call


def test_each_content_change_keeps_the_version_before(acct, freeze):
    lid = acct["id"]
    freeze("2026-11-01T12:00:00")
    page = sites.publish(lid, "# One")
    sid = page["id"]
    freeze("2026-11-02T12:00:00")
    sites.update(lid, sid, status="unpublished")
    assert sites.history(lid, sid)[0]["at"] == page["created_at"]
    changed = sites.publish(lid, "# Two", site_id=sid, source="agent", source_client="Writer")
    assert changed["version"] == 2
    versions = sites.history(lid, sid)
    assert [v["version"] for v in versions] == [2, 1]
    assert versions[0]["current"] and versions[0]["by"] == "Writer"
    assert versions[0]["at"] == changed["updated_at"]
    assert not versions[1]["current"] and versions[1]["by"] == "you"
    assert versions[1]["at"] == page["created_at"]
    for v, content in zip(versions, ("# Two", "# One")):
        assert v["available"] and v["layout"] == "body" and v["bytes"] == len(content)
        assert not {"content", "body", "files", "file_count"} & v.keys()
        assert sites.get_version(lid, sid, v["version"]) == {**v, "content": content}
    assert sites.list_sites(lid)[0]["version"] == 2


def test_only_content_format_or_title_makes_a_version(acct, monkeypatch):
    monkeypatch.setenv("FREE_MAX", "true")
    lid = acct["id"]
    confirm_list(lid)
    page = sites.publish(lid, "# One")
    sid = page["id"]
    assert sites.update(lid, sid, title="New title")["version"] == 2
    for fields in (
        {"note": "private"},
        {"folder": "Work"},
        {"status": "unpublished"},
        {"data": "shared"},
        {"data": "off"},
        {"expires": "7d"},
        {"short_name": "example-menu"},
        {"password": "test lock"},
        {"password": ""},
    ):
        assert sites.update(lid, sid, **fields)["version"] == 2
    assert sites.publish(lid, "# One", title="New title", site_id=sid)["version"] == 2
    assert db.get_db().execute("SELECT COUNT(*) FROM site_versions").fetchone()[0] == 1
    assert sites.update(lid, sid, fmt="html")["version"] == 3
    assert sites.get_version(lid, sid, 1)["at"] == page["created_at"]
    copy = sites.duplicate(lid, sid)
    assert copy["version"] == 1 and len(sites.history(lid, copy["id"])) == 1
    link = sites.shorten(lid, "https://example.com", title="Link")
    assert "version" not in sites.update(lid, link["id"], title="Renamed")
    assert db.get_db().execute("SELECT COUNT(*) FROM site_versions WHERE site_id = ?", (link["id"],)).fetchone()[0] == 0


def test_restore_is_one_more_version_and_keeps_the_rest(acct, freeze, monkeypatch):
    monkeypatch.setenv("FREE_MAX", "true")
    lid = acct["id"]
    confirm_list(lid)
    freeze("2026-11-01T12:00:00")
    sid = sites.publish(lid, "A", title="One", data="shared")["id"]
    sites.add_record(sid, "owner", {"keep": True}, list_id=lid)
    sites.publish(lid, "B", fmt="html", title="Two", site_id=sid)
    sites.publish(lid, "C", title="Three", site_id=sid)
    sites.update(lid, sid, note="Keep", folder="Work", status="unpublished", short_name="example-menu", expires="7d")
    sites.link_template(lid, sid, sites.publish(lid, "Template")["id"])
    key = sites.owner_key(lid, sid, "rotate")
    sites.count_view(sid)
    sites.flush_views()
    before = sites.get_site(lid, sid)
    freeze("2026-11-03T12:00:00")
    restored = sites.restore(lid, sid, 1, by="Writer")
    assert restored["version"] == 4 and restored["title"] == "One"
    assert sites.get_site(lid, sid)["content"] == "A"
    assert restored["format"] == "markdown"
    for field in (
        "address",
        "status",
        "note",
        "folder",
        "data",
        "records",
        "locked",
        "short_name",
        "fills",
        "views",
        "owner_expires_at",
    ):
        assert restored[field] == before[field]
    assert sites.owner_key(lid, sid, "get") == key and "owner_key" not in restored
    assert sites.read_data(lid, sid)["records"][0]["data"] == {"keep": True}
    assert len(sites.history(lid, sid)) == 4
    assert sites.history(lid, sid)[0]["by"] == "Writer"
    freeze("2026-11-04T12:00:00")
    for version in (4, 1):
        assert sites.restore(lid, sid, version) == restored
    with pytest.raises(NotFoundError):
        sites.restore(lid, sid, 99)
    link = sites.shorten(lid, "https://example.com")
    other = lists.create_list("UTC")["list_id"]
    for owner, target in ((lid, link["id"]), (other, sid)):
        for operation, args in ((sites.history, ()), (sites.get_version, (1,)), (sites.restore, (1,))):
            with pytest.raises(NotFoundError):
                operation(owner, target, *args)


def test_restoring_content_does_not_reinstate_revoked_grants(acct):
    lid = acct["id"]
    confirm_list(lid)
    sid = sites.publish(lid, "First")["id"]
    sites.link_template(lid, sid, sites.publish(lid, "Template")["id"])
    sites.owner_key(lid, sid, "rotate")
    sites.publish(lid, "Second", site_id=sid)
    sites.link_template(lid, sid, None)
    sites.owner_key(lid, sid, "off")
    assert sites.restore(lid, sid, 1)["fills"] is None
    assert sites.owner_key(lid, sid, "get")["owner_key"] is None


def test_restore_preserves_password_and_takedown(acct, monkeypatch):
    monkeypatch.setenv("OPEN_SIGNUP", "false")
    lid = acct["id"]
    sid = sites.publish(lid, "One")["id"]
    sites.publish(lid, "Two", site_id=sid)
    sites.update(lid, sid, password="keep me")
    with db.transaction() as conn:
        conn.execute("UPDATE sites SET suspended_at = ? WHERE id = ?", (common.now_iso(), sid))
        before = conn.execute("SELECT password_hash, suspended_at FROM sites WHERE id = ?", (sid,)).fetchone()
    restored = sites.restore(lid, sid, 1)
    assert restored["locked"] and restored["suspended_at"] == before["suspended_at"]
    assert db.get_db().execute("SELECT password_hash FROM sites WHERE id = ?", (sid,)).fetchone()[0] == before[0]
    assert sites.lookup(restored["code"]) is None


def test_restore_after_owner_expiry_before_tick(acct, freeze):
    freeze("2026-11-01T12:00:00")
    lid = acct["id"]
    page = sites.publish(lid, "One", expires="1h")
    sites.publish(lid, "Two", site_id=page["id"])
    freeze("2026-11-01T13:00:00")
    restored = sites.restore(lid, page["id"], 1)
    assert restored["owner_expires_at"] == page["owner_expires_at"]
    assert restored["expires_at"] == page["expires_at"] and restored["status"] == "unpublished"
    assert db.get_db().execute("SELECT status FROM sites").fetchone()[0] == "unpublished"


def test_restore_checks_the_current_size_limit(acct, monkeypatch):
    lid = acct["id"]
    with monkeypatch.context() as m:
        m.setenv("OPEN_SIGNUP", "false")
        sid = sites.publish(lid, "x" * (common.SITE_MAX_BYTES + 1))["id"]
    sites.publish(lid, "Small", site_id=sid)
    before = sites.get_site(lid, sid)
    with pytest.raises(ValidationError, match="at most"):
        sites.restore(lid, sid, 1)
    assert sites.get_site(lid, sid) == before and len(sites.history(lid, sid)) == 2


def test_history_is_pruned_by_count_and_by_bytes(acct, monkeypatch):
    lid = acct["id"]
    monkeypatch.setattr(sites, "HISTORY_KEEP", 3)
    sid = sites.publish(lid, "1")["id"]
    for n in range(2, 7):
        sites.publish(lid, str(n), site_id=sid)
    assert [v["version"] for v in sites.history(lid, sid)] == [6, 5, 4, 3]
    with pytest.raises(NotFoundError):
        sites.get_version(lid, sid, 1)
    monkeypatch.setattr(sites, "HISTORY_MAX_BYTES", 10)
    sites.publish(lid, "é" * 6, site_id=sid)
    sites.publish(lid, "b" * 100, site_id=sid)
    assert [v["version"] for v in sites.history(lid, sid)] == [8, 7]
    assert sites.get_version(lid, sid, 7)["content"] == "é" * 6
    sites.restore(lid, sid, 7)
    assert [v["version"] for v in sites.history(lid, sid)] == [9, 8]


@pytest.mark.parametrize("raw", [False, True])
def test_deleting_a_page_takes_its_history(acct, raw):
    lid = acct["id"]
    sid = sites.publish(lid, "One")["id"]
    sites.publish(lid, "Two", site_id=sid)
    if raw:
        with db.transaction() as conn:
            conn.execute("DELETE FROM sites WHERE id = ?", (sid,))
    else:
        sites.delete_site(lid, sid)
    assert db.get_db().execute("SELECT COUNT(*) FROM site_versions").fetchone()[0] == 0


def test_a_database_from_before_history_gains_it(acct, freeze):
    lid = acct["id"]
    freeze("2026-11-01T12:00:00")
    page = sites.publish(lid, "One")
    freeze("2026-11-02T12:00:00")
    updated = sites.update(lid, page["id"], status="unpublished")
    with db.transaction() as conn:
        drop_text_triggers(conn)
        conn.execute("DROP TABLE site_versions")
        for column in ("version_at", "version_by", "version"):
            conn.execute(f"ALTER TABLE sites DROP COLUMN {column}")
    conn = db.get_db()
    conn.executescript(db._SCHEMA)
    db._migrate(conn)
    row = dict(conn.execute("SELECT * FROM sites").fetchone())
    assert row["version"] == 1 and row["version_at"] == updated["updated_at"] != page["created_at"]
    assert conn.execute("SELECT COUNT(*) FROM site_versions").fetchone()[0] == 0
    db._migrate(conn)
    assert dict(conn.execute("SELECT * FROM sites").fetchone()) == row
    assert sites.publish(lid, "Two", site_id=page["id"])["version"] == 2


def test_restore_and_admin_delete_carry_the_versions(acct, capsys):
    from scripts import admin, restore_list

    lid = acct["id"]
    sid = sites.publish(lid, "One")["id"]
    sites.publish(lid, "Two", site_id=sid)
    before = sites.history(lid, sid)
    snapshot = backup.snapshot()
    sites.publish(lid, "Three", site_id=sid)
    restore_list.restore(snapshot, lid, db.db_path())
    assert sites.history(lid, sid) == before
    assert sites.get_version(lid, sid, 1)["content"] == "One"
    assert sites.get_site(lid, sid)["content"] == "Two"
    assert admin.main(["delete", str(lid), "--no-snapshot"]) == 1
    assert "1 site versions" in capsys.readouterr().out
    assert admin.main(["delete", str(lid), f"--yes-delete-list-{lid}", "--no-snapshot"]) == 0
    assert db.get_db().execute("SELECT COUNT(*) FROM site_versions").fetchone()[0] == 0


@pytest.mark.anyio
async def test_the_agent_reads_history_and_restores_over_mcp(connect, http, acct):
    async with connect(f"http://testserver{acct['path']}", name="Writer") as c:
        tools = {t.name: t for t in await c.list_tools()}
        assert tools["site_history"].annotations.read_only_hint is True
        assert tools["site_restore"].annotations.read_only_hint is False
        assert tools["site_restore"].annotations.destructive_hint is False
        assert not [n for n in tools if n.startswith("site_") and "delete" in n]
        page = (await call(c, "site_publish", content="First"))["page"]
        sid = page["id"]
        await call(c, "site_publish", id=sid, content="Second")
        versions = (await call(c, "site_history", id=sid))["versions"]
        assert len(versions) == 2 and all("content" not in v for v in versions)
        assert (await call(c, "site_history", id=sid, version=1))["version"]["content"] == "First"
        assert (await call(c, "site_restore", id=sid, version=1))["page"]["version"] == 3
        assert sites.history(acct["id"], sid)[0]["by"] == "Writer"
        await call(c, "site_edit", id=sid, title="Edited")
        assert sites.history(acct["id"], sid)[0]["by"] == "Writer"
        assert sites.get_site(acct["id"], sid)["version"] == 4
    response = await http.get(test_sites.path_of(page), headers=test_sites.ON_SITES)
    assert response.status_code == 200 and "First" in response.text and "Second" not in response.text
    sites.flush_views()


@pytest.mark.parametrize("client", [None, "", " you ", "YOU"])
def test_an_agent_cannot_call_itself_the_person(acct, client):
    lid = acct["id"]
    page = sites.publish(lid, "One", source="agent", source_client=client)
    sites.publish(lid, "Two", site_id=page["id"], source="agent", source_client=client)
    assert [v["by"] for v in sites.history(lid, page["id"])] == ["agent", "agent"]


@pytest.mark.anyio
async def test_the_commands_read_history_and_restore(http, acct):
    base, lid = acct["path"], acct["id"]
    page = (await http.post(f"{base}?cmd=PUBLISH", json={"content": "First"})).json()["page"]
    sid = page["id"]
    await http.post(f"{base}?cmd=PUBLISH&id={sid}", json={"content": "Second"})
    history_url = f"{base}?cmd=SITE_HISTORY&id={sid}"
    restore_url = f"{base}?cmd=RESTORE_SITE&id={sid}&version=1"
    response = await http.get(history_url)
    assert response.status_code == 200 and len(response.json()["versions"]) == 2
    assert (await http.get(history_url + "&version=1")).json()["version"]["content"] == "First"
    assert (await http.get(restore_url)).status_code == 405
    assert sites.get_site(lid, sid)["version"] == 2
    response = await http.post(restore_url, headers={"User-Agent": "Restorer/1.0"})
    assert response.status_code == 200 and response.json()["page"]["version"] == 3
    assert sites.history(lid, sid)[0]["by"] == "Restorer"
    assert (await http.post(restore_url, json={"extra": True})).status_code == 400
    assert sites.get_site(lid, sid)["version"] == 3
    response = await http.post(
        f"{base}?cmd=EDIT_SITE&id={sid}", json={"title": "Edited"}, headers={"User-Agent": "Editor/1.0"}
    )
    assert response.status_code == 200
    assert sites.history(lid, sid)[0]["by"] == "Editor"
    guide = (await http.get(base)).json()
    assert {"SITE_HISTORY", "RESTORE_SITE"} <= set(guide["commands"])
    assert "history" in guide["howto"]
    with db.transaction() as conn:
        lists.set_app_in(conn, lid, "sites", False)
    for method, url in (("GET", history_url), ("POST", restore_url)):
        response = await http.request(method, url)
        assert response.status_code == 400 and "Simple Sites is off" in response.json()["error"]


@pytest.mark.anyio
async def test_a_read_only_key_reads_history_and_cannot_restore(http, acct):
    page = sites.publish(acct["id"], "First")
    sites.publish(acct["id"], "Second", site_id=page["id"])
    key = keys.create(acct["id"], "History reader", app="all", access="read")
    headers = {"Authorization": f"Bearer {key['key']}"}
    for args in ({"id": page["id"]}, {"id": page["id"], "version": 1}):
        assert (await http.post("/api/v1/tools/site_history", headers=headers, json=args)).status_code == 200
    response = await http.post("/api/v1/tools/site_restore", headers=headers, json={"id": page["id"], "version": 1})
    assert response.status_code == 403
    assert sites.get_site(acct["id"], page["id"])["version"] == 2


def test_the_browser_lists_shows_and_restores(served, new_list):
    made = new_list()
    c, lid = made["client"], made["list_id"]
    page = sites.publish(lid, "First", source="agent", source_client="Writer")
    sites.publish(lid, "Second", site_id=page["id"])
    base = f"/api/app/sites/{page['id']}/versions"
    assert len(c.get(base).json()["versions"]) == 2
    response = c.get(base + "/1")
    assert response.status_code == 200 and response.json()["content"] == "First"
    assert response.headers["cache-control"] == "no-store"
    response = c.post(base + "/1/restore")
    assert response.status_code == 200 and response.json()["version"] == 3
    assert response.headers["cache-control"] == "no-store"
    assert c.get(base).json()["versions"][0]["by"] == "you"
    assert c.post(base + "/2/restore", headers={"Sec-Fetch-Site": "cross-site"}).status_code == 403
    assert c.post(base + "/2/restore", headers={"X-List": "999"}).status_code == 409
    assert sites.get_site(lid, page["id"])["version"] == 3
    other = new_list()["client"]
    for client, suffix, method in (
        (other, "", "get"),
        (other, "/1", "get"),
        (other, "/1/restore", "post"),
        (c, "/99", "get"),
        (c, "/99/restore", "post"),
    ):
        response = getattr(client, method)(base + suffix)
        assert response.status_code == 404 and response.headers["cache-control"] == "no-store"
