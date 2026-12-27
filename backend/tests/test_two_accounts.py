"""One account's ids are worth nothing to another, on every way in.

Two accounts each hold one of everything. Every case below is a request of A's: a browser route,
an AI tool (over the agent link, and over the REST API with a program key) or an Agent Command.
Each is sent, and each id in it is then tried two more ways, with its other ids all A's own:

1. As it stands: it works, so the case really reaches that code, its answer holds none of B's text
   and every row of B's is as it was.
2. An id nobody has.
3. B's id: the answer must be the one step 2 got, word for word, hold none of B's text, and leave
   every row of B's as it was. "The same as an id nobody has" is the whole rule: it needs no list
   of what each refusal says, and an answer that only hints that B's row exists fails too.

A new route, tool or command fails test_every_entry_is_here until it has a case, and so does a new
parameter that is not known to be plain. The database is put back from a copy after each request.
"""

import ast
import copy
import dis
import functools
import inspect
import io
import json
import re
import sqlite3
import textwrap
import zipfile

import pytest
from starlette.requests import Request

from backend import agent_cmd, brain, brain_routes, db, keys, lists, mcp_server, ratelimit, recordings, sites
from backend.tests.conftest import confirm_list, turn_on
from backend.tests.test_files import staged, upload
from backend.tests.test_keys import bearer
from backend.tests.test_mcp import MCP_HEADERS, browser
from backend.tests.test_meetings import TEMPLATE

pytestmark = pytest.mark.anyio

SECRET = "zebrafish"  # in every text of B's, and nowhere in A's
NOBODY = 987654321  # an id no row has
RECORD = {"date": "2026-11-30", "title": "Weekly"}
TRIGGER = {"on": "card_moved", "column": "<column>"}
SPAN = {"start": "2026-11-01", "end": "2026-11-30"}
NEW_FILE = {"path": "new.pdf", "size": 1, "sha256": "0" * 64, "content_type": "application/pdf"}
SETUP = {"name": "N", "description": "D", "rules": ["R"]}


def zipped(**pages: str) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        for name, text in pages.items():
            z.writestr(f"{name}.md", text)
    return out.getvalue()


# ── The cases ─────────────────────────────────────────────────────────────────
#
# "<kind>" stands for the id of the account's row of that kind (Account.ids). "raw" is a body that
# is not JSON, sent with the other arguments in the address.

ROUTES: list[tuple[str, dict]] = [
    # Todo
    ("GET /todos", {"project": "<project>"}),
    ("GET /todos", {"area": "<area>"}),
    ("POST /todos", {"title": "T", "project_id": "<project>"}),
    ("POST /todos", {"title": "T", "area_id": "<area>"}),
    ("GET /todos/{todo_id}", {"todo_id": "<todo>"}),
    ("PUT /todos/{todo_id}", {"todo_id": "<todo>", "title": "T", "project_id": "<project>"}),
    ("PUT /todos/{todo_id}", {"todo_id": "<todo>", "area_id": "<area>"}),
    ("POST /todos/bulk", {"ids": ["<todo>"], "fields": {"project_id": "<project>"}}),
    ("POST /todos/bulk", {"ids": ["<todo>", "<todo2>"], "fields": {"area_id": "<area>"}}),
    ("GET /projects", {"area": "<area>"}),
    ("POST /projects", {"name": "P", "area_id": "<area>"}),
    ("PUT /projects/{project_id}", {"project_id": "<project>", "name": "P", "area_id": "<area>"}),
    ("POST /project-links", {"project_id": "<project>"}),
    ("PUT /areas/{area_id}", {"area_id": "<area>", "name": "R"}),
    # Keys and brains
    ("POST /keys", {"name": "k", "brains": ["<brain>", "<brain2>"]}),
    ("POST /keys/{key_id}/revoke", {"key_id": "<key>"}),
    ("PUT /brains/{brain_id}", {"brain_id": "<brain>", "description": "D"}),
    ("POST /brains/{brain_id}/archive", {"brain_id": "<brain2>"}),
    ("POST /brains/{brain_id}/restore", {"brain_id": "<old_brain>"}),
    ("PUT /link-brains", {"brains": ["<brain>", "<brain2>"]}),
    ("POST /brain/move", {"kind": "memory", "id": "<memory>", "to_brain": "<brain2>"}),
    ("POST /brain/move", {"kind": "page", "id": "<page>", "to_brain": "<brain2>"}),
    # Boards and cards
    ("GET /boards/{board_id}", {"board_id": "<board>"}),
    ("PUT /boards/{board_id}", {"board_id": "<board>", "name": "B"}),
    ("GET /boards/{board_id}/link", {"board_id": "<board>"}),
    ("POST /boards/{board_id}/link", {"board_id": "<board>", "action": "rotate"}),
    ("GET /boards/{board_id}/archived", {"board_id": "<board>"}),
    ("POST /boards/{board_id}/columns", {"board_id": "<board>", "name": "C"}),
    ("PUT /columns/{column_id}", {"column_id": "<column>", "name": "C"}),
    ("POST /columns/{column_id}/move-cards", {"column_id": "<column>", "to_column_id": "<column2>"}),
    ("POST /columns/{column_id}/archive-cards", {"column_id": "<column>"}),
    ("POST /columns/{column_id}/sort", {"column_id": "<column>", "by": "title"}),
    ("GET /boards/{board_id}/labels", {"board_id": "<board>"}),
    ("POST /boards/{board_id}/labels", {"board_id": "<board>", "name": "L", "color": "red"}),
    ("POST /boards/{board_id}/filters", {"board_id": "<board>", "name": "F", "filter": {}}),
    ("POST /boards/{board_id}/filters/remove", {"board_id": "<board>", "name": "F"}),
    ("PUT /labels/{label_id}", {"label_id": "<label>", "name": "L"}),
    (
        "POST /boards/{board_id}/cards",
        {
            "board_id": "<board>",
            "title": "C",
            "column_id": "<column>",
            "assignee_ids": ["<person>"],
            "labels": ["<label>"],
        },
    ),
    ("GET /cards/{card_id}", {"card_id": "<card>"}),
    (
        "PUT /cards/{card_id}",
        {"card_id": "<card>", "title": "C", "assignee_ids": ["<person>"], "labels": ["<label>"]},
    ),
    ("POST /cards/{card_id}/move", {"card_id": "<card>", "column_id": "<column2>"}),
    ("POST /cards/{card_id}/move", {"card_id": "<card>", "project_id": "<board2>"}),
    ("POST /cards/{card_id}/mirror", {"card_id": "<card>", "project_id": "<board2>", "column_id": "<board2_column>"}),
    ("POST /cards/{card_id}/copy", {"card_id": "<card>", "project_id": "<board2>", "column_id": "<board2_column>"}),
    ("GET /boards/{board_id}/rules", {"board_id": "<board>"}),
    (
        "POST /boards/{board_id}/rules",
        {
            "board_id": "<board>",
            "kind": "rule",
            "trigger": TRIGGER,
            "actions": [
                {"do": "move", "column": "<column2>"},
                {"do": "assign", "people": ["<person>"]},
                {"do": "add_label", "label": "<label>"},
            ],
        },
    ),
    ("PUT /rules/{rule_id}", {"rule_id": "<rule>", "name": "R"}),
    ("PUT /rules/{rule_id}", {"rule_id": "<rule>", "actions": [{"do": "move", "column": "<column2>"}]}),
    ("PUT /rules/{rule_id}", {"rule_id": "<move_rule>", "trigger": TRIGGER}),
    ("POST /rules/{rule_id}/press", {"rule_id": "<rule>", "card_id": "<card>"}),
    ("GET /boards/{board_id}/export", {"board_id": "<board>"}),
    # Projects
    ("PUT /people/{person_id}", {"person_id": "<person>", "name": "N"}),
    ("GET /projects/{board_id}", {"board_id": "<board>"}),
    ("PUT /projects/{board_id}/dock", {"board_id": "<board>", "dock": [{"tool": "todoset"}]}),
    ("GET /projects/{board_id}/items", {"board_id": "<board>", "type": "todo", "parent_id": "<list>"}),
    (
        "POST /projects/{board_id}/items",
        {
            "board_id": "<board>",
            "type": "todo",
            "title": "I",
            "parent_id": "<list>",
            "assignee_ids": ["<person>"],
        },
    ),
    ("POST /projects/{board_id}/items", {"board_id": "<board>", "type": "step", "title": "I", "card_id": "<card>"}),
    ("POST /projects/{board_id}/items", {"board_id": "<board>", "type": "wormhole", "column_id": "<board2_column>"}),
    ("GET /projects/{board_id}/todos", {"board_id": "<board>"}),
    ("GET /items/{item_id}", {"item_id": "<item>"}),
    ("PUT /items/{item_id}", {"item_id": "<item>", "title": "I", "assignee_ids": ["<person>"]}),
    ("PUT /items/{item_id}", {"item_id": "<message>", "title": "M"}),
    ("POST /items/{item_id}/complete", {"item_id": "<item>"}),
    ("POST /items/{item_id}/move", {"item_id": "<item>", "parent_id": "<list2>"}),
    ("POST /items/{item_id}/move", {"item_id": "<item>", "before_id": "<item2>"}),
    ("POST /items/{item_id}/move", {"item_id": "<message>", "project_id": "<board2>"}),
    ("POST /items/{item_id}/comments", {"item_id": "<item>", "body": "Hi"}),
    ("POST /items/{item_id}/boosts", {"item_id": "<item>", "content": "!"}),
    ("GET /cards/{card_id}/thread", {"card_id": "<card>"}),
    ("POST /cards/{card_id}/comments", {"card_id": "<card>", "body": "Hi"}),
    ("POST /cards/{card_id}/boosts", {"card_id": "<card>", "content": "!"}),
    ("POST /boosts/{boost_id}/remove", {"boost_id": "<boost>"}),
    ("POST /bookmarks", {"item_id": "<item>"}),
    ("POST /bookmarks", {"card_id": "<card>"}),
    ("POST /bookmarks", {"project_id": "<board>"}),
    ("GET /activity", {"project_id": "<board>"}),
    ("GET /activity", {"person_id": "<me>"}),
    ("GET /activity", {"item_id": "<item>"}),
    ("GET /assignments", {"person_id": "<person>"}),
    ("POST /inbox/read", {"item_id": "<message>"}),
    ("POST /inbox/read", {"card_id": "<card>"}),
    ("POST /inbox/read", {"project_id": "<board>"}),
    ("GET /inbox/mute", {"item_id": "<message>"}),
    ("GET /inbox/mute", {"card_id": "<mirrored>"}),
    ("GET /inbox/mute", {"project_id": "<template_board>"}),
    ("POST /inbox/mute", {"item_id": "<message>"}),
    ("POST /inbox/mute", {"card_id": "<card>"}),
    ("POST /inbox/mute", {"project_id": "<board>"}),
    ("POST /inbox/bubble-up", {"item_id": "<message>", "when": "tomorrow"}),
    ("POST /inbox/bubble-up", {"card_id": "<card>", "when": "tomorrow"}),
    ("POST /inbox/bubble-up", {"project_id": "<board>", "when": "tomorrow"}),
    ("PUT /up-next", {"items": [["r", "<item>"], ["c", "<card>"]]}),
    ("GET /projects/{board_id}/docs", {"board_id": "<board>", "folder_id": "<folder>"}),
    ("GET /projects/{board_id}/calendar", {"board_id": "<board>", "start": "2026-11-01", "end": "2026-11-30"}),
    ("GET /items/{item_id}/answers", {"item_id": "<question>", "person_id": "<me>"}),
    ("GET /projects/{board_id}/hill", {"board_id": "<board>"}),
    ("POST /projects/{board_id}/hill", {"board_id": "<board>", "positions": {"<list>": 50}}),
    ("GET /projects/{board_id}/needle", {"board_id": "<board>"}),
    ("GET /projects/{board_id}/put-away", {"board_id": "<board>"}),
    ("GET /reports/person/{person_id}", {"person_id": "<person>"}),
    ("GET /search", {"q": "words", "project_id": "<board>"}),
    ("GET /search", {"q": "words", "person_id": "<me>"}),
    ("POST /items/{item_id}/copy", {"item_id": "<item>", "parent_id": "<list2>"}),
    ("POST /items/{item_id}/copy", {"item_id": "<message>", "project_id": "<board2>"}),
    ("POST /templates/{board_id}/use", {"board_id": "<template_board>", "name": "New"}),
    ("GET /projects/{board_id}/chat", {"board_id": "<board>"}),
    ("POST /items/{item_id}/shift", {"item_id": "<list>", "days": 1}),
    ("POST /projects/{board_id}/todos/import", {"board_id": "<board>", "text": "- one", "parent_id": "<list>"}),
    # Sites
    ("GET /sites/{site_id}/short-name", {"site_id": "<site>", "name": "some-name"}),
    ("GET /sites/{site_id}", {"site_id": "<site>"}),
    ("PUT /sites/{site_id}", {"site_id": "<site>", "title": "S"}),
    ("DELETE /sites/{site_id}", {"site_id": "<site>"}),
    ("POST /sites/{site_id}/copy", {"site_id": "<site>"}),
    ("GET /sites/{site_id}/views", {"site_id": "<site>"}),
    ("GET /sites/{site_id}/data", {"site_id": "<site>"}),
    ("DELETE /sites/{site_id}/data", {"site_id": "<site>"}),
    ("GET /sites/{site_id}/versions", {"site_id": "<site>"}),
    ("GET /sites/{site_id}/versions/{version}", {"site_id": "<site>", "version": 1}),
    ("POST /sites/{site_id}/versions/{version}/restore", {"site_id": "<site>", "version": 1}),
    ("PUT /sites/{site_id}/data/{record_id}", {"site_id": "<site>", "record_id": "<record>", "data": {"n": 2}}),
    ("DELETE /sites/{site_id}/data/{record_id}", {"site_id": "<site>", "record_id": "<record>"}),
    ("POST /sites/{site_id}/zip-link", {"site_id": "<folder_site>"}),
    # Notes
    ("GET /notes/{note_id}", {"note_id": "<note>"}),
    ("PUT /notes/{note_id}", {"note_id": "<note>", "body": "N", "version": 1}),
    # Brain
    ("POST /brain/resolve", {"targets": ["<page_file>"]}),
    ("GET /brain/memories/{memory_id}", {"memory_id": "<memory>"}),
    ("PUT /brain/memories/{memory_id}", {"memory_id": "<memory>", "text": "M"}),
    ("POST /brain/memories/{memory_id}/forget", {"memory_id": "<memory>"}),
    ("GET /brain/pages/{page_id}", {"page_id": "<page>"}),
    ("PUT /brain/pages/{page_id}", {"page_id": "<page>", "title": "P", "version": 2}),
    ("POST /brain/pages/{page_id}/forget", {"page_id": "<page>"}),
    ("POST /brain/pages/{page_id}/share", {"page_id": "<page>"}),
    ("GET /brain/history/{kind}/{item_id}", {"kind": "memory", "item_id": "<memory>"}),
    ("GET /brain/history/{kind}/{item_id}", {"kind": "page", "item_id": "<page>"}),
    ("POST /brain/restore", {"kind": "memory", "id": "<memory>", "version": 1}),
    ("POST /brain/restore", {"kind": "page", "id": "<page>", "version": 1}),
    ("POST /brain/files/{file_id}/done", {"file_id": "<staged>"}),
    ("GET /brain/files/{file_id}", {"file_id": "<file>"}),
    ("PUT /brain/files/{file_id}", {"file_id": "<file>", "status": "archived"}),
    ("POST /brain/files/{file_id}/forget", {"file_id": "<file>"}),
    # No id: what it lists or changes is the account's alone
    ("GET /session", {}),
    ("GET /today", {}),
    ("GET /todos", {}),
    ("POST /contexts/rename", {"old": "@words", "new": "@b"}),
    ("GET /projects", {}),
    ("GET /project-links", {}),
    ("GET /areas", {}),
    ("POST /areas", {"name": "R"}),
    ("GET /filters", {}),
    ("GET /review", {}),
    ("POST /review/done", {}),
    ("GET /agent-link", {}),
    ("POST /agent-link/rotate", {}),
    ("PUT /security", {"on": True}),
    ("GET /security/reads", {}),
    ("POST /star-nudge/done", {}),
    ("GET /ai-tools", {}),
    ("GET /capture-link", {}),
    ("POST /capture-link/rotate", {}),
    ("GET /name", {}),
    ("PUT /name", {"name": "N"}),
    ("PUT /tz", {"tz": "UTC"}),
    ("PUT /email", {"email": "new@example.com"}),
    ("POST /restore", {}),
    ("POST /signin-link", {}),
    ("PUT /apps/{key}", {"key": "notes", "on": False}),
    ("POST /signout", {}),
    ("POST /signout-all", {}),
    ("GET /keys", {}),
    ("GET /brains", {}),
    ("POST /brains", {"name": "N"}),
    ("GET /boards", {}),
    ("POST /boards", {"name": "B"}),
    (
        "POST /boards/import/trello",
        {"name": "B", "lists": [{"id": "l", "name": "L"}], "cards": [{"id": "c", "idList": "l", "name": "C"}]},
    ),
    ("GET /card-templates", {}),
    ("GET /home", {}),
    ("GET /projects/sample", {}),
    ("POST /projects/sample", {"action": "seed"}),
    ("GET /people", {}),
    ("POST /people", {"name": "N"}),
    ("GET /bookmarks", {}),
    ("GET /activity", {}),
    ("GET /assignments", {}),
    ("GET /inbox", {}),
    ("GET /inbox/count", {}),
    ("POST /inbox/read-all", {}),
    ("GET /up-next", {}),
    ("GET /drafts", {}),
    ("GET /my-boosts", {}),
    ("GET /calendar", SPAN),
    ("GET /checkins/due", {}),
    ("GET /lineup", SPAN),
    ("GET /everything", {}),
    ("GET /reports/overdue", {}),
    ("GET /reports/upcoming", {}),
    ("GET /reports/unassigned", {}),
    ("GET /reports/progress", SPAN),
    ("GET /reports/mission-control", {}),
    ("GET /reports/hilltop", {}),
    ("GET /search", {"q": "words"}),
    ("GET /templates", {}),
    ("GET /sites", {}),
    ("POST /sites", {"content": "S", "format": "markdown"}),
    ("POST /sites/links", {"url": "https://example.com"}),
    ("PUT /sites/own-host", {"on": True}),
    ("GET /notes", {}),
    ("POST /notes", {"body": "N"}),
    ("GET /notes/tags", {}),
    ("GET /brain", {}),
    ("GET /brain/archive", {}),
    ("GET /brain/changes", {}),
    ("GET /brain/search", {"q": "words"}),
    ("POST /brain/memories", {"text": "M"}),
    ("POST /brain/pages", {"path": "new", "body": "P"}),
    ("GET /brain/export", {}),
    ("GET /brain/curator-skill", {}),
    ("GET /brain/files", {}),
    ("POST /brain/files", NEW_FILE),
    ("POST /brain/import", {"raw": zipped(new="P")}),
]

# Whole addresses: the REST API's own routes (its tools are TOOLS) and the public ones.
REST: list[tuple[str, dict]] = [
    ("GET /api/v1", {}),
    ("POST /api/v1/files", {"brain": "<brain_name>", **NEW_FILE}),
    ("POST /api/v1/files/{file_id}/done", {"file_id": "<staged>", "brain": "<brain_name>"}),
    ("GET /api/v1/files/{file_id}", {"file_id": "<file>", "brain": "<brain_name>"}),
    ("GET /api/v1/files", {"path": "<file_plain>", "brain": "<brain_name>"}),
    ("POST /api/v1/import", {"raw": zipped(new="P"), "brain": "<brain_name>"}),
    ("GET /api/v1/export", {"brain": "<brain_name>"}),
    ("GET /api/config", {}),
    ("POST /api/connect", {}),
    ("POST /api/c/{token}", {"token": "<capture_token>", "text": "T"}),
    ("POST /api/c/{token}", {"token": "<capture_token>", "text": "T", "board": "<board>"}),
    ("GET /api/b/{token}", {"token": "<board_token>"}),
    ("POST /api/b/{token}/cards", {"token": "<board_token>", "title": "T"}),
    ("POST /api/b/{token}/cards/{card_id}/done", {"token": "<board_token>", "card_id": "<card>"}),
]

TOOLS: list[tuple[str, dict]] = [
    ("todo_create", {"title": "T", "area_id": "<area>"}),
    ("todo_create", {"title": "T", "project": "<project>"}),
    ("todo_list", {"project": "<project>"}),
    ("todo_list", {"area": "<area>"}),
    ("todo_get", {"id": "<todo>"}),
    ("todo_update", {"id": "<todo>", "title": "T", "area_id": "<area>"}),
    ("todo_update", {"id": "<todo>", "project": "<project>"}),
    ("todo_bulk_update", {"ids": ["<todo>"], "fields": {"project_id": "<project>"}}),
    ("todo_bulk_update", {"ids": ["<todo>"], "fields": {"area_id": "<area>"}}),
    ("todo_bulk_create", {"todos": [{"title": "T", "project_id": "<project>"}]}),
    ("todo_bulk_create", {"todos": [{"title": "T", "area_id": "<area>"}]}),
    ("todo_list_projects", {"area": "<area>"}),
    ("todo_create_project", {"name": "P", "area_id": "<area>"}),
    ("todo_update_project", {"id": "<project>", "area_id": "<area>"}),
    ("todo_update_area", {"id": "<area>", "name": "R"}),
    ("todo_brain_tickle_record", {"id": "<todo>"}),
    ("board_get", {"project": "<board>"}),
    ("board_get", {"project": "<board_name>"}),
    ("board_link", {"project": "<board>", "action": "rotate"}),
    ("board_create", {"name": "New", "template": "<template_board>"}),
    ("card_get", {"id": "<card>"}),
    (
        "card_create",
        {"project": "<board>", "title": "C", "column": "<column>", "assignees": ["<person>"], "labels": ["<label>"]},
    ),
    ("card_update", {"id": "<card>", "title": "C", "assignees": ["<person>"], "labels": ["<label>"]}),
    ("card_move", {"id": "<card>", "column": "<column2>"}),
    ("card_move", {"id": "<card>", "project": "<board2>", "column": "<board2_column>"}),
    ("card_move", {"id": "<card>", "project": "<board2>", "column": "triage", "copy": True}),
    ("card_move", {"id": "<card>", "project": "<board2>", "column": "triage", "mirror": True}),
    ("card_archive", {"id": "<card>"}),
    ("card_archive", {"id": "<mirrored>", "mirror_on": "<board2>"}),
    ("brain_remember", {"memories": ["M"], "brain": "<brain_name>"}),
    ("brain_memory_update", {"id": "<memory>", "text": "M"}),
    ("brain_memory_update", {"id": "<memory>", "text": "M", "brain": "<brain_name>"}),
    ("brain_page_list", {"folder": "<page_folder>"}),
    ("brain_page_get", {"path": "<page_path>"}),
    ("brain_page_write", {"path": "<page_path>", "body": "P", "expected_id": "<page>", "expected_version": 2}),
    ("brain_page_write", {"path": "<page_path>", "move_to": "<brain2_path>", "expected_version": 2}),
    ("brain_page_append", {"path": "<page_path>", "text": "P"}),
    ("brain_page_edit", {"path": "<page_path>", "old_str": "words", "new_str": "P"}),
    ("brain_file_link", {"path": "<file_path>"}),
    ("brain_history", {"kind": "memory", "id": "<memory>"}),
    ("brain_history", {"kind": "page", "id": "<page>"}),
    ("brain_restore", {"kind": "memory", "id": "<memory>", "version": 1}),
    ("brain_restore", {"kind": "page", "id": "<page>", "version": 1}),
    ("brain_changes", {"brain": "<brain_name>"}),
    ("brain_onboard", {"brain": "<brain_name>"}),
    ("brain_onboard_done", {"brain": "<brain_name>"}),
    ("brain_tickle_record", {"question": "who is it", "brain": "<brain_name>"}),
    ("brain_curate", {"brain": "<brain_name>"}),
    ("brain_curate", {"folder": "<page_folder>"}),
    ("brain_forget_link", {"kind": "memory", "id": "<memory>"}),
    ("brain_forget_link", {"kind": "page", "id": "<page>"}),
    ("brain_eval", {"folder": "<page_folder>"}),
    ("brain_eval", {"brain": "<brain_name>"}),
    ("brain_export_link", {"brain": "<brain_name>"}),
    ("brain_contradiction_flag", {"a": "<memory_ref>", "b": "<memory2_ref>", "note": "They differ"}),
    ("brain_contradiction_settle", {"id": "<contradiction>", "keep": "a"}),
    ("site_sync", {"id": "<folder_site>", "manifest": [{"path": "index.html", "size": 1, "sha256": "0" * 64}]}),
    ("site_publish", {"id": "<site>", "content": "S"}),
    ("site_copy", {"id": "<site>"}),
    ("site_edit", {"id": "<site>", "title": "S"}),
    ("site_unpublish", {"id": "<site>"}),
    ("site_republish", {"id": "<site>"}),
    ("site_get", {"id": "<site>"}),
    ("site_history", {"id": "<site>", "version": 1}),
    ("site_restore", {"id": "<site>", "version": 1}),
    ("site_data", {"id": "<site>"}),
    ("site_data_add", {"id": "<site>", "data": {"n": 2}}),
    ("site_data_update", {"id": "<site>", "record": "<record>", "data": {"n": 2}}),
    ("site_template", {"builder": "<builder>", "template": "<template>"}),
    ("site_owner_key", {"page": "<site>", "action": "rotate"}),
    ("site_fill", {"template": "<template>", "record": RECORD}),
    ("note_get", {"id": "<note>"}),
    ("note_append", {"id": "<note>", "text": "N"}),
    ("note_edit", {"id": "<note>", "old_str": "words", "new_str": "N"}),
    ("note_update", {"id": "<note>", "title": "N", "expected_version": 1}),
    ("project_open", {"project": "<board>"}),
    ("project_open", {"project": "<board_name>"}),
    ("item_list", {"project": "<board>", "type": "todo", "parent_id": "<list>"}),
    ("item_get", {"id": "<item>"}),
    (
        "item_create",
        {"project": "<board>", "type": "todo", "title": "I", "parent_id": "<list>", "assignees": ["<person>"]},
    ),
    ("item_create", {"project": "<board>", "type": "step", "title": "I", "card_id": "<card>"}),
    ("item_create", {"project": "<board>", "type": "wormhole", "fields": {"column_id": "<board2_column>"}}),
    (
        "item_create",
        {
            "project": "<board>",
            "type": "todo",
            "title": "I",
            "parent_id": "<list>",
            "fields": {"assignee_ids": ["<person>"]},
        },
    ),
    ("item_update", {"id": "<item>", "title": "I", "assignees": ["<person>"]}),
    ("item_update", {"id": "<item>", "fields": {"assignee_ids": ["<person>"]}}),
    ("item_move", {"id": "<item>", "parent_id": "<list2>"}),
    ("item_move", {"id": "<message>", "project": "<board2>"}),
    ("item_move", {"id": "<item>", "parent_id": "<list2>", "copy": True}),
    ("item_archive", {"id": "<item>"}),
    ("todo_complete", {"id": "<item>"}),
    ("comment_add", {"id": "<item>", "text": "Hi"}),
    ("comment_add", {"card_id": "<card>", "text": "Hi"}),
    ("activity_list", {"project": "<board>"}),
    ("calendar_list", {"start": "2026-11-01", "end": "2026-11-30", "project": "<board>"}),
    ("project_search", {"q": "words", "project": "<board>"}),
    ("chat_read", {"project": "<board>"}),
    ("chat_post", {"project": "<board>", "text": "Hi"}),
    ("todos_import", {"project": "<board>", "markdown": "- one", "parent_id": "<list>"}),
    ("brain_setup", {**SETUP, "brain": "<new_brain_name>"}),
    # No id
    ("todo_list", {}),
    ("todo_list_projects", {}),
    ("todo_list_areas", {}),
    ("todo_create_area", {"name": "R"}),
    ("todo_weekly_review", {}),
    ("todo_brain_tickle", {}),
    ("todo_trigger_list", {}),
    ("todo_changes", {}),
    ("todo_changes_count", {}),
    ("todo_import_guide", {}),
    ("board_list", {}),
    ("activity_list", {}),
    ("calendar_list", SPAN),
    ("project_search", {"q": "words"}),
    ("report_get", {"report": "everything"}),
    ("brain_start", {}),
    ("brain_search", {"query": "words"}),
    ("brain_page_list", {}),
    ("brain_changes", {}),
    ("site_deck_guide", {}),
    ("site_list", {}),
    ("link_create", {"url": "https://example.com"}),
    ("meeting_guide", {}),
    ("meeting_setup", {"action": "get"}),
    ("meeting_enable_own_address", {}),
    ("note_search", {"query": "words"}),
    ("note_create", {"body": "N"}),
]

COMMANDS: list[tuple[str, dict, dict | None]] = [  # name, query, body
    ("LIST", {"project": "<project>"}, None),
    ("LIST", {"area": "<area>"}, None),
    ("GET", {"id": "<todo>"}, None),
    ("ADD", {}, {"title": "T", "project_id": "<project>"}),
    ("ADD", {}, {"title": "T", "area_id": "<area>"}),
    ("UPDATE", {"id": "<todo>"}, {"project_id": "<project>"}),
    ("UPDATE", {"id": "<todo>"}, {"area_id": "<area>"}),
    ("BULK_UPDATE", {}, {"ids": ["<todo>"], "fields": {"project_id": "<project>"}}),
    ("BULK_UPDATE", {}, {"ids": ["<todo>"], "fields": {"area_id": "<area>"}}),
    ("COMPLETE", {"id": "<todo>"}, None),
    ("ARCHIVE", {"id": "<todo>"}, None),
    ("IMPORT", {}, {"todos": [{"title": "T", "project_id": "<project>"}]}),
    ("IMPORT", {}, {"todos": [{"title": "T", "area_id": "<area>"}]}),
    ("BOARD", {"project": "<board>"}, None),
    ("BOARD_LINK", {"project": "<board>"}, {"action": "rotate"}),
    ("CARD", {"id": "<card>"}, None),
    ("CREATE_BOARD", {}, {"name": "New", "template": "<template_board>"}),
    (
        "ADD_CARD",
        {"project": "<board>"},
        {"title": "C", "column": "<column>", "assignees": ["<person>"], "labels": ["<label>"]},
    ),
    ("UPDATE_CARD", {"id": "<card>"}, {"title": "C", "assignees": ["<person>"], "labels": ["<label>"]}),
    ("MOVE_CARD", {"id": "<card>"}, {"project": "<board2>", "column": "<board2_column>"}),
    ("MOVE_CARD", {"id": "<card>"}, {"project": "<board2>", "column": "<board2_column>", "copy": True}),
    ("MOVE_CARD", {"id": "<card>"}, {"project": "<board2>", "column": "<board2_column>", "mirror": True}),
    ("ARCHIVE_CARD", {"id": "<card>"}, None),
    ("ARCHIVE_CARD", {"id": "<mirrored>"}, {"mirror_on": "<board2>"}),
    ("RESTORE_CARD", {"id": "<card>"}, None),
    ("RESTORE_CARD", {"id": "<mirrored>"}, {"mirror_on": "<board2>"}),
    ("PROJECT", {"project": "<board>"}, None),
    ("ITEMS", {"project": "<board>", "type": "todo", "parent_id": "<list>"}, None),
    ("ITEM", {"id": "<item>"}, None),
    (
        "ADD_ITEM",
        {"project": "<board>"},
        {"type": "todo", "title": "I", "parent_id": "<list>", "assignees": ["<person>"]},
    ),
    ("ADD_ITEM", {"project": "<board>"}, {"type": "step", "title": "I", "card_id": "<card>"}),
    ("UPDATE_ITEM", {"id": "<item>"}, {"title": "I", "assignees": ["<person>"]}),
    ("COMPLETE_TODO", {"id": "<item>"}, None),
    ("REOPEN_TODO", {"id": "<item>"}, None),
    ("COMMENT", {"id": "<item>"}, {"text": "Hi"}),
    ("COMMENT", {"card_id": "<card>"}, {"text": "Hi"}),
    ("MOVE_ITEM", {"id": "<message>"}, {"project": "<board2>"}),
    ("MOVE_ITEM", {"id": "<item>"}, {"parent_id": "<list2>"}),
    ("COPY_ITEM", {"id": "<message>"}, {"project": "<board2>"}),
    ("COPY_ITEM", {"id": "<item>"}, {"parent_id": "<list2>"}),
    ("ARCHIVE_ITEM", {"id": "<item>"}, None),
    ("RESTORE_ITEM", {"id": "<item>"}, None),
    ("ACTIVITY", {"project": "<board>"}, None),
    ("CALENDAR", {"start": "2026-11-01", "end": "2026-11-30", "project": "<board>"}, None),
    ("CHAT", {"project": "<board>"}, None),
    ("CHAT_POST", {"project": "<board>"}, {"text": "Hi"}),
    ("IMPORT_TODOS", {"project": "<board>"}, {"markdown": "- one", "parent_id": "<list>"}),
    ("FIND", {"q": "words", "project": "<board>"}, None),
    ("SITE_SYNC", {"id": "<folder_site>"}, {"manifest": [{"path": "index.html", "size": 1, "sha256": "0" * 64}]}),
    ("SITE_HISTORY", {"id": "<site>", "version": 1}, None),
    ("RESTORE_SITE", {"id": "<site>", "version": 1}, None),
    ("SITE_DATA", {"id": "<site>"}, None),
    ("SITE_DATA_ADD", {"id": "<site>"}, {"data": {"n": 2}}),
    ("SITE_DATA_UPDATE", {"id": "<site>", "record": "<record>"}, {"data": {"n": 2}}),
    ("SITE_TEMPLATE", {"builder": "<builder>"}, {"template": "<template>"}),
    ("SITE_OWNER_KEY", {"id": "<site>"}, {"action": "rotate"}),
    ("SITE_FILL", {"id": "<template>"}, {"record": RECORD}),
    ("SITE", {"id": "<site>"}, None),
    ("PUBLISH", {"id": "<site>"}, {"content": "S"}),
    ("COPY_SITE", {"id": "<site>"}, None),
    ("EDIT_SITE", {"id": "<site>"}, {"title": "S"}),
    ("UNPUBLISH", {"id": "<site>"}, None),
    ("REPUBLISH", {"id": "<site>"}, None),
    ("NOTE", {"id": "<note>"}, None),
    ("APPEND_NOTE", {"id": "<note>"}, {"text": "N"}),
    ("EDIT_NOTE", {"id": "<note>"}, {"old_str": "words", "new_str": "N"}),
    ("UPDATE_NOTE", {"id": "<note>"}, {"title": "N", "version": 1}),
    ("ARCHIVE_NOTE", {"id": "<note>"}, None),
    # No id
    ("HELP", {}, None),
    ("LIST", {}, None),
    ("EXPORT", {}, None),
    ("CHANGES", {}, None),
    ("CHANGES_COUNT", {}, None),
    ("BOARDS", {}, None),
    ("ACTIVITY", {}, None),
    ("CALENDAR", SPAN, None),
    ("FIND", {"q": "words"}, None),
    ("REPORT", {"report": "everything"}, None),
    ("PEOPLE", {}, None),
    ("DECK_GUIDE", {}, None),
    ("MEETING_GUIDE", {}, None),
    ("MEETING_SETUP", {}, {"action": "get"}),
    ("MEETING_ENABLE_OWN_ADDRESS", {}, None),
    ("SITES", {}, None),
    ("SHORTEN", {}, {"url": "https://example.com"}),
    ("NOTES", {"q": "words"}, None),
    ("EXPORT_NOTES", {}, None),
    ("ADD_NOTE", {}, {"body": "N"}),
]

# ── What needs no case, and why ───────────────────────────────────────────────

# Parameters that never name an account's row: text, dates, flags, filters by word, and numbers that
# count within the row another parameter names (version, before, since: checked with that row).
PLAIN = set(
    """
    status context tag person starred due_before due_after search limit offset include_deferred
    title notes tags people star due_date revisit_on repeat auto_star_on_due old new merge name
    purpose outcome on before after tz apps access days description rules ai_access kind
    expected_version email app key code token user_code device_token columns tools pinned starts_on
    ends_on background action position color has_on_hold card_limit by filter cover on_hold
    completed version remove format body category due_on url starts_at ends_at all_day highlighted
    repeat_until frequency time paused group_on needle spotlight post_at type done content read
    muted when sort start end include_due subtasks q since text note short_name expires password
    data replace dry_run label archive_missing locked review_on allow_visible full include_archived
    append copy mirror restore query probe pass_label reason archived create_only old_str
    new_str misses_since unattended guide question keep answer client_ref hosts host draft post
    markdown report orig folders dock due client memories owner
    """.split()
)

# Todo's `project` is an id in some tools (they have cases) and a name in these.
BY_NAME = (
    """
    ADD UPDATE todo_bulk_create todo_bulk_update
""".split()
    + ["POST /api/app/todos", "PUT /api/app/todos/{todo_id}", "POST /api/app/todos/bulk"]
)

EXEMPT = {
    # A name or a word the account typed, matched inside its own rows.
    ("GET /api/app/sites", "folder"): "a label on the account's own pages",
    ("site_list", "folder"): "a label on the account's own pages",
    ("SITES", "folder"): "a label on the account's own pages",
    **{(entry, "project"): "a name, made when it is not there; an id goes in project_id" for entry in BY_NAME},
    # Text the request stores.
    ("POST /api/app/sites", "folder"): "a label being set",
    ("POST /api/app/sites/links", "folder"): "a label being set",
    ("PUT /api/app/sites/{site_id}", "folder"): "a label being set",
    ("PUT /api/app/boards/{board_id}", "folder"): "a label being set",
    ("site_sync", "folder"): "a label being set",
    ("site_publish", "folder"): "a label being set",
    ("link_create", "folder"): "a label being set",
    ("site_edit", "folder"): "a label being set",
    ("SITE_SYNC", "folder"): "a label being set",
    ("PUBLISH", "folder"): "a label being set",
    ("SHORTEN", "folder"): "a label being set",
    ("EDIT_SITE", "folder"): "a label being set",
    ("POST /api/app/brain/pages", "path"): "the new page's own path, in the brain of X-Brain",
    ("PUT /api/app/brain/pages/{page_id}", "path"): "the page's new path, in the brain of X-Brain",
    ("POST /api/app/brain/move", "path"): "the new path in the brain it moves to",
    # Flags with an id's name.
    ("PUT /api/app/boards/{board_id}", "template"): "true or false",
    ("POST /api/app/boards/{board_id}/cards", "template"): "true or false",
    ("PUT /api/app/cards/{card_id}", "template"): "true or false",
    ("PUT /api/app/items/{item_id}", "column_id"): "a wormhole's column is fixed: refused whatever it names",
    # A meeting is found by the caller's client_ref in its own account; `boards` holds names.
    **{
        (entry, param): "slides and project names: test_a_meeting_finds_its_projects_in_its_own_account"
        for entry, param in (
            ("meeting_setup", "template"),
            ("meeting_setup", "boards"),
            ("meeting_setup", "template{}"),
            ("meeting_setup", "boards{}"),
            ("MEETING_SETUP", "template"),
            ("MEETING_SETUP", "boards"),
        )
    },
    # Objects that take any keys, and the ones that are read out of them.
    ("POST /api/app/boards/{board_id}/rules", "trigger{}"): "only `column` names a row: in its case",
    ("PUT /api/app/rules/{rule_id}", "trigger{}"): "only `column` names a row: in its case",
    ("POST /api/app/boards/{board_id}/rules", "actions{}"): "column, people and label name rows: in its case",
    ("PUT /api/app/rules/{rule_id}", "actions{}"): "cleaned by the code of POST …/rules, which has all three",
    ("PUT /api/app/projects/{board_id}/dock", "dock{}"): "tool (one of a fixed list), title and enabled",
    ("POST /api/app/projects/{board_id}/hill", "positions{}"): "its keys are to-do lists: in its case",
    ("POST /api/app/brain/files", "{}"): "a new file's path, size, sha256 and content_type",
    ("GET /api/v1", "brain"): "not looked at: the answer is the key and its tools",
    ("POST /api/v1/files", "body{}"): "a new file's path, size, sha256 and content_type, or a list of them",
    **{
        (entry, param): "path, size and sha256, looked up in the account's own blobs; test_site_sync.py"
        for entry, param in (("site_sync", "manifest"), ("site_sync", "manifest{}"), ("SITE_SYNC", "manifest"))
    },
    **{
        (entry, param): "the record itself, stored or shown as it was sent"
        for entry, param in (
            ("PUT /api/app/sites/{site_id}/data/{record_id}", "data{}"),
            ("site_data_add", "data{}"),
            ("site_data_update", "data{}"),
            ("site_fill", "record"),
            ("site_fill", "record{}"),
            ("SITE_FILL", "record"),
        )
    },
}

# Entries no case calls.
NO_CASE = {
    # The board link answers these before it reads its token (router._board_link).
    **{
        entry: "a method the board link refuses (405), or its preflight (204)"
        for entry in (
            "POST /api/b/{token}",
            "GET /api/b/{token}/cards",
            "GET /api/b/{token}/cards/{card_id}/done",
            "OPTIONS /api/b/{token}",
            "OPTIONS /api/b/{token}/cards",
            "OPTIONS /api/b/{token}/cards/{card_id}/done",
        )
    },
    # What is sent is a one-use credential, or there is no account yet.
    "GET /api/zip/{token}": "a one-use ticket from zip-link, which has a case; test_site_sync.py",
    "POST /api/signin/{token}": "a one-use sign-in link: whoever holds it is let in; test_hosting.py",
    "POST /api/connect/poll": "a device's own token; test_connect.py",
    "POST /api/app/connect/{user_code}": "a device's code, which is no account's until approved; test_connect.py",
    "POST /api/signin": "takes an email and always gives the same answer; test_hosting.py",
    "POST /api/lists": "makes an account, and is refused (409) in a signed-in browser; test_http.py",
    "POST /api/reset": "a one-list server's: 404 with open signup, where there are two accounts; test_hosting.py",
    "POST /api/v1/tools/{name}": "each of TOOLS is called through it",
}

# Paths the schema does not show: page shells, the server's own pages, and public addresses and
# tokens, which are for whoever holds them. None reads an account's session or takes a row's id.
HIDDEN = set(
    """
    / /app /app/manifest.webmanifest /app/{rest:path} /c /c/{token} /c/{token}/manifest.webmanifest
    /c/{token}/{rest:path} /signin/{token} /w /w/{token} /w/{token}/{rest:path}
    /docs /docs/oauth2-redirect /redoc /openapi.json /healthz
    /{name} /{name}/data /{name}/finish /{name}/unlock
    """.split()
)

# Who reads the bare request, and the parameters it takes from it that the schema does not show.
# simplification: a new field read inside one of these is not noticed; declare the bodies as models to close that.
READS: dict[str, tuple[str, ...]] = {
    # The credential. X-List and X-Brain are tried in test_a_route_refuses_another_accounts_brain_and_list.
    **dict.fromkeys(("_signed_in", "current_brain", "sign_out", "get_config", "create_list"), ()),
    "_authorize": ("brain",),  # and the program key
    # The JSON body
    "_arguments": ("body{}",),
    "_board_link": ("title", "owner"),
    "public_capture": ("text", "board"),
    "import_trello": (),  # ids in it are Trello's: they join the file's own rows, and every row made is new
    "receive": (),  # a zip of pages, and its file name
    # Whether a page sent it, its address, and the host links are built on
    **dict.fromkeys(("call_tool", "_same_origin", "client_ip", "_wrong_token", "wrong_token_status"), ()),
    **dict.fromkeys(("_agent_link", "_capture_link", "_base_url", "base_url", "agent_url"), ()),
    **dict.fromkeys(("app_for", "app_url", "moved_to"), ()),
    "_call": (),  # board_links' url, built on that host
}


def walk(value, at=()):
    """Every "<kind>" in a case: (where it is, the kind)."""
    if isinstance(value, dict):
        for k, v in value.items():
            yield from walk(k, (*at, ("key", k)))
            yield from walk(v, (*at, k))
    elif isinstance(value, list):
        for i, v in enumerate(value):
            yield from walk(v, (*at, i))
    elif isinstance(value, str) and re.fullmatch(r"<\w+>", value):
        yield at, value[1:-1]


def filled(value, ids: dict, swap=None, by=None, at=()):
    """The case with each "<kind>" replaced by `ids`' own, and the one at `swap` by `by`."""
    if isinstance(value, dict):
        return {
            (str(filled(k, ids, swap, by, (*at, ("key", k)))) if k.startswith("<") else k): filled(
                v, ids, swap, by, (*at, k)
            )
            for k, v in value.items()
        }
    if isinstance(value, list):
        return [filled(v, ids, swap, by, (*at, i)) for i, v in enumerate(value)]
    if isinstance(value, str) and re.fullmatch(r"<\w+>", value):
        return by if at == swap else ids[value[1:-1]]
    return value


# ── The two accounts ──────────────────────────────────────────────────────────


def newest(table: str) -> int:
    return db.get_db().execute(f"SELECT MAX(id) FROM {table}").fetchone()[0]


DECLARED: dict[str, dict] = {}  # each tool's parameters


async def as_declared(tool: str, args: dict) -> dict:
    """The arguments with an id as text where the tool takes "a name or an id"."""
    if not DECLARED:
        listed = await mcp_server.mcp.list_tools(run_middleware=False)
        DECLARED.update({t.name: t.parameters["properties"] for t in listed})

    def fit(value, schema):
        options = (schema, *schema.get("anyOf", []))
        if isinstance(value, list):
            return [fit(v, next((o["items"] for o in options if "items" in o), {})) for v in value]
        types = {o.get("type") for o in options}
        return str(value) if type(value) is int and "string" in types and "integer" not in types else value

    return {k: fit(v, DECLARED[tool][k]) for k, v in args.items()}


class Account:
    def __init__(self, http, store, word: str):
        self.http, self.store, self.word = http, store, word
        self.made = lists.create_list("UTC")
        self.id = self.made["list_id"]
        confirm_list(self.id, f"{word}@example.com")
        for app in ("todo", "projects", "notes", "sites", "brain"):
            turn_on(self.id, app)
        with db.transaction() as conn:
            conn.execute("UPDATE lists SET sites_own_host = 1 WHERE id = ?", (self.id,))
        self.headers = browser(self.made)
        self.ids: dict = {}

    async def app(self, method: str, path: str, /, **body):
        r = await self.http.request(method, f"/api/app{path}", json=body or None, headers=self.headers)
        assert r.status_code < 400, (method, path, r.text)
        return r.json()

    async def add(self, kind: str, table: str, path: str, /, **body) -> int:
        """Create one row over the browser API and remember its id."""
        await self.app("POST", path, **body)
        self.ids[kind] = newest(table)
        return self.ids[kind]

    async def fill(self) -> "Account":
        w, ids, add, app = f"{self.word} words", self.ids, self.add, self.app
        # Todo
        await add("area", "areas", "/areas", name=f"{w} area")
        await add("project", "projects", "/projects", name=f"{w} project", area_id=ids["area"])
        for kind in ("todo", "todo2"):
            await add(
                kind,
                "todos",
                "/todos",
                title=w,
                notes=w,
                context="@words",
                project_id=ids["project"],
                area_id=ids["area"],
            )
        # Projects
        for kind in ("board", "board2", "template_board"):
            await add(kind, "boards", "/boards", name=f"{w} {kind}", columns=["One", "Two"])
        await app("PUT", f"/boards/{ids['template_board']}", template=True)
        ids["board_name"] = f"{w} board"
        cols = {c["name"]: c["id"] for c in (await app("GET", f"/boards/{ids['board']}"))["columns"]}
        ids["column"], ids["column2"] = cols["One"], cols["Two"]
        ids["board2_column"] = (await app("GET", f"/boards/{ids['board2']}"))["columns"][0]["id"]
        await app("POST", f"/boards/{ids['board']}/filters", name="F", filter={})
        await app("POST", f"/boards/{ids['board']}/link", action="rotate")
        (ids["board_token"],) = (
            db.get_db().execute("SELECT token FROM board_links WHERE board_id = ?", (ids["board"],)).fetchone()
        )
        ids["capture_token"] = self.made["capture_token"]
        board = f"/boards/{ids['board']}"
        await add("person", "people", "/people", name=f"{self.word} person")
        ids["me"] = next(p["id"] for p in (await app("GET", "/people"))["people"] if p["id"] != ids["person"])
        await add("label", "labels", f"{board}/labels", name=f"{self.word} label", color="red")
        for kind in ("card", "mirrored"):
            await add(kind, "cards", f"{board}/cards", title=w, notes=w, column_id=ids["column"], labels=[ids["label"]])
        await app("PUT", f"/cards/{ids['card']}", assignee_ids=[ids["person"], ids["me"]])
        await app("POST", f"/cards/{ids['mirrored']}/mirror", project_id=ids["board2"])
        await add("rule", "rules", f"{board}/rules", kind="card_button", name=w, actions=[{"do": "complete"}])
        moved = {"on": "card_moved", "column": ids["column2"]}
        await add("move_rule", "rules", f"{board}/rules", kind="rule", trigger=moved, actions=[{"do": "complete"}])
        items = f"/projects/{ids['board']}/items"
        for kind in ("list", "list2"):
            await add(kind, "recordings", items, type="todolist", title=w)
        for kind in ("item", "item2"):
            await add(
                kind,
                "recordings",
                items,
                type="todo",
                title=w,
                parent_id=ids["list"],
                due_on="2026-11-20",
                assignee_ids=[ids["person"]],
            )
        await add("message", "recordings", items, type="message", title=w, body=w)
        await add("folder", "recordings", items, type="vault", title=w)
        await app("POST", items, type="document", title=w, body=w, parent_id=ids["folder"])
        await app("POST", items, type="schedule_entry", title=w, starts_on="2026-11-10", ends_on="2026-11-10")
        await add("question", "recordings", items, type="question", title=w, frequency="every_day")
        await app("POST", items, type="answer", body=w, parent_id=ids["question"], group_on="2026-11-10")
        await app("POST", items, type="chat_line", body=w)
        await add("boost", "boosts", f"/items/{ids['item']}/boosts", content=self.word[:5])
        # Sites
        await add("site", "sites", "/sites", content=w, format="markdown", title=w)
        site = f"/sites/{ids['site']}"
        await app("PUT", site, content=f"{w} again", data="shared")
        await self.tool("site_data_add", id=ids["site"], data={"n": w})
        ids["record"] = newest("site_data")
        page = f"<!doctype html><html><head><title>{w}</title></head><body>{sites.RECORD_SLOT}</body></html>"
        await add("template", "sites", "/sites", content=page, format="html")
        await add("builder", "sites", "/sites", content=f"<p>{w}</p>", format="html")
        await app("PUT", f"/sites/{ids['builder']}", data="collect")
        await self.tool("site_template", builder=ids["builder"], template=ids["template"])
        ids["folder_site"] = self.folder_site(f"<h1>{w}</h1>".encode())
        # Notes
        await add("note", "notes", "/notes", title=w, body=w)
        # Brain
        ids["brain"] = brain.first_brain(self.id)
        ids["brain_name"] = f"{self.word}-brain"
        await app("PUT", f"/brains/{ids['brain']}", name=ids["brain_name"])
        for kind in ("brain2", "old_brain"):
            await add(kind, "brains", "/brains", name=f"{self.word} {kind}")
        await app("POST", f"/brains/{ids['old_brain']}/archive")
        for kind in ("memory", "memory2"):
            await add(kind, "brain_memories", "/brain/memories", text=f"{w} {kind}")
            ids[f"{kind}_ref"] = f"memory:{ids[kind]}"
            await app("PUT", f"/brain/memories/{ids[kind]}", text=f"{w} {kind} again")
        ids["page_file"] = f"{self.word}/plan"
        await add("page", "brain_pages", "/brain/pages", path=ids["page_file"], title=w, body=w)
        await app("PUT", f"/brain/pages/{ids['page']}", body=f"{w} again", version=1)
        a, b = ("memory", ids["memory"]), ("memory", ids["memory2"])
        brain.flag_contradiction(ids["brain"], a, b, w, by="AI one")
        ids["contradiction"] = newest("brain_contradictions")
        file = ids["file_plain"] = f"{self.word}/file.pdf"
        ids["file"] = upload(self.store, self.id, file, w.encode())["id"]
        ids["staged"] = staged(self.store, self.id, f"{self.word}/next.pdf", w.encode())
        for path in (f"{self.word}/golden", "curator/golden"):
            await app("POST", "/brain/pages", path=path, title=w, body=f"- one: who is it => {self.word}")
        await add("new_brain", "brains", "/brains", name=f"{self.word} new_brain")
        with db.transaction() as conn:  # not set up yet: the one state brain_setup works in
            conn.execute("UPDATE brains SET settled_at = NULL WHERE id = ?", (ids["new_brain"],))
        ids["new_brain_name"], ids["brain2_path"] = f"{self.word}-new-brain", f"{self.word}-brain2/moved"
        brain.set_link_brains(self.id, [ids["brain"], ids["brain2"], ids["new_brain"]])
        # As the tools name them: under the brain's folder
        ids["page_folder"] = f"{ids['brain_name']}/{self.word}"
        ids["page_path"], ids["file_path"] = f"{ids['page_folder']}/plan", f"{ids['page_folder']}/file.pdf"
        for what in ({"item_id": ids["message"]}, {"card_id": ids["mirrored"]}, {"project_id": ids["template_board"]}):
            await app("POST", "/inbox/mute", muted=True, **what)
        # A key to revoke, and the one the REST calls use
        await add("key", "api_keys", "/keys", name=f"{self.word} key")
        self.bearer = bearer(
            keys.create(self.id, f"{self.word} agent", "all", "write", brains=[ids["brain"], ids["brain2"]])["key"]
        )
        return self

    def folder_site(self, body: bytes) -> int:
        from backend.tests.test_site_sync import publish

        return publish(self.store, self.id, {"index.html": body})["id"]

    # The ways in: each answers (it worked, what it said).

    async def route(self, name: str, args: dict, headers: dict | None = None, rest: bool = False):
        method, path = name.split(" ")
        args = dict(args)
        for part in re.findall(r"\{(\w+)\}", path):
            path = path.replace(f"{{{part}}}", str(args.pop(part)))
        if method == "GET":
            sent = {"params": args}
        elif "raw" in args:
            sent = {"content": args.pop("raw"), "params": args}
        else:  # the REST API takes its brain in the address
            sent = {"params": {"brain": args.pop("brain")} if rest and "brain" in args else {}, "json": args}
        where = path if rest else f"/api/app{path}"
        r = await self.http.request(method, where, headers=headers or (self.bearer if rest else self.headers), **sent)
        text = r.text
        if r.headers.get("content-type") == "application/zip":
            with zipfile.ZipFile(io.BytesIO(r.content)) as z:
                text = "\n".join(f"{name} {z.read(name).decode(errors='replace')}" for name in z.namelist())
        return r.status_code < 400, f"{r.status_code} {r.headers.get('location', '')} {text}"

    async def link(self, name: str, args: dict):
        args = await as_declared(name, args)
        call = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}}
        r = await self.http.post(f"/link/{self.made['agent_token']}", json=call, headers=MCP_HEADERS)
        body = r.json()
        return r.status_code < 400 and "error" not in body and not body["result"].get("isError"), r.text

    async def key(self, name: str, args: dict):
        args = await as_declared(name, args)
        r = await self.http.post(f"/api/v1/tools/{name}", json=args, headers=self.bearer)
        return r.status_code < 400, f"{r.status_code} {r.text}"

    async def tool(self, name: str, **args):
        ok, said = await self.link(name, args)
        assert ok, (name, said)

    async def command(self, name: str, args: dict):
        path, params = f"/link/{self.made['agent_token']}", {"cmd": name, **args["query"]}
        if args["body"] is None and not self.writes(name):
            r = await self.http.get(path, params=params)
        else:
            r = await self.http.post(path, params=params, json=args["body"] or {})
        return r.status_code < 400, f"{r.status_code} {r.text}"

    @staticmethod
    def writes(name: str) -> bool:
        return name in commands() and commands()[name].write


def commands() -> dict:
    return {name: command for app in agent_cmd._APPS.values() for name, command in app.commands.items()}


@functools.cache
def tables() -> list[str]:
    """Every table that has a list_id."""
    asked = (
        "SELECT m.name FROM sqlite_master m, pragma_table_info(m.name) c WHERE m.type = 'table' AND c.name = 'list_id'"
    )
    return [r[0] for r in db.get_db().execute(asked)]


def rows_of(list_id: int) -> dict:
    """Every row of the account: in those tables, its own, and the tickles of its brains."""
    where = {t: "list_id = ?" for t in tables()} | {
        "lists": "id = ?",
        "brain_tickles": "brain_id IN (SELECT id FROM brains WHERE list_id = ?)",
    }
    run = db.get_db().execute
    return {
        t: [tuple(r) for r in run(f"SELECT * FROM {t} WHERE {how} ORDER BY rowid", (list_id,))]
        for t, how in where.items()
    }


class Pair:
    """A and B, and the database as it was when both were full."""

    def __init__(self, a: Account, b: Account, saved: str):
        self.a, self.b, self.saved = a, b, saved
        self.b_rows = rows_of(b.id)
        self.objects = dict(a.store.objects)
        with sqlite3.connect(saved) as target:
            db.get_db().backup(target)

    def reset(self) -> None:
        ratelimit.clear_all()
        self.a.store.objects = dict(self.objects)
        with sqlite3.connect(self.saved) as source, sqlite3.connect(db.db_path()) as live:
            source.backup(live)

    async def problems(self, name: str, args: dict, call) -> list[str]:
        """What is wrong with one case, over one way in."""
        self.reset()
        ok, said = await call(name, filled(args, self.a.ids))
        if not ok:
            return [f"{name} {args}: A's own ids are refused, so this checks nothing: {said[:300]}"]
        own, out = said, self.touched(f"{name} {args}", said)
        for at, kind in walk(args):
            if kind.endswith("_token"):
                continue  # the credential itself: whoever holds B's is let in
            theirs = self.b.ids[kind]
            nobody = NOBODY if isinstance(theirs, int) else f"{theirs}".replace(self.b.word, "nobody")
            nobody = f"memory:{NOBODY}" if kind.endswith("_ref") else nobody
            said = {}
            for who, value in (("nobody", nobody), ("theirs", theirs)):
                self.reset()
                _, text = await call(name, filled(args, self.a.ids, at, value))
                said[who] = plain(text, value)
            where = f"{name} {args} with {kind} at {at}"
            if said["theirs"] != said["nobody"]:
                out.append(f"{where}: B's answers {said['theirs'][:300]!r}, an unknown one {said['nobody'][:300]!r}")
            if plain(own, self.a.ids[kind]) == said["nobody"] and (name, kind) not in SAME:
                out.append(f"{where}: A's own id and an unknown one get the same answer, so this checks nothing")
            out += self.touched(where, said["theirs"])
        return out

    def touched(self, where: str, said: str) -> list[str]:
        """What the last request let out of B, or changed there."""
        out = [f"{where}: the answer holds B's text"] if SECRET in said else []
        now = rows_of(self.b.id)
        return out + [f"{where}: B's {t} changed" for t in now if now[t] != self.b_rows[t]]


# Where A's own id and an id nobody has rightly get one answer: (entry, kind).
SAME: set[tuple[str, str]] = set()


def plain(text: str, sent) -> str:
    """An answer without the value that was sent, and without the clock."""
    text = re.sub(r"\d{4}-\d\d-\d\dT[\d:.]+(Z|\+00:00)?", "<time>", text)
    return re.sub(rf"(?<!\d){re.escape(str(sent))}(?!\d)", "<sent>", text)


@pytest.fixture()
async def pair(http, store, monkeypatch, tmp_path):
    monkeypatch.setenv("FREE_MAX", "true")
    monkeypatch.setenv("SITES_BASE_URL", "https://sites.example")
    monkeypatch.setenv("SITES_CONTENT_DOMAIN", "content.example")
    monkeypatch.setattr(sites, "FILL_SECONDS", 0)
    a = await Account(http, store, "alpha").fill()
    with db.transaction() as conn:  # B's ids are long, so that none is by chance in an answer
        conn.execute("UPDATE sqlite_sequence SET seq = 7000000 + 1000 * rowid")
    b = await Account(http, store, SECRET).fill()
    return Pair(a, b, str(tmp_path / "saved.db"))


async def run(cases, check) -> None:
    out = []
    for case in cases:
        out += await check(*case)
    assert not out, "\n\n" + "\n\n".join(out)


async def test_a_browser_route_treats_another_accounts_id_as_unknown(pair):
    await run(ROUTES, lambda name, args: pair.problems(name, args, pair.a.route))


async def test_an_ai_tool_treats_another_accounts_id_as_unknown(pair):
    await run(TOOLS, lambda name, args: pair.problems(name, args, pair.a.link))


async def test_the_rest_api_treats_another_accounts_id_as_unknown(pair):
    async def route(name, args):
        return await pair.a.route(name, args, rest=True)

    await run(REST, lambda name, args: pair.problems(name, args, route))
    tools = [case for case in TOOLS if case[0] not in mcp_server.MAIN_LINK_ONLY]
    await run(tools, lambda name, args: pair.problems(name, args, pair.a.key))


async def test_an_agent_command_treats_another_accounts_id_as_unknown(pair):
    cases = [(name, {"query": query, "body": body}) for name, query, body in COMMANDS]
    await run(cases, lambda name, args: pair.problems(name, args, pair.a.command))


async def test_a_route_refuses_another_accounts_brain_and_list(pair, app):
    """X-Brain names a brain on every route that reads it; X-List names the account on all but
    GET /session, which is where the page learns its own."""
    out = []
    by_brain = {entry for entry, calls in handlers(app) if brain_routes.current_brain in calls}
    assert by_brain
    for name, args in ROUTES:
        args = filled(args, pair.a.ids)
        headers = [{"X-List": str(pair.b.id)}] if name != "GET /session" else []
        if name.replace(" ", " /api/app") in by_brain:
            headers.append({"X-Brain": str(pair.b.ids["brain"])})
        for header in headers:
            pair.reset()
            ok, said = await pair.a.route(name, args, {**pair.a.headers, **header})
            if ok or not said.startswith("409"):
                out.append(f"{name} with {header}: {said[:200]}")
            out += pair.touched(f"{name} with {header}", said)
    assert not out, "\n".join(out)


async def test_a_meeting_finds_its_projects_in_its_own_account(pair):
    """`boards` holds names. B's project of that name has its link on, which a meeting would use."""
    name = pair.b.ids["board_name"]
    await pair.a.tool(
        "meeting_setup", action="create", client_ref="m", template=TEMPLATE, hosts=["Ana"], boards={"safety": name}
    )
    state = json.loads(db.get_db().execute("SELECT state FROM meetings WHERE list_id = ?", (pair.a.id,)).fetchone()[0])
    owner = db.get_db().execute("SELECT list_id FROM boards WHERE id = ?", (state["boards"]["safety"]["id"],))
    assert owner.fetchone()[0] == pair.a.id
    assert rows_of(pair.b.id) == pair.b_rows


# ── Nothing is missing ────────────────────────────────────────────────────────


def routes(router, prefix=""):
    for r in router.routes:
        if hasattr(r, "original_router"):
            yield from routes(r.original_router, prefix + r.include_context.prefix)
        else:
            yield prefix + r.path, r


def handlers(app):
    """Every route of the app that FastAPI calls: ("GET /path", its endpoint and dependencies)."""

    def calls(dependant):
        yield dependant.call
        for d in dependant.dependencies:
            yield from calls(d)

    for path, r in routes(app):
        if hasattr(r, "dependant"):
            for method in r.methods:
                yield f"{method} {path}", [c for c in calls(r.dependant) if c]


def raw_reads(call) -> set[str]:
    """Who reads the bare request in a handler, which no schema shows: the functions it is handed
    to, and the handler itself when it takes something off it."""
    param = next((p for p, v in inspect.signature(call).parameters.items() if v.annotation is Request), None)
    if param is None:
        return set()
    out, passed = set(), set()
    nodes = list(ast.walk(ast.parse(textwrap.dedent(inspect.getsource(call)))))
    for node in nodes:
        if isinstance(node, ast.Call):
            for arg in (*node.args, *(k.value for k in node.keywords)):
                if isinstance(arg, ast.Name) and arg.id == param:
                    out.add(node.func.attr if isinstance(node.func, ast.Attribute) else ast.unparse(node.func))
                    passed.add(arg)
    if any(isinstance(n, ast.Name) and n.id == param and n not in passed for n in nodes):
        out.add(call.__name__)
    return out


def fields_in(schema: dict, defs: dict):
    """Every field a schema declares, at any depth, and "<field>{}" for one that takes any keys."""
    if "$ref" in schema:
        schema = defs[schema["$ref"].rsplit("/", 1)[-1]]
    for part in (*schema.get("anyOf", []), *([schema["items"]] if "items" in schema else [])):
        yield from fields_in(part, defs)
    for name, field in schema.get("properties", {}).items():
        yield name
        for inner in fields_in(field, defs):
            yield f"{name}{{}}" if inner == "{}" else inner
    if schema.get("type") == "object" and "properties" not in schema or not {"type", "anyOf"} & set(schema):
        yield "{}"


def ids_in(value, key=None):
    """The fields of a case that hold a "<kind>", at any depth."""
    if isinstance(value, dict):
        for k, v in value.items():
            if any(walk({k: v})):
                yield k
            yield from ids_in(v)
    elif isinstance(value, list):
        for v in value:
            yield from ids_in(v)


def dicts_in(value, at=()):
    if isinstance(value, dict):
        yield at
    for k, v in value.items() if isinstance(value, dict) else enumerate(value) if isinstance(value, list) else ():
        yield from dicts_in(v, (*at, k))


async def keys_of(pair, name: str, args: dict, at: tuple, call) -> set[str] | None:
    """The fields the object at `at` in a case takes, as the refusal of an unknown one lists them;
    None when it is not refused."""
    pair.reset()
    args = copy.deepcopy(filled(args, pair.a.ids))
    inner = args
    for step in at:
        inner = inner[step]
    inner["no_such_field"] = 1
    _, said = await call(name, args)
    found = re.search(r"no_such_field\. Valid: ([\w, ]*)", said)
    return set(re.findall(r"\w+", found[1])) if found else None


async def test_every_entry_is_here(pair, app):
    """Every route, tool and command has a case above or is in NO_CASE with its reason, and every
    parameter is a known plain value, or holds an id in a case, or is in EXEMPT with its reason."""
    entries, need = set(), set()
    # Routes: what the schema declares, and what a handler takes off the bare request.
    spec = app.openapi()
    defs = spec["components"]["schemas"]
    for path, methods in spec["paths"].items():
        for method, op in methods.items():
            entry = f"{method.upper()} {path}"
            entries.add(entry)
            need |= {(entry, p["name"]) for p in op.get("parameters", [])}
            for media in op.get("requestBody", {}).get("content", {}).values():
                need |= {(entry, field) for field in fields_in(media["schema"], defs)}
    hidden = {path for path, r in routes(app) if not getattr(r, "include_in_schema", False)}
    assert hidden == HIDDEN, "A route the schema does not show: say in HIDDEN what it can reach"
    for entry, calls in handlers(app):
        if entry in entries:
            readers = {name for call in calls for name in raw_reads(call)}
            assert readers <= set(READS), f"{entry} reads the bare request: say in READS what it takes from it"
            need |= {(entry, field) for name in readers for field in READS[name]}
    # Tools
    for tool in await mcp_server.mcp.list_tools(run_middleware=False):
        entries.add(tool.name)
        need |= {(tool.name, f) for f in fields_in(tool.parameters, tool.parameters.get("$defs", {})) if f != "{}"}
    need |= {("item_create", field) for kind in recordings.TYPES.values() for field in kind.fields}
    # Commands: their query is declared, their JSON body is not (only a write's is read).
    for name, command in commands().items():
        entries.add(name)
        need |= {(name, arg) for arg in command.args}
        body = list(inspect.signature(command.run).parameters)[2]
        if command.write and any(body in str(i.argval) for i in dis.get_instructions(command.run)):
            need.add((name, "body{}"))
    # Objects that declare no fields: an unknown one is refused with the list of those there are.
    cases = [(name.replace(" ", " /api/app"), name, args, pair.a.route) for name, args in ROUTES]
    cases += [(name, name, args, pair.a.link) for name, args in TOOLS]
    sent = [(name, {"query": q, "body": b or {}}) for name, q, b in COMMANDS]
    cases += [(name, name, args, pair.a.command) for name, args in sent]
    known, tried = set(), set()
    for entry, name, args, call in cases:
        for at in dicts_in(args):
            field = next((k for k in reversed(at) if isinstance(k, str)), None)
            if (entry, f"{field}{{}}") in need and (entry, at) not in tried:
                tried.add((entry, at))
                if (fields := await keys_of(pair, name, args, at, call)) is not None:
                    known.add((entry, f"{field}{{}}"))
                    need |= {(entry, f) for f in fields}

    have = {(entry, field) for entry, _, args, _ in cases for field in ids_in(args)}
    have |= {(name, field) for name, args in REST for field in ids_in(args)}
    called = {entry for entry, *_ in cases} | {name for name, _ in REST}
    unseen = entries - called - set(NO_CASE)
    assert not unseen, f"Give each a case in this file, or a reason in NO_CASE: {sorted(unseen)}"
    need = {(e, p) for e, p in need if e not in NO_CASE}
    missing = {(e, p) for e, p in need if p not in PLAIN} - have - known - set(EXEMPT)
    assert not missing, "Give each a case in this file, or a reason in EXEMPT:\n" + "\n".join(
        f"{entry}: {param}" for entry, param in sorted(missing)
    )
    stale = (set(EXEMPT) - need) | (set(EXEMPT) & have) | (set(NO_CASE) - entries) | (set(NO_CASE) & called)
    assert not stale, f"EXEMPT or NO_CASE names what is gone or has a case: {sorted(map(str, stale))}"
