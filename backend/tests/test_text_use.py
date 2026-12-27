"""Account text totals, growth checks and isolation between accounts."""

from types import SimpleNamespace
from urllib.parse import urlsplit

import pytest
from fastmcp.exceptions import ToolError

from backend import (
    apps,
    automation,
    backup,
    boards,
    brain,
    common,
    db,
    keys,
    lists,
    notes,
    recordings,
    service,
    signin,
    sites,
)
from backend.tests.conftest import drop_text_triggers, turn_on
from scripts import restore_list


def total(list_id):
    row = db.get_db().execute("SELECT bytes, settled FROM text_use WHERE list_id = ?", (list_id,)).fetchone()
    assert row["bytes"] == row["settled"]
    return row["bytes"]


def recount(list_id):
    size = 0
    conn = db.get_db()
    for table in apps.content_tables():
        fields = [r["name"] for r in conn.execute(f"PRAGMA table_info({table})") if r["type"] in ("TEXT", "BLOB")]
        for row in conn.execute(f"SELECT * FROM {table} WHERE list_id = ?", (list_id,)):
            for field in fields:
                value = row[field]
                if value is not None:
                    size += len(value if isinstance(value, bytes) else value.encode())
    return size


def test_every_content_table(L):
    # One row per table, with every parent id equal to one. Supply the required
    # fields and let SQLite fill the defaults, including nullable fields.
    required = {
        "rules": {"kind": "rule"},
        "people": {"kind": "person"},
        "sites": {"kind": "page"},
        "site_blobs": {"status": "active"},
        "site_data": {"by": "visitor"},
        "brain_files": {"status": "pending"},
        "brain_versions": {"kind": "page"},
        "brain_contradictions": {"a_kind": "memory", "b_kind": "page"},
    }
    changed = {}
    for table in reversed(apps.content_tables()):
        with db.transaction() as conn:
            fields = required.get(table, {}).copy()
            for col in conn.execute(f"PRAGMA table_info({table})"):
                if col["notnull"] and col["dflt_value"] is None:
                    fields.setdefault(col["name"], 1 if col["type"] == "INTEGER" else "café")
                if col["type"] == "TEXT" and col["name"] not in ("kind", "status", "source", "format", "by"):
                    changed[table] = col["name"]
            assert "list_id" in fields and table in changed, table
            conn.execute(
                f"INSERT INTO {table} ({', '.join(fields)}) VALUES ({', '.join('?' * len(fields))})",
                tuple(fields.values()),
            )
        assert total(L) == recount(L), table
    for table, field in changed.items():
        with db.transaction() as conn:
            conn.execute(f'UPDATE {table} SET "{field}" = ?', ("a\0🌱b",))
        assert total(L) == recount(L), table
    for table in apps.content_tables():
        with db.transaction() as conn:
            conn.execute(f"DELETE FROM {table}")
        assert total(L) == recount(L), table
    assert total(L) == 0


def test_backfill_schema_changes_and_transfer(L):
    other = lists.create_list("UTC")["list_id"]
    service.create_todo(L, "Pack")
    brain.write_page(brain.first_brain(L), "day", "First")
    site = sites.publish(L, "One")
    sites.update(L, site["id"], content="Two")
    expected = recount(L)
    conn = db.get_db()
    drop_text_triggers(conn)
    conn.execute("DROP TABLE text_use")
    db.init_db()
    assert total(L) == expected
    conn = db.get_db()
    conn.execute("ALTER TABLE todos ADD COLUMN extra BLOB DEFAULT x'0001'")
    db._migrate(conn)
    assert total(L) == expected + 2
    with db.transaction() as conn:
        conn.execute("UPDATE todos SET list_id = ?, extra = x'FF0102'", (other,))
    assert total(L) == recount(L)
    assert total(other) == recount(other)
    statements = []
    conn.set_trace_callback(statements.append)
    db._migrate(conn)
    conn.set_trace_callback(None)
    assert not any("INSERT INTO text_use" in sql for sql in statements)
    assert total(other) == recount(other)


def test_limit_surfaces(new_list, confirm, monkeypatch):
    made = new_list()
    lid, client = made["list_id"], made["client"]
    confirm(lid)
    key = keys.create(lid, "Notebook", "all", "write")["key"]
    template = sites.publish(lid, f"<html>{sites.RECORD_SLOT}</html>", "html")
    builder = sites.publish(lid, "Builder", data="collect")
    sites.link_template(lid, builder["id"], template["id"])
    path = urlsplit(builder["address"]).path
    before = total(lid)
    monkeypatch.setattr(common, "text_cap_for", lambda verified, hosted, plan: before)
    for url, body, headers in [
        ("/api/app/todos", {"title": "Sample"}, {}),
        (made["agent_url"] + "?cmd=ADD", {"title": "Sample"}, {}),
        ("/api/v1/tools/todo_create", {"title": "Sample"}, {"Authorization": "Bearer " + key}),
        ("/api/c/" + made["capture_token"], {"text": "Sample"}, {}),
        (path + "/data", {"value": "Sample"}, {}),
        (path + "/finish", {"date": "2026-10-10"}, {}),
    ]:
        response = client.post(url, json=body, headers=headers)
        assert response.status_code == 400 and "total text limit. Nothing was changed." in response.text, response.text
        assert total(lid) == recount(lid) == before
    assert db.get_db().execute("SELECT rev FROM lists WHERE id = ?", (lid,)).fetchone()[0] == 0
    assert db.get_db().execute("SELECT data_records FROM sites WHERE id = ?", (builder["id"],)).fetchone()[0] == 0


@pytest.mark.anyio
async def test_agent_tool_refusal(connect, monkeypatch):
    made = lists.create_list("UTC")
    monkeypatch.setattr(common, "text_cap_for", lambda *args: 0)
    async with connect(f"http://testserver/link/{made['agent_token']}") as client:
        with pytest.raises(ToolError, match="total text limit"):
            await client.call_tool("todo_create", {"title": "Plan"})
    assert recount(made["list_id"]) == 0


@pytest.mark.anyio
async def test_a_memory_is_archived_by_its_brains_name_on_a_full_account(connect, monkeypatch):
    made = lists.create_list()
    turn_on(made["list_id"], "brain")
    async with connect(f"http://testserver/link/{made['agent_token']}") as client:
        await client.call_tool("brain_remember", {"memories": ["Likes tea"]})
        memory = db.get_db().execute("SELECT id FROM brain_memories").fetchone()[0]
        folder = db.get_db().execute("SELECT folder FROM brains").fetchone()[0]
        monkeypatch.setattr(common, "text_cap_for", lambda *args: 1)
        out = await client.call_tool("brain_memory_update", {"id": memory, "archived": True, "brain": folder})
        assert out.data["memory"]["status"] == "archived"


def test_net_growth_and_restore(L, monkeypatch):
    todo = service.create_todo(L, "Long name")
    before = total(L)
    monkeypatch.setattr(common, "text_cap_for", lambda *args: before + 1)
    service.update_todo(L, todo["id"], {"title": "Long name!"})
    assert total(L) == before + 1
    snapshot = backup.snapshot()
    assert snapshot is not None
    monkeypatch.setattr(common, "text_cap_for", lambda *args: 1)
    with db.transaction() as conn:
        conn.execute("UPDATE todos SET title = 'A'")
        conn.execute("UPDATE todos SET title = 'Short'")
    assert total(L) == before - 4
    with pytest.raises(common.ValidationError, match="total text limit"):
        service.update_todo(L, todo["id"], {"title": "Longer"})
    restore_list.restore(snapshot, L, db.db_path())
    assert total(L) == recount(L) == before + 1


@pytest.mark.parametrize("size,floor", [(10_000_000_000, 500_000_000), (100_000_000_000, 2_000_000_000)])
def test_floor(L, monkeypatch, size, floor):
    monkeypatch.setenv("OPEN_SIGNUP", "false")
    disk = SimpleNamespace(total=size, free=floor)
    monkeypatch.setattr(db.shutil, "disk_usage", lambda path: disk)
    todo = service.create_todo(L, "Short")
    note = notes.create(L, title="Memo")
    page = sites.publish(L, "Page")
    bid = brain.first_brain(L)
    item = brain.write_page(bid, "tasks", "List")
    disk.free -= 1
    with pytest.raises(common.ValidationError, match="nearly out of space. Nothing was changed."):
        service.update_todo(L, todo["id"], {"title": "Longer", "status": "dropped"})
    assert service.get_todo(L, todo["id"])["title"] == "Short"
    assert service.update_todo(L, todo["id"], {"status": "dropped"})["status"] == "dropped"
    assert notes.update(L, note["id"], {"status": "archived"})["status"] == "archived"
    assert brain.start(bid, "Helper", [])["pages"]["count"] == 1
    assert brain.write_page(bid, "tasks", status="archived")["status"] == "archived"
    brain.forget(bid, "page", item["id"])
    sites.delete_site(L, page["id"])
    assert signin.redeem(signin.issue_link(L)[0])["list_id"] == L
    assert total(L) == recount(L)


def test_minute_jobs(L, confirm, freeze, monkeypatch):
    sites.flush_views()  # views other tests left in memory
    freeze("2026-11-01T12:00:00")
    other = lists.create_list("UTC")["list_id"]
    confirm(other)
    pages = []
    for lid in (L, other):
        board = boards.create_board(lid, "Work")["id"]
        boards.create_card(lid, board, "Task", column="In progress", due_date="2026-11-02")
        for trigger in (
            {"on": "due_soon"},
            {"on": "scheduled", "column": "In progress", "every": "day", "time": "09:00"},
        ):
            automation.create_rule(lid, board, "rule", "", trigger, [{"do": "comment", "text": "Reminder"}])
        recordings.create(
            lid, board, "message", {"title": "News", "status": "drafted", "post_at": "2026-11-02T10:00:00Z"}
        )
        page = sites.publish(lid, "Hello", expires="1h")
        pages.append(page["id"])
        sites.count_view(page["id"])
    freeze("2026-11-02T18:00:00")
    monkeypatch.setattr(common, "text_cap_for", lambda verified, hosted, plan: None if verified else 0)
    assert automation.due_tick() == 1
    assert automation.scheduled_tick() == 1
    # The full account's runs are spent and say why; they are not tried again each minute.
    assert automation.due_tick() == automation.scheduled_tick() == 0
    errors = db.get_db().execute("SELECT last_run_at, last_error FROM rules WHERE list_id = ?", (L,)).fetchall()
    assert len(errors) == 2 and all(r["last_run_at"] and "total text limit" in r["last_error"] for r in errors)
    assert recordings.publish_scheduled() == 1
    assert sites.expire_due() == 2
    assert sites.flush_views() == 2  # a full account's views still count, on their own day
    assert {r[0] for r in db.get_db().execute("SELECT site_id FROM site_views")} == set(pages)
    for lid in (L, other):
        assert total(lid) == recount(lid)


def test_archive_only_and_retry(L, monkeypatch):
    board = boards.create_board(L, "Work")["id"]
    card = boards.create_card(L, board, "Plan")
    msg = recordings.create(L, board, "message", {"title": "News"})
    bid = brain.first_brain(L)
    brain.write_page(bid, "week", "Notes")
    monkeypatch.setattr(common, "text_cap_for", lambda *args: 1)

    def archive(by):
        assert boards.update_card(L, card["id"], {"status": "archived"})["status"] == "archived"
        assert recordings.update(L, msg["id"], {"status": "archived"})["status"] == "archived"
        assert brain.write_page(bid, "week", status="archived", by=by)["status"] == "archived"

    archive("Helper")
    after = total(L)
    archive("Assistant")
    assert total(L) == recount(L) == after
    assert recordings.update(L, msg["id"], {"status": "trashed"})["status"] == "trashed"
    assert recordings.update(L, msg["id"], {"status": "trashed"})["status"] == "trashed"
    with pytest.raises(common.ValidationError, match="total text limit"):  # or the two could take turns for ever
        recordings.update(L, msg["id"], {"status": "archived"})
    with pytest.raises(common.ValidationError, match="total text limit"):
        brain.write_page(bid, "new", "More", status="archived")


def test_an_archive_that_loses_to_the_trash_is_refused(L, monkeypatch):
    msg = recordings.create(L, boards.create_board(L, "Work")["id"], "message", {"title": "News"})
    monkeypatch.setattr(common, "text_cap_for", lambda *args: 1)
    begin = db.transaction

    def trash_first(**kwargs):  # another request, between the archive's look and its lock
        monkeypatch.setattr(db, "transaction", begin)
        recordings.update(L, msg["id"], {"status": "trashed"})
        return begin(**kwargs)

    monkeypatch.setattr(db, "transaction", trash_first)
    with pytest.raises(common.ConflictError):
        recordings.update(L, msg["id"], {"status": "archived"})
    assert recordings.get(L, msg["id"])["status"] == "trashed"


def test_a_card_edit_with_a_note_is_all_or_nothing(L, monkeypatch):
    card = boards.create_card(L, boards.create_board(L, "Work")["id"], "Plan")
    before = total(L)
    monkeypatch.setattr(common, "text_cap_for", lambda *args: before + 600)
    with pytest.raises(common.ValidationError, match="total text limit"):
        boards.update_card(L, card["id"], {"title": "Plans"}, append="x" * 600, source="agent")
    assert boards.get_card(L, card["id"])["title"] == "Plan" and total(L) == before
    saved = boards.update_card(L, card["id"], {"title": "Plans"}, append="Short", source="agent")
    assert saved["title"] == "Plans" and saved["notes"].endswith("agent: Short")


def test_unchanged_text_leaves_counter_alone(L, monkeypatch):
    site = sites.publish(L, "Welcome")
    before = total(L)
    with db.transaction() as conn:
        changes = conn.total_changes
        conn.execute("UPDATE sites SET views = views + 1 WHERE id = ?", (site["id"],))
        conn.execute("UPDATE sites SET body = body WHERE id = ?", (site["id"],))
        assert conn.total_changes == changes + 2
    monkeypatch.setattr(db.shutil, "disk_usage", lambda path: pytest.fail("Only growth checks the disk"))
    sites.update(L, site["id"], note="")
    sites.delete_site(L, site["id"])
    assert before > total(L) == 0
