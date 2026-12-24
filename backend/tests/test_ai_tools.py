"""The record of AI tools (lists.seen_ai): which have called an account's agent link and
when each last did, kept for the person's Connect your AI page. A call counts when it succeeds at
starting an MCP session, running a tool or running a named command; nothing else does, and
a request from a web page never does."""

import sqlite3

import pytest
from fastmcp.exceptions import ToolError

from backend import apps, automation, boards, brain, cleanup, db, keys, lists, mcp_server, notes, samples, service
from backend.tests import test_mcp
from backend.tests.conftest import only, turn_on
from scripts import admin

pytestmark = pytest.mark.anyio

# The MCP suite's fixtures, under their own names: pytest looks a fixture up in the module that asks for it.
anyio_backend, app, http, connect, made = (
    test_mcp.anyio_backend,
    test_mcp.app,
    test_mcp.http,
    test_mcp.connect,
    test_mcp.made,
)
INIT, MCP_HEADERS = test_mcp.INIT, test_mcp.MCP_HEADERS


def seen(list_id: int) -> list[tuple]:
    rows = db.get_db().execute(
        "SELECT name, last_seen_at FROM ai_tools WHERE list_id = ? ORDER BY first_seen_at, name", (list_id,)
    )
    return [tuple(r) for r in rows]


def names(list_id: int) -> list[str]:
    return [name for name, _ in seen(list_id)]


def link(made: dict) -> str:
    return f"/link/{made['agent_token']}"


# ── lists.seen_ai ─────────────────────────────────────────────────────────────


def record_link_call(list_id: int, name: str | None) -> None:
    lists.seen_ai(list_id, name, lists.hash_token(lists.get_list(list_id)["agent_token"]))


def via(list_id: int) -> dict[str, str]:
    return dict(db.get_db().execute("SELECT name, via FROM ai_tools WHERE list_id = ?", (list_id,)))


def test_rotation_marks_only_main_link_calls_and_a_new_call_recovers_at_once(L, freeze):
    freeze("2026-11-02T10:00:00")
    other = lists.create_list("UTC")["list_id"]
    record_link_call(other, "Claude")
    old = lists.hash_token(lists.get_list(L)["agent_token"])
    lists.seen_ai(L, "Claude", old)
    lists.seen_ai(L, "Jobs", old)
    lists.seen_ai(L, "Jobs", None)  # a key under the same name within the hour: no write
    assert via(L)["Jobs"] == "link"
    freeze("2026-11-02T11:00:01")
    lists.seen_ai(L, "Jobs", None)  # past the hour the key's call is recorded
    lists.seen_ai(L, "Claude", old)
    assert all(t["old_link"] is False for t in lists.ai_tools(L))

    lists.rotate_agent(L)
    assert via(other) == {"Claude": "link"}
    assert {t["name"]: t["old_link"] for t in lists.ai_tools(L)} == {"Claude": True, "Jobs": False}
    freeze("2026-11-02T11:05:00")
    # Calls resolved on the old link that finish after the rotation: a known tool stays as it
    # was, and a new one is still recorded (Enhanced security's first-sighting mail), as old.
    lists.seen_ai(L, "Claude", old)
    lists.seen_ai(L, "Late", old)
    assert via(L) == {"Claude": "old", "Jobs": "key", "Late": "old"}
    assert dict(seen(L))["Claude"] == "2026-11-02T11:00:01.000Z"
    record_link_call(L, "Claude")  # the new link, within the hour of the last stamp
    assert dict(seen(L))["Claude"] == "2026-11-02T11:05:00.000Z"
    assert lists.ai_tools(L)[0] == {"name": "Claude", "old_link": False, "last_used": "2026-11-02", "days_ago": 0}
    assert via(L) == {"Claude": "link", "Jobs": "key", "Late": "old"}


def test_self_host_reset_marks_main_link_calls(L):
    record_link_call(L, "Claude")
    lists.seen_ai(L, "Jobs", None)
    assert lists.reset_single() is not None
    assert via(L) == {"Claude": "old", "Jobs": "key"}


def test_migration_matches_key_and_staff_names_once_within_the_account(L, freeze):
    freeze("2026-11-02T10:00:00")
    other = lists.create_list("UTC")["list_id"]
    key = keys.create(L, "Jobs", "all", "write")
    keys.revoke(L, key["id"])
    keys.create(L, "Staff", kind="link")
    keys.create(L, "Claude", "all", "write")  # never used: not proof the tool called with it
    with db.transaction() as conn:
        conn.execute("UPDATE api_keys SET last_used_at = '2026-11-01' WHERE list_id = ? AND name != 'Claude'", (L,))
    record_link_call(other, "Jobs")
    for name in ("Jobs", "Staff", "Claude"):
        record_link_call(L, name)
    with db.transaction() as conn:
        conn.execute("ALTER TABLE ai_tools DROP COLUMN via")
    db.init_db()
    assert via(L) == {"Jobs": "key", "Staff": "key", "Claude": "link"}
    assert via(other) == {"Jobs": "link"}
    freeze("2026-11-02T11:00:01")
    record_link_call(L, "Jobs")
    db.init_db()
    assert via(L)["Jobs"] == "link"


def test_a_new_tool_is_written_at_once_and_then_stamped_at_most_hourly(L, freeze):
    freeze("2026-11-02T10:00:00")
    record_link_call(L, "Claude")
    assert seen(L) == [("Claude", "2026-11-02T10:00:00.000Z")]
    freeze("2026-11-02T10:59:59")
    record_link_call(L, "Claude")  # within the hour: no write
    record_link_call(L, "Codex")  # a new name does not wait
    assert seen(L) == [("Claude", "2026-11-02T10:00:00.000Z"), ("Codex", "2026-11-02T10:59:59.000Z")]
    freeze("2026-11-02T11:00:01")
    record_link_call(L, "Claude")
    assert seen(L) == [("Claude", "2026-11-02T11:00:01.000Z"), ("Codex", "2026-11-02T10:59:59.000Z")]
    # One account's tools are its own.
    assert seen(lists.create_list("UTC")["list_id"]) == []


def test_a_name_is_cleaned_and_a_tool_that_gives_none_is_stored_empty(L):
    for name in ("  Claude  ", "x" * 300, None, "", "   "):
        record_link_call(L, name)
    assert sorted(names(L)) == ["", "Claude", "x" * 100]


def test_at_the_cap_only_the_tools_already_known_are_stamped(L, freeze, monkeypatch):
    monkeypatch.setattr(lists, "MAX_AI_TOOLS", 2)
    freeze("2026-11-02T10:00:00")
    for name in ("Claude", "Codex", "Grok"):
        record_link_call(L, name)
    assert names(L) == ["Claude", "Codex"]
    freeze("2026-11-02T12:00:00")
    record_link_call(L, "Grok")
    record_link_call(L, "Codex")
    assert seen(L) == [("Claude", "2026-11-02T10:00:00.000Z"), ("Codex", "2026-11-02T12:00:00.000Z")]


def test_a_stamp_that_fails_does_not_fail_the_call_it_records(L, monkeypatch):
    def busy():
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(db, "transaction", busy)
    record_link_call(L, "Claude")  # the tool's call was already answered: nothing is raised
    assert seen(L) == []


def test_the_page_gets_each_tools_last_day_in_the_lists_own_zone_newest_first(L, freeze):
    # L keeps Chicago time: 03:00 UTC on the 3rd is still the evening of the 2nd there.
    with db.transaction() as conn:
        conn.execute("INSERT INTO ai_tools (list_id, name, first_seen_at) VALUES (?, 'Grok', '2026-01-01')", (L,))
    freeze("2026-10-20T15:00:00")
    record_link_call(L, "Codex")
    freeze("2026-11-03T03:00:00")
    record_link_call(L, "Claude")
    assert lists.ai_tools(L) == [
        {"name": "Claude", "old_link": False, "last_used": "2026-11-02", "days_ago": 0},
        {"name": "Codex", "old_link": False, "last_used": "2026-10-20", "days_ago": 13},
        # Known only from what it wrote before the record began: no day.
        {"name": "Grok", "old_link": False, "last_used": None, "days_ago": None},
    ]
    freeze("2026-11-03T07:00:00")  # past midnight in Chicago
    assert lists.ai_tools(L)[0] == {"name": "Claude", "old_link": False, "last_used": "2026-11-02", "days_ago": 1}


def test_the_browser_reads_the_tools_with_its_session_and_again_on_request(client, new_list):
    mine, theirs = new_list(), new_list()
    assert mine["client"].get("/api/app/session").json()["ai_tools"] == []
    record_link_call(mine["list_id"], "Claude")
    tools = mine["client"].get("/api/app/session").json()["ai_tools"]
    assert [t["name"] for t in tools] == ["Claude"] and tools[0]["days_ago"] == 0
    again = mine["client"].get("/api/app/ai-tools")
    assert again.json() == {"ai_tools": tools, "star_nudge": True} and again.headers["cache-control"] == "no-store"
    assert theirs["client"].get("/api/app/ai-tools").json() == {"ai_tools": [], "star_nudge": True}
    mine["client"].post("/api/app/star-nudge/done")  # closed in another tab: this one hears on its next ask
    assert mine["client"].get("/api/app/ai-tools").json() == {"ai_tools": tools, "star_nudge": False}
    client.cookies.clear()
    assert client.get("/api/app/ai-tools", headers={"X-List": str(mine["list_id"])}).status_code == 401


def test_the_star_line_shows_until_the_person_stars_or_closes_it(client, new_list):
    mine, theirs = new_list(), new_list()
    assert mine["client"].get("/api/app/session").json()["star_nudge"] is True
    done = mine["client"].post("/api/app/star-nudge/done")
    assert done.json() == {"star_nudge": False} and done.headers["cache-control"] == "no-store"
    stamped = db.get_db().execute("SELECT star_nudge_at FROM lists WHERE id = ?", (mine["list_id"],)).fetchone()[0]
    mine["client"].post("/api/app/star-nudge/done")  # a second press keeps the first stamp
    again = db.get_db().execute("SELECT star_nudge_at FROM lists WHERE id = ?", (mine["list_id"],)).fetchone()[0]
    assert stamped and again == stamped
    assert mine["client"].get("/api/app/session").json()["star_nudge"] is False
    assert theirs["client"].get("/api/app/session").json()["star_nudge"] is True
    client.cookies.clear()
    assert client.post("/api/app/star-nudge/done", headers={"X-List": str(mine["list_id"])}).status_code == 401


# ── What counts as a call ─────────────────────────────────────────────────────


async def test_starting_a_session_records_the_name_the_client_gives_in_its_handshake(http, made):
    # The User-Agent is an HTTP library's, so the handshake is the only place this client names itself.
    assert (await http.post(link(made), json=INIT, headers=MCP_HEADERS)).status_code == 200
    assert names(made["list_id"]) == ["raw-probe"]
    titled = {
        **INIT,
        "params": {**INIT["params"], "clientInfo": {"name": "claude-ai", "title": "Claude", "version": "1"}},
    }
    assert (await http.post(link(made), json=titled, headers=MCP_HEADERS)).status_code == 200
    assert names(made["list_id"]) == ["raw-probe", "Claude"]


async def test_a_program_keys_name_comes_before_the_handshakes(http, made):
    key = keys.create(made["list_id"], "vm-jobs", "all", "write")["key"]
    res = await http.post("/mcp", json=INIT, headers={**MCP_HEADERS, "Authorization": f"Bearer {key}"})
    assert res.status_code == 200 and names(made["list_id"]) == ["vm-jobs"]


async def test_a_staff_link_is_unaffected_by_rotation(http, made):
    list_id = made["list_id"]
    turn_on(list_id, "brain")
    staff = keys.create(list_id, "Staff", kind="link")
    res = await http.post(f"/link/{staff['key']}", json=INIT, headers=MCP_HEADERS)
    assert res.status_code == 200
    lists.rotate_agent(list_id)
    assert via(list_id) == {"Staff": "key"}


async def test_a_tool_call_records_once_and_listing_the_tools_does_not(connect, http, made):
    list_id = made["list_id"]
    # "auto" asks server/discover and then names the client on every request: no handshake.
    async with connect(f"http://testserver{link(made)}", mode="auto", name="Codex") as c:
        assert await c.list_tools() and c.instructions and c.initialize_result is None
        assert seen(list_id) == []
        await c.call_tool("todo_list", {})
        await c.call_tool("todo_create", {"title": "x"})
    assert names(list_id) == ["Codex"]
    assert via(list_id) == {"Codex": "link"}
    discover = {"jsonrpc": "2.0", "id": 2, "method": "tools/list"}
    assert (await http.post(link(made), json=discover, headers=MCP_HEADERS)).status_code == 200
    assert names(list_id) == ["Codex"]


async def test_an_older_client_named_only_in_its_handshake_leaves_one_unnamed_row(connect, made):
    async with connect(f"http://testserver{link(made)}", mode="legacy", name="Codex") as c:
        assert names(made["list_id"]) == ["Codex"]
        await c.call_tool("todo_list", {})
        await c.call_tool("todo_list", {})
    assert names(made["list_id"]) == ["Codex", ""]


async def test_a_rest_tool_call_records_under_its_keys_name(http, made):
    key = keys.create(made["list_id"], "vm-jobs", "all", "write")["key"]
    auth = {"Authorization": f"Bearer {key}"}
    assert (await http.get("/api/v1", headers=auth)).status_code == 200
    assert (await http.post("/api/v1/tools/todo_nope", json={}, headers=auth)).status_code == 404
    assert (await http.post("/api/v1/tools/todo_get", json={"id": 999}, headers=auth)).status_code == 400
    assert seen(made["list_id"]) == []
    # A web page holding the key is not an AI tool either.
    page = {**auth, "Origin": "https://page.example"}
    assert (await http.post("/api/v1/tools/todo_list", json={}, headers=page)).status_code == 200
    assert seen(made["list_id"]) == []
    assert (await http.post("/api/v1/tools/todo_list", json={}, headers=auth)).status_code == 200
    assert names(made["list_id"]) == ["vm-jobs"]
    assert via(made["list_id"]) == {"vm-jobs": "key"}


async def test_a_named_command_records_and_the_bare_guide_does_not(http, made):
    list_id = made["list_id"]
    assert (await http.get(link(made))).status_code == 200  # a browser opening the link
    assert (await http.get(link(made), headers={"Accept": "text/html"})).status_code == 200
    assert (await http.get(link(made) + "?cmd=")).status_code == 200  # no command named: the same guide
    assert seen(list_id) == []
    assert (await http.get(f"{link(made)}?cmd=HELP")).status_code == 200
    assert names(list_id) == [""]  # an HTTP library's User-Agent names no tool
    claude = {"User-Agent": "Claude-User/1.0"}
    assert (await http.get(f"{link(made)}?cmd=LIST", headers=claude)).status_code == 200
    assert (await http.post(f"{link(made)}?cmd=ADD", json={"title": "x"}, headers=claude)).status_code == 200
    assert names(list_id) == ["", "Claude"]
    assert via(list_id) == {"": "link", "Claude": "link"}


async def test_a_call_that_is_refused_or_fails_is_not_recorded(connect, http, made):
    list_id = made["list_id"]
    turn_on(list_id, "brain")
    only(list_id, "todo", "brain")
    brain.update_brain(list_id, brain.first_brain(list_id), ai_access="read")
    async with connect(f"http://testserver{link(made)}") as c:
        for tool, args, why in (
            ("board_list", {}, "is off for this account"),  # an app that is off
            ("todo_nope", {}, "Unknown tool"),
            ("todo_list", {"limit": "many"}, "validation error"),  # arguments FastMCP refuses
            ("todo_list", {"limit": 0}, "limit must be"),  # arguments the tool refuses
            ("todo_get", {"id": 999}, "not found"),
            ("brain_remember", {"memories": ["x"]}, "read-only"),  # the brain's own policy
        ):
            with pytest.raises(ToolError, match=why):
                await c.call_tool(tool, args)
    assert (await http.get(f"{link(made)}?cmd=NOPE")).status_code == 400
    assert (await http.get(f"{link(made)}?cmd=BOARDS")).status_code == 400  # an app that is off
    assert (await http.get(f"{link(made)}?cmd=ADD&title=x")).status_code == 405  # a write sent by GET
    assert (await http.get(f"{link(made)}?cmd=GET&id=999")).status_code == 404
    assert (await http.get("/link/not-a-link?cmd=LIST")).status_code == 404
    assert seen(list_id) == []


async def test_a_request_from_a_web_page_is_never_an_ai_tool(http, made, monkeypatch):
    list_id = made["list_id"]
    monkeypatch.setenv("PUBLIC_BASE_URL", "https://todo.example")
    # The app's own origin, which the commands allow, and a foreign one, which they refuse.
    own = await http.get(f"{link(made)}?cmd=LIST", headers={"Origin": "https://todo.example"})
    foreign = await http.get(f"{link(made)}?cmd=LIST", headers={"Origin": "https://evil.example"})
    assert (own.status_code, foreign.status_code) == (200, 403)
    # MCP lets a page through only from the same origin on this machine.
    local = {**MCP_HEADERS, "Origin": "http://localhost"}
    call = {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "todo_list", "arguments": {}}}
    for message in (INIT, call):
        assert (await http.post(f"http://localhost{link(made)}", json=message, headers=local)).status_code == 200
    assert seen(list_id) == []
    assert (await http.post(f"http://localhost{link(made)}", json=call, headers=MCP_HEADERS)).status_code == 200
    assert names(list_id) == [""]


# ── The one fill, when the table is made ──────────────────────────────────────


def test_the_step_that_makes_the_table_fills_it_from_what_tools_already_left(todo_db, monkeypatch):
    monkeypatch.setenv("BRAIN_BASE_URL", "https://brain.example")
    wrote, edited, quiet, ruled = (lists.create_list("UTC")["list_id"] for _ in range(4))
    # One tool across four apps, another in one, and one that never gave a name.
    service.create_todo(wrote, "x", source="agent", source_client="Claude")
    notes.create(wrote, body="n", source="agent", source_client="Claude")
    board = boards.create_board(wrote, "Plan", source="agent", client="Claude")
    boards.create_card(wrote, board["id"], "c", source="agent", source_client="Codex")
    brain.remember(brain.first_brain(wrote), ["Likes tea"], by="Claude")
    service.create_todo(wrote, "y", source="agent")
    service.create_todo(wrote, "mine", source="ui", source_client="made in the app, so not a tool")
    # An account whose only trace is an AI's edit to a note the person made.
    notes.append(edited, notes.create(edited, body="mine")["id"], "more", by="Grok")
    notes.create(quiet, body="mine")
    # Card Table automation writes as a tool of its own: a rule that fired is not an AI.
    rule_board = boards.create_board(ruled, "Kitchen", columns=["Doing", "Done"])["id"]
    automation.create_rule(
        ruled, rule_board, "rule", "Done", {"on": "card_moved", "column": "Done"}, [{"do": "comment", "text": "Ok."}]
    )
    boards.move_card(ruled, boards.create_card(ruled, rule_board, "c", column="Doing")["id"], "Done")
    # More names than an account may hold: the fill keeps the cap, earliest first.
    many = lists.create_list("UTC")["list_id"]
    monkeypatch.setattr(lists, "MAX_AI_TOOLS", 3)
    for n, name in enumerate(("First", "Second", "Third", "Fourth")):
        todo = service.create_todo(many, "x", source="agent", source_client=name)
        with db.transaction() as conn:
            conn.execute(
                "UPDATE todos SET created_at = ? WHERE id = ?", (f"2020-01-0{n + 1}T00:00:00.000Z", todo["id"])
            )
    with db.transaction() as conn:
        assert conn.execute("SELECT COUNT(*) FROM recordings WHERE source_client = ?", (automation.ACTOR,)).fetchone()[
            0
        ]
        assert conn.execute("SELECT COUNT(*) FROM ai_tools").fetchone()[0] == 0  # none of that was a call
        conn.execute("DROP TABLE ai_tools")

    db.init_db()
    assert {a: sorted(names(a)) for a in (wrote, edited, quiet, ruled)} == {
        wrote: ["", "Claude", "Codex"],
        edited: ["Grok"],
        quiet: [],
        ruled: [],
    }
    assert names(many) == ["First", "Second", "Third"]
    assert {last for a in (wrote, edited) for _, last in seen(a)} == {None}
    assert lists.ai_tools(edited) == [{"name": "Grok", "old_link": False, "last_used": None, "days_ago": None}]
    # A filled tool's next call gives it a day.
    record_link_call(edited, "Grok")
    assert lists.ai_tools(edited)[0]["days_ago"] == 0

    # Only that step fills: a later start leaves the table as it is.
    with db.transaction() as conn:
        conn.execute("DELETE FROM ai_tools WHERE list_id = ?", (wrote,))
    db.init_db()
    assert names(wrote) == [] and names(edited) == ["Grok"]


# ── Bookkeeping, not content ──────────────────────────────────────────────────


def test_the_record_is_not_content_and_goes_with_its_list(todo_db, capsys):
    assert "ai_tools" not in apps.content_tables() and "ai_tools" in admin._LIST_TABLES
    unused, deleted, kept = (lists.create_list("UTC")["list_id"] for _ in range(3))
    for list_id in (unused, deleted, kept):
        record_link_call(list_id, "Claude")
    with db.transaction() as conn:
        conn.execute("UPDATE lists SET created_at = '2020-01-01T00:00:00.000Z' WHERE id IN (?, ?)", (unused, kept))
    service.create_todo(kept, "x")
    # An AI that connected and wrote nothing does not make a list look used.
    assert cleanup.delete_unused_lists() == 1 and lists.get_list(unused) is None
    assert admin.main(["delete", str(deleted), f"--yes-delete-list-{deleted}", "--no-snapshot"]) == 0
    assert "1 ai tools" in capsys.readouterr().out
    assert [r[0] for r in db.get_db().execute("SELECT list_id FROM ai_tools")] == [kept]


def test_a_version_that_does_not_know_the_table_can_still_delete_a_list(todo_db, monkeypatch, capsys):
    # After a rollback the older code deletes a list without this table in its own list of them.
    monkeypatch.setattr(admin, "_LIST_TABLES", tuple(t for t in admin._LIST_TABLES if t != "ai_tools"))
    gone = lists.create_list("UTC")["list_id"]
    record_link_call(gone, "Claude")
    assert admin.main(["delete", str(gone), f"--yes-delete-list-{gone}", "--no-snapshot"]) == 0
    assert lists.get_list(gone) is None and seen(gone) == []


# ── The words that point at the new pages ─────────────────────────────────────


async def test_the_agent_links_own_words_point_at_settings_and_connect_your_ai(http, made):
    # Every app, Common Brain too, calls the page Settings.
    assert apps.settings_page() == "Settings"
    assert apps.off_message("notes") == (
        "Notes GTD is off for this account. The person can turn it on in any app on their account: under Apps, in Settings."
    )
    only(made["list_id"])  # every app off
    assert (await http.get(link(made))).json()["about"].endswith("can turn one on under Apps, in Settings.")
    assert mcp_server._instructions([]).endswith("can turn one on under Apps, in Settings.")
    assert "under [Connect your AI](/app/connect/ai)." in str(samples._PROJECTS)
