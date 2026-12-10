"""Own page addresses require browser consent; agents only suggest them, except
meeting_enable_own_address, which turns them on from the main agent link."""

from types import SimpleNamespace

import pytest
from fastmcp.exceptions import ToolError

from backend import agent_cmd, apps, boards, db, keys, lists, mcp_server, notes, service, sites, sites_agent
from backend.tests.conftest import confirm_list, turn_on
from backend.tests.test_connect import approve, create, start
from backend.tests.test_mcp import anyio_backend, app, connect, http  # noqa: F401 (fixtures)


def test_migration_enables_only_existing_folder_accounts(L):
    other = lists.create_list("UTC")["list_id"]
    empty = lists.create_list("UTC")["list_id"]
    page = sites.publish(L, "Folder")
    sites.publish(other, "Body")
    with db.transaction() as conn:
        conn.execute("UPDATE sites SET layout = 'files', status = 'unpublished' WHERE id = ?", (page["id"],))
        conn.execute("ALTER TABLE lists DROP COLUMN sites_own_host")
    db.init_db()
    assert [lists.get_list(lid)["sites_own_host"] for lid in (L, other, empty)] == [1, 0, 0]
    with db.transaction() as conn:
        conn.execute("UPDATE lists SET sites_own_host = 0 WHERE id = ?", (L,))
        conn.execute("UPDATE lists SET sites_own_host = 1 WHERE id = ?", (other,))
    db.init_db()
    assert [lists.get_list(lid)["sites_own_host"] for lid in (L, other, empty)] == [0, 1, 0]


@pytest.mark.parametrize("gate", [None, "", "{other}"])
def test_migration_keeps_accounts_the_retired_gate_served(L, monkeypatch, gate):
    other = lists.create_list("UTC")["list_id"]
    plain = lists.create_list("UTC")["list_id"]
    sites.publish(L, "Body")
    sites.publish(other, "Body")
    monkeypatch.setenv("SITES_CONTENT_DOMAIN", "content.example")
    if gate is None:
        monkeypatch.delenv("SITES_CONTENT_LISTS", raising=False)
    else:
        monkeypatch.setenv("SITES_CONTENT_LISTS", gate.format(other=other))
    with db.transaction() as conn:
        conn.execute("ALTER TABLE lists DROP COLUMN sites_own_host")
    db.init_db()
    on = [lists.get_list(lid)["sites_own_host"] for lid in (L, other, plain)]
    assert on == {None: [1, 1, 0], "": [0, 0, 0], "{other}": [0, 1, 0]}[gate]


def test_browser_setting_guards_and_folder_refusal(client):
    path = "/api/app/sites/own-host"
    assert client.put(path, json={"on": True}).status_code == 401
    client.post("/api/lists", json={})
    session = client.get("/api/app/session").json()
    lid = session["list_id"]
    assert session["sites_own_host"] is False
    assert client.put(path, json={"on": True}).status_code == 409
    client.headers["X-List"] = str(lid + 1)
    assert client.put(path, json={"on": True}).status_code == 409
    client.headers["X-List"] = str(lid)
    assert client.put(path, json={"on": True}, headers={"Sec-Fetch-Site": "cross-site"}).status_code == 403
    response = client.put(path, json={"on": True})
    assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
    assert client.get("/api/app/session").json()["sites_own_host"] is True
    page = sites.publish(lid, "Folder")
    with db.transaction() as conn:
        conn.execute("UPDATE sites SET layout = 'files' WHERE id = ?", (page["id"],))
    response = client.put(path, json={"on": False})
    assert response.status_code == 409 and response.headers["cache-control"] == "no-store"
    assert response.json() == {"error": "Unpublish your folder sites first: they only work at their own address."}
    assert client.get("/api/app/session").json()["sites_own_host"] is True
    sites.update(lid, page["id"], status="unpublished")
    assert client.put(path, json={"on": False}).status_code == 200
    assert client.get("/api/app/session").json()["sites_own_host"] is False


@pytest.mark.parametrize("choice", [None, False, True])
def test_connect_consent(client, monkeypatch, choice):
    monkeypatch.setenv("SITES_BASE_URL", "http://testserver")
    code = start(client)
    lid = create(client, code)
    assert approve(client, code, **({} if choice is None else {"own_host": choice})).status_code == 200
    assert bool(lists.get_list(lid)["sites_own_host"]) is (choice is True)
    # An absent or unchecked choice never turns an existing setting off.
    with db.transaction() as conn:
        conn.execute("UPDATE lists SET sites_own_host = 1 WHERE id = ?", (lid,))
    code = start(client)
    assert (
        approve(
            client, code, typed_code=code["user_code"], **({} if choice is None else {"own_host": choice})
        ).status_code
        == 200
    )
    assert lists.get_list(lid)["sites_own_host"] == 1


@pytest.mark.parametrize(
    "word", ["LOCALstorage", "sessionStorage", "indexedDB", "fetch(", "youtube.com/embed", "youtube-nocookie.com/embed"]
)
def test_agent_publish_suggestion(L, monkeypatch, word):
    monkeypatch.setenv("SITES_CONTENT_DOMAIN", "content.example")
    monkeypatch.setenv("SITES_BASE_URL", "https://sites.example")
    token = mcp_server._list_id.set(L)
    try:
        result = sites_agent.site_publish(content=word, note="Private note")
        assert "note" in result and "Settings (https://sites.example/app/connect/addresses)" in result["note"]
        assert word.lower() in result["note"].lower()
        assert result["page"]["note"] == "Private note"
        page_id = result["page"]["id"]
        assert "note" in sites_agent.site_publish(content=word, id=page_id)
        with db.transaction() as conn:
            conn.execute("UPDATE lists SET sites_own_host = 1 WHERE id = ?", (L,))
        assert "note" not in sites_agent.site_publish(content=word, id=page_id)
        with db.transaction() as conn:
            conn.execute("UPDATE lists SET sites_own_host = 0 WHERE id = ?", (L,))
        assert "note" not in sites_agent.site_publish(content="Plain", id=page_id)
        monkeypatch.delenv("SITES_CONTENT_DOMAIN")
        assert "note" not in sites_agent.site_publish(content=word, id=page_id)
    finally:
        mcp_server._list_id.reset(token)


def _dummy(schema: dict, flag: bool):
    """A value of the property's type: a nullable one takes its non-null branch."""
    kinds = [schema.get("type")] + [branch.get("type") for branch in schema.get("anyOf", [])]
    kind = next((k for k in kinds if k not in (None, "null")), "string")
    if "enum" in schema:
        return schema["enum"][0]
    return {"integer": 1, "number": 1, "boolean": flag, "array": [], "object": {}}.get(kind, "1")


def _own_host(list_id: int) -> int:
    return lists.get_list(list_id)["sites_own_host"]


def _set_own_host(list_id: int, on: int) -> None:
    with db.transaction() as conn:
        conn.execute("UPDATE lists SET sites_own_host = ? WHERE id = ?", (on, list_id))


@pytest.mark.anyio
@pytest.mark.parametrize("start", [0, 1])
async def test_agents_cannot_change_own_host(connect, http, monkeypatch, start):
    """An own address is the person's choice (AGENTS.md, the isolated content domain rule):
    it gives every page its own origin, so only the person may turn it off, and an AI may
    only turn it on through the one named exception, meeting_enable_own_address on the
    main agent link, which morning meeting setup needs. A delegated key never reaches it:
    keys are handed to other programs and people, and the setting is the account's.
    This runs every write tool and command with type-shaped arguments (ids 1, each flag
    on and off) on an account that has something of every kind, rather than trusting names."""
    monkeypatch.setenv("SITES_BASE_URL", "https://sites.example")
    monkeypatch.setenv("SITES_CONTENT_DOMAIN", "content.example")
    made = lists.create_list("UTC")
    lid, url = made["list_id"], f"http://testserver/link/{made['agent_token']}"
    for each in apps.APPS:
        turn_on(lid, each)
    confirm_list(lid)
    service.create_todo(lid, "A todo")
    boards.create_board(lid, "Safety")
    notes.create(lid, body="A note")
    sites.publish(lid, "A page")
    _set_own_host(lid, start)

    async with connect(url) as c:
        tools = {t.name: t for t in await c.list_tools()}
        assert tools["meeting_enable_own_address"].input_schema["properties"] == {}  # no "off" to pass
        for name, tool in sorted(tools.items()):
            if tool.annotations.read_only_hint:
                continue
            schema = tool.input_schema
            required = {k: _dummy(schema["properties"][k], True) for k in schema.get("required", [])}
            for args in (
                required,
                {k: _dummy(v, True) for k, v in schema["properties"].items()},
                {k: _dummy(v, False) for k, v in schema["properties"].items()},
            ):
                try:
                    await c.call_tool(name, args)
                except Exception:  # refused or bad arguments: what matters is the setting
                    pass
                # Only the exception turns it on; from on, nothing turns it off.
                assert _own_host(lid) == (1 if start or name == "meeting_enable_own_address" else 0), (name, args)
                _set_own_host(lid, start)

    commands = agent_cmd._commands(list(apps.APPS))
    assert commands["MEETING_ENABLE_OWN_ADDRESS"].args == {}
    for name, command in sorted(commands.items()):
        if not command.write:
            continue
        query = {k: {"boolean": "true", "date": "2026-12-01"}.get(arg.kind, "1") for k, arg in command.args.items()}
        for body in ({}, {"on": False}, {"on": True}):
            await http.post(f"/link/{made['agent_token']}", params={"cmd": name, **query}, json=body)
            turned_on = name == "MEETING_ENABLE_OWN_ADDRESS" and body == {}  # it refuses any field
            assert _own_host(lid) == (1 if start or turned_on else 0), (name, body)
            _set_own_host(lid, start)

    key = keys.create(lid, "delegated", "all", "write")["key"]
    async with connect("http://testserver/mcp", headers={"Authorization": f"Bearer {key}"}) as c:
        assert "meeting_enable_own_address" not in {t.name for t in await c.list_tools()}
        with pytest.raises(ToolError, match="Only the main agent link"):
            await c.call_tool("meeting_enable_own_address", {})
    refused = await http.post(
        "/api/v1/tools/meeting_enable_own_address", json={}, headers={"Authorization": f"Bearer {key}"}
    )
    assert refused.status_code == 403 and "Only the main agent link" in refused.text
    assert _own_host(lid) == start


@pytest.mark.anyio
async def test_enable_own_address_needs_a_content_domain(connect, monkeypatch):
    monkeypatch.setenv("SITES_BASE_URL", "https://sites.example")
    made = lists.create_list("UTC")
    turn_on(made["list_id"], "sites")
    async with connect(f"http://testserver/link/{made['agent_token']}") as c:
        with pytest.raises(ToolError, match="no content domain"):
            await c.call_tool("meeting_enable_own_address", {})
        assert _own_host(made["list_id"]) == 0
        monkeypatch.setenv("SITES_CONTENT_DOMAIN", "content.example")
        result = (await c.call_tool("meeting_enable_own_address", {})).data
    assert result["sites_own_host"] is True and "now on" in result["message"]
    assert _own_host(made["list_id"]) == 1


def test_command_publish_and_update_suggestion(L, monkeypatch):
    monkeypatch.setenv("SITES_BASE_URL", "https://sites.example")
    monkeypatch.setenv("SITES_CONTENT_DOMAIN", "content.example")
    ctx = SimpleNamespace(list_id=L, client="test")
    result = sites_agent._publish(ctx, {}, {"content": "localStorage"})
    assert "note" in result
    result = sites_agent._publish(ctx, {"id": result["page"]["id"]}, {"content": "indexedDB"})
    assert "indexedDB" in result["note"]


def test_command_update_without_content_has_no_note(L, monkeypatch):
    monkeypatch.setenv("SITES_BASE_URL", "https://sites.example")
    monkeypatch.setenv("SITES_CONTENT_DOMAIN", "content.example")
    ctx = SimpleNamespace(list_id=L, client="test")
    page = sites_agent._publish(ctx, {}, {"content": "plain"})["page"]
    assert "note" not in sites_agent._publish(ctx, {"id": page["id"]}, {"title": "Renamed"})


def test_folder_site_cannot_be_republished_while_off(client, monkeypatch):
    monkeypatch.setenv("SITES_BASE_URL", "http://testserver")
    client.post("/api/lists", json={})
    lid = client.get("/api/app/session").json()["list_id"]
    client.headers["X-List"] = str(lid)
    page = sites.publish(lid, "Folder")
    with db.transaction() as conn:
        conn.execute("UPDATE sites SET layout = 'files', status = 'unpublished' WHERE id = ?", (page["id"],))
    assert client.put("/api/app/sites/own-host", json={"on": False}).status_code == 200
    with pytest.raises(sites.ValidationError, match="needs its own address"):
        sites.update(lid, page["id"], status="published")
    refused = client.put(f"/api/app/sites/{page['id']}", json={"status": "published"})
    assert refused.status_code == 400 and "own address" in refused.text
    assert client.put("/api/app/sites/own-host", json={"on": True}).status_code == 200
    assert sites.update(lid, page["id"], status="published")["status"] == "published"


def test_listing_reads_the_setting_once(L, monkeypatch):
    monkeypatch.setenv("SITES_BASE_URL", "https://sites.example")
    monkeypatch.setenv("SITES_CONTENT_DOMAIN", "content.example")
    with db.transaction() as conn:
        conn.execute("UPDATE lists SET sites_own_host = 1, email_verified_at = '2026-01-01' WHERE id = ?", (L,))
    for i in range(5):
        sites.publish(L, f"Page {i}")
    seen: list[str] = []
    db.get_db().set_trace_callback(seen.append)
    try:
        listed = sites.list_sites(L)
    finally:
        db.get_db().set_trace_callback(None)
    assert all(".content.example/" in page["address"] for page in listed)
    assert sum("sites_own_host" in sql for sql in seen) == 1
