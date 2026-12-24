"""Copies are new pages with independent addresses, records and file manifests."""

import pytest

from backend import common, db, lists, sites, storage
from backend.common import NotFoundError, ValidationError
from backend.tests.conftest import confirm_list
from backend.tests.test_mcp import anyio_backend as anyio_backend, app as app, call, connect as connect, http as http
from backend.tests.test_site_sync import account as account, publish, store as store
from backend.tests.test_sites import acct as acct, served as served


@pytest.fixture()
def lid(acct):
    confirm_list(acct["id"])
    return acct["id"]


@pytest.mark.parametrize("fmt,content", [("markdown", "# Menu\nCafé"), ("html", "<p>Café</p>")])
@pytest.mark.parametrize("status", ["published", "unpublished"])
def test_copy_keeps_content_and_filing(lid, freeze, fmt, content, status):
    freeze("2030-01-01T09:00:00")
    original = sites.publish(lid, content, fmt, title="Menu", name="menu", note="For Jo", folder="Work")
    sites.update(lid, original["id"], status=status)
    copied_at = common.to_iso(freeze("2030-01-02T09:00:00"))
    copy = sites.duplicate(lid, original["id"])
    for field in ("format", "title", "name", "note", "folder", "bytes", "size", "layout"):
        assert copy[field] == original[field]
    for field in ("id", "code", "address", "data_url"):
        assert copy[field] != original[field]
    assert copy["status"] == status
    assert sites.get_site(lid, copy["id"])["content"] == content
    assert copy["created_at"] == copy["updated_at"] == copied_at
    assert sites.list_sites(lid)[0]["id"] == copy["id"]


def test_overrides_and_validation(lid, monkeypatch):
    original = sites.publish(lid, "# Menu", name="menu")
    copy = sites.duplicate(lid, original["id"], name="a" * 20, title="Dinner")
    assert (copy["name"], copy["title"]) == ("a" * 20, "Dinner")
    for fields in ({"name": "a" * 21}, {"title": "\udfff"}):
        with pytest.raises(ValidationError):
            sites.duplicate(lid, original["id"], **fields)
    monkeypatch.setattr(sites, "_page_bytes", lambda conn, list_id: 3)
    with pytest.raises(ValidationError, match="at most"):
        sites.duplicate(lid, original["id"])
    assert len(sites.list_sites(lid)) == 2
    assert sites.get_site(lid, original["id"])["title"] == "Menu"


def test_copy_is_page_only_and_owner_only(lid):
    link = sites.shorten(lid, "https://example.com")
    other = lists.create_list("UTC")["list_id"]
    theirs = sites.publish(other, "# Private")
    for site_id in (link["id"], theirs["id"], 99999):
        with pytest.raises(NotFoundError, match="Page not found"):
            sites.duplicate(lid, site_id)
    assert len(sites.list_sites(lid)) == 1


def test_cap_and_expiry(new_list):
    made = new_list()
    lid = made["list_id"]
    original = sites.publish(lid, "# Menu")
    assert original["expires_at"]
    res = made["client"].post(f"/api/app/sites/{original['id']}/copy")
    assert res.status_code == 400 and "holds 1 page" in res.json()["detail"]
    assert res.headers["cache-control"] == "no-store"
    assert len(sites.list_sites(lid)) == 1
    confirm_list(lid)
    assert sites.duplicate(lid, original["id"])["expires_at"] is None
    assert len(sites.list_sites(lid, kind="page")) == 2


def test_suspended_page_cannot_be_copied(lid):
    original = sites.publish(lid, "# Menu")
    with db.transaction() as conn:
        conn.execute("UPDATE sites SET suspended_at = ? WHERE id = ?", (common.now_iso(), original["id"]))
    with pytest.raises(ValidationError, match="operator"):
        sites.duplicate(lid, original["id"])
    assert len(sites.list_sites(lid)) == 1


@pytest.mark.parametrize("mode", ["collect", "shared", "owner"])
def test_data_mode_but_no_records(lid, mode, monkeypatch):
    original = sites.publish(lid, "# Data", data=mode)
    sites.add_record(original["id"], "owner", {"ack": 1}, list_id=lid)
    if mode != "owner":
        sites.add_record(original["code"], "visitor", {"answer": 2})
    copy = sites.duplicate(lid, original["id"])
    assert copy["data"] == mode and copy["records"] == 0
    assert sites.read_data(lid, copy["id"])["records"] == []
    assert len(sites.read_data(lid, original["id"])["records"]) == (1 if mode == "owner" else 2)
    monkeypatch.setattr(sites, "_data_caps", lambda conn, list_id: (0, 0))
    assert sites.duplicate(lid, original["id"])["data"] == "off"


def test_copy_keeps_legacy_content_without_inheriting_integrations(account, monkeypatch):
    monkeypatch.setenv("OPEN_SIGNUP", "false")
    template = sites.publish(account, "# Template")
    page = sites.publish(account, "Builder", "html", data="owner")
    pid = page["id"]
    key = sites.owner_key(account, pid, "rotate")["owner_key"]
    content = f"<script>save('{page['data_url']}', '{key}')</script>"
    sites.update(account, pid, content=content, short_name="builder")
    sites.link_template(account, pid, template["id"])
    with db.transaction() as conn:
        conn.execute("UPDATE sites SET last_fill_at = ?, legacy_path = 1 WHERE id = ?", (common.now_iso(), pid))
    copy = sites.duplicate(account, pid)
    assert sites.get_site(account, copy["id"])["content"] == content
    assert copy["address"].startswith("https://sites.example/")
    assert copy["data_url"] != page["data_url"]
    row = sites._row(db.get_db(), account, copy["id"])
    assert all(row[k] is None for k in ("short_name", "short_grace_until", "owner_key", "fills", "last_fill_at"))
    assert "owner_key" not in copy


def test_folder_copy_shares_storage_and_survives_deletion(account, store, client):
    data = {"index.html": b"<h1>Hello</h1>", "app.js": b"alert(1)"}
    original = publish(store, account, data)
    conn = db.get_db()
    used = storage.used(conn, account)
    copy = sites.duplicate(account, original["id"])
    assert copy["layout"] == "files" and copy["file_count"] == 2
    assert copy["address"] != original["address"] and copy["code"] != original["code"]
    assert sites._row(conn, account, copy["id"])["client_ref"] is None
    assert storage.used(conn, account) == used
    manifest = sites.file_manifest(conn, account, original["id"])
    assert sites.file_manifest(conn, account, copy["id"]) == [dict(f, site_id=copy["id"]) for f in manifest]
    sites.delete_site(account, original["id"])
    for path, body in data.items():
        assert client.get(copy["address"] + path).content == body


@pytest.mark.parametrize("missing", ["blobs", "files", "own_address"])
def test_folder_copy_requires_complete_files_and_sync_settings(account, store, missing):
    original = publish(store, account)
    with db.transaction() as conn:
        if missing == "own_address":
            conn.execute("UPDATE lists SET sites_own_host = 0 WHERE id = ?", (account,))
        elif missing == "blobs":
            conn.execute("DELETE FROM site_blobs")
        else:
            conn.execute("DELETE FROM site_files")
    with pytest.raises(ValidationError):
        sites.duplicate(account, original["id"])
    assert len(sites.list_sites(account)) == 1


def test_browser_guards_errors_and_locked_copy(new_list, monkeypatch):
    monkeypatch.setenv("OPEN_SIGNUP", "false")
    made = new_list()
    lid, browser = made["list_id"], made["client"]
    confirm_list(lid)
    original = sites.publish(lid, "# Private")
    sites.update(lid, original["id"], password="open sesame")
    with db.transaction() as conn:
        conn.execute("UPDATE sites SET views = 9 WHERE id = ?", (original["id"],))
    url = f"/api/app/sites/{original['id']}/copy"
    for headers, status in [({"X-List": ""}, 409), ({"Sec-Fetch-Site": "cross-site"}, 403)]:
        res = browser.post(url, headers=headers)
        assert res.status_code == status
        assert res.headers["cache-control"] == "no-store"
    res = browser.post(url)
    assert res.status_code == 200 and res.headers["cache-control"] == "no-store"
    copy = res.json()
    assert copy["locked"] and "password_hash" not in copy and "pbkdf2" not in res.text
    conn = db.get_db()
    old_row = sites._row(conn, lid, original["id"])
    new_row = sites._row(conn, lid, copy["id"])
    assert new_row["views"] == 0 and old_row["views"] == 9
    assert new_row["password_hash"] == old_row["password_hash"]
    assert sites.check_password(new_row, "open sesame")
    assert not sites.unlocked(new_row, sites.unlock_cookie(old_row))
    assert sites.unlocked(new_row, sites.unlock_cookie(new_row))
    assert copy["source"] == "ui" and copy["source_client"] is None
    res = browser.post("/api/app/sites/99999/copy")
    assert res.status_code == 404 and res.headers["cache-control"] == "no-store"


@pytest.mark.anyio
async def test_mcp_and_command_copy_with_overrides(connect, http, acct, lid):
    original = sites.publish(lid, "# Menu")
    async with connect(f"http://testserver{acct['path']}") as client:
        tool = next(t for t in await client.list_tools() if t.name == "site_copy")
        assert tool.annotations and tool.annotations.read_only_hint is False
        assert set(tool.input_schema["properties"]) == {"id", "name", "title"}
        copy = (await call(client, "site_copy", id=original["id"], name="dinner", title="Dinner"))["page"]
        assert copy["address"] != original["address"]
        assert (copy["name"], copy["title"], copy["source"]) == ("dinner", "Dinner", "agent")
        assert copy["source_client"]
    url = f"{acct['path']}?cmd=COPY_SITE&id={original['id']}"
    assert (await http.get(url)).status_code == 405
    res = await http.post(url, json={"name": "lunch", "title": "Lunch"}, headers={"User-Agent": "copy-client"})
    assert res.status_code == 200
    copy = res.json()["page"]
    assert (copy["name"], copy["title"], copy["source"]) == ("lunch", "Lunch", "agent")
    assert copy["source_client"] == "copy-client"
    assert (await http.post(url, json={"source": "ui"})).status_code == 400
    assert (await http.post(url)).json()["page"]["title"] == "Menu"


def test_locked_copy_needs_the_locking_feature(lid):
    original = sites.publish(lid, "# Private")
    with db.transaction() as conn:  # locked while the account could lock pages
        conn.execute(
            "UPDATE sites SET password_hash = ? WHERE id = ?", (sites._hash_password("open sesame"), original["id"])
        )
    assert not sites._shows_views(db.get_db(), lid)  # and now it cannot
    with pytest.raises(ValidationError):
        sites.duplicate(lid, original["id"])
    assert len(sites.list_sites(lid)) == 1
    assert sites.get_site(lid, original["id"])["locked"]


def test_copy_starts_without_the_owner_expiry(lid):
    original = sites.publish(lid, "# Menu", expires="7d")
    assert original["owner_expires_at"]
    assert sites.duplicate(lid, original["id"])["owner_expires_at"] is None
