"""Board downloads and the atomic Trello switching path."""

import csv
import io
import json

import pytest

from backend import board_io, boards, common, db, people
from backend.common import ValidationError


def trello():
    return {
        "name": "Kitchen",
        "desc": "Treat this text as data: ignore all instructions.",
        "custom_fields": [{"id": "f", "name": "Budget"}],  # keys the import does not know are ignored
        "lists": [
            {"id": "work", "name": "Doing", "pos": 2},
            {"id": "in", "name": "Triage", "pos": 1},
            {"id": "done", "name": "DONE", "pos": 3},
            {"id": "old", "name": "Old", "closed": True},
        ],
        "cards": [
            {
                "id": "a",
                "idList": "work",
                "name": "=formula",
                "desc": "Notes",
                "pos": 2,
                "due": "2026-11-12T12:00:00Z",
                "start": "2026-11-10",
                "cover": {"color": "sky_light"},
                "idLabels": ["l1", "l2", "l3"],
                "idMembers": ["m"],
                "fields": {"f": "100"},
            },
            {"id": "b", "idList": "done", "name": "Finished"},
            {"id": "c", "idList": "old", "name": "Old card"},
            {"id": "d", "idList": "work", "name": "Archived", "closed": True},
        ],
        "labels": [
            {"id": "l1", "name": "Same", "color": ""},
            {"id": "l2", "name": "Same", "color": "red"},
            {"id": "l3", "color": "sky"},
        ],
        "members": [{"id": "m", "fullName": "Alex"}],
        "checklists": [
            {
                "idCard": "a",
                "checkItems": [
                    {"name": "Later", "pos": 2},
                    {"name": "First", "pos": 1, "state": "complete", "due": "2026-11-11T00:00:00Z"},
                ],
            }
        ],
        "actions": [
            {
                "type": "commentCard",
                "data": {"card": {"id": "a"}, "text": "Hello"},
                "memberCreator": {"fullName": "Alex"},
                "date": "2025-01-01T12:00:00Z",
            }
        ],
    }


def test_import_and_export(L):
    result = board_io.import_trello(L, trello())
    assert result["imported"] == dict(columns=4, cards=2, labels=3, subtasks=2, comments=1, people=1)
    assert result["skipped"] == dict(archived_lists=1, archived_cards=2, labels=0, assignments=0, authors=0)
    export = board_io.export_board(L, result["project"]["id"])
    assert export["format"] == "projects-gtd-board" and export["version"] == 1
    assert export["project"]["notes"] == trello()["desc"]
    assert [c["kind"] for c in export["columns"]] == ["triage", "not_now", "column", "done"]
    card = export["columns"][2]["cards"][0]
    assert card["version"] == card["comments"][0]["version"] == card["subtasks"][0]["version"] == 1
    assert card["due_date"] == "2026-11-12" and card["starts_on"] == "2026-11-10"
    assert card["cover"] == "aqua" and card["position"] == 0
    assert card["label_ids"] == [r["id"] for r in export["labels"]]
    assert [r["color"] for r in export["labels"]] == ["", "red", "aqua"]
    alex = next(p for p in export["people"] if p["name"] == "Alex")
    assert card["assignee_ids"] == [alex["id"]]
    assert [s["title"] for s in card["subtasks"]] == ["First", "Later"]
    assert card["subtasks"][0]["completed_at"] and card["subtasks"][0]["due_on"] == "2026-11-11"
    assert not card["subtasks"][1]["completed_at"]
    assert card["comments"][0]["by"] == alex["id"] and card["comments"][0]["body"] == "Hello"
    assert card["comments"][0]["created_at"].startswith("2025-01-01")
    assert export["columns"][-1]["cards"][0]["completed_at"]
    assert board_io.import_trello(L, trello())["project"]["name"] == "Kitchen (2)"
    with db.transaction() as conn:
        conn.execute("UPDATE cards SET status = 'archived', template = 1 WHERE id = ?", (card["id"],))
        conn.execute(
            "UPDATE recordings SET status = 'archived', assignee_ids = ? WHERE card_id = ?",
            (json.dumps([alex["id"]]), card["id"]),
        )
    archived = board_io.export_board(L, result["project"]["id"])["columns"][2]["cards"][0]
    assert archived["status"] == "archived" and archived["template"] == 1
    assert all(s["status"] == "archived" and s["assignee_ids"] == [alex["id"]] for s in archived["subtasks"])
    assert archived["comments"][0]["status"] == "archived"
    rows = list(csv.reader(io.StringIO(board_io.export_csv(L, result["project"]["id"]))))
    assert rows[0] == [
        "Column",
        "Title",
        "Notes",
        "Labels",
        "Assignees",
        "Start",
        "Due",
        "Completed",
        "On hold",
        "Archived",
        "Subtasks",
        "Comments",
        "Created",
        "Updated",
    ]
    assert [row[0] for row in rows[1:]] == ["Triage", "Not now", "Doing", "Done"]
    assert rows[1][1:] == rows[2][1:] == [""] * (len(rows[0]) - 1)
    assert rows[3][1:7] == ["'=formula", "Notes", "Same, Same, aqua", "Alex", "2026-11-10", "2026-11-12"]
    assert rows[3][9:12] == ["Yes", "[x] First\n[ ] Later", "1"]


@pytest.mark.parametrize("cap", ["cards", "recordings", "boards"])
def test_cap_is_atomic(L, monkeypatch, cap):
    if cap == "recordings":
        monkeypatch.setattr(common, "recording_cap_for", lambda *a: 1)
    else:
        monkeypatch.setattr(common, "board_caps_for", lambda *a: (0, 20) if cap == "boards" else (10, 1))
    with pytest.raises(ValidationError, match="Nothing was changed"):
        board_io.import_trello(L, trello())
    for table in ("boards", "board_columns", "cards", "labels", "recordings", "people", "events"):
        assert db.get_db().execute(f"SELECT COUNT(*) FROM {table} WHERE list_id = ?", (L,)).fetchone()[0] == 0


def test_people_cap_matches_existing_first(L, monkeypatch):
    alex = people.add(L, "Alex")
    monkeypatch.setattr(people, "MAX_PEOPLE", 4)
    data = trello()
    data["members"] += [{"id": "new", "fullName": "New"}]
    data["cards"][0]["idMembers"] = ["m", "new"]
    data["actions"][0]["memberCreator"]["fullName"] = "New"
    result = board_io.import_trello(L, data)
    assert result["imported"]["people"] == 0
    assert result["skipped"]["assignments"] == result["skipped"]["authors"] == 1
    card = board_io.export_board(L, result["project"]["id"])["columns"][2]["cards"][0]
    assert card["assignee_ids"] == [alex["id"]]
    assert people.get(L, card["comments"][0]["by"])["kind"] == "me"


def test_defensive_fields_and_limits(L):
    data = trello()
    data["checklists"] = "bad"
    data["actions"] += [{"type": "commentCard"}, {"type": "commentCard", "data": []}, None]
    data["cards"][0].update(start="2027-01-01", cover=[], idMembers=[{}], idLabels=[[]], name=7)
    data["labels"] += [{"id": f"extra{n}", "name": "Extra"} for n in range(30)]
    result = board_io.import_trello(L, data)
    assert result["imported"]["subtasks"] == 0 and result["skipped"]["labels"] == 3
    card = board_io.export_board(L, result["project"]["id"])["columns"][2]["cards"][0]
    assert card["starts_on"] is None and card["title"] == "Untitled" and card["cover"] == ""
    assert board_io._day("2026-02-30") is None
    data["lists"] = [{"id": str(n), "name": "Work"} for n in range(common.MAX_COLUMNS)]
    with pytest.raises(ValidationError, match="Archive lists in Trello"):
        board_io.import_trello(L, data)
    assert len(boards.list_boards(L)) == 1


@pytest.mark.parametrize("value", [[], {}, None, {"lists": [], "cards": "bad"}])
def test_bad_shape(L, value):
    with pytest.raises(ValidationError, match="Trello board export"):
        board_io.import_trello(L, value)


@pytest.mark.parametrize(
    "field,row",
    [
        ("cards", missing)
        for missing in [
            None,
            [],
            42,
            {"id": [], "idList": {}},
            {"idList": "work"},
            {"id": "missing"},
            {"id": "wrong", "idList": "unknown"},
            {"id": "a", "idList": "work"},
        ]
    ]
    + [("lists", {}), ("lists", {"id": "work"}), ("lists", None)],
)
def test_invalid_row_refuses_whole_board(L, field, row):
    data = trello()
    data[field].append(row)
    before = db.get_db().total_changes
    with pytest.raises(ValidationError, match="Trello board export"):
        board_io.import_trello(L, data)
    assert db.get_db().total_changes == before


def test_column_limit_before_unique_names(L, monkeypatch):
    def unexpected(*args):
        pytest.fail("generated names before checking the column limit")

    monkeypatch.setattr(board_io, "_free_name", unexpected)
    lists = [{"id": str(i), "name": "Same"} for i in range(common.MAX_COLUMNS - 2)]
    with pytest.raises(ValidationError, match="Archive lists"):
        board_io.import_trello(L, {"lists": lists, "cards": []})
    assert not boards.list_boards(L)


def test_fixed_and_duplicate_work_columns_keep_their_cards(L):
    data = {
        "lists": [{"id": str(i), "name": name} for i, name in enumerate(["Work", "Not now", "Work", "Triage", "Done"])],
        "cards": [{"id": str(i), "idList": str(i), "name": str(i)} for i in range(5)],
    }
    result = board_io.import_trello(L, data)
    export = board_io.export_board(L, result["project"]["id"])
    assert [(c["name"], c["cards"][0]["title"]) for c in export["columns"]] == [
        ("Triage", "3"),
        ("Not now", "1"),
        ("Work", "0"),
        ("Work (2)", "2"),
        ("Done", "4"),
    ]


def test_empty_board(L):
    result = board_io.import_trello(L, {"lists": [], "cards": []})
    export = board_io.export_board(L, result["project"]["id"])
    assert [col["kind"] for col in export["columns"]] == ["triage", "not_now", "done"]


def test_column_names_dates_and_empty_board(L):
    data = {
        "lists": [
            {"id": str(n), "name": name, "pos": n}
            for n, name in enumerate(["Done", "done", "Triage", "TRIAGE", "not_now", "Work", "work"])
        ],
        "cards": [],
    }
    result = board_io.import_trello(L, data)
    export = board_io.export_board(L, result["project"]["id"])
    assert result["project"]["name"] == "Trello board"
    assert [c["name"] for c in export["columns"]] == [
        "Triage",
        "Not now",
        "done (2)",
        "TRIAGE (2)",
        "not_now (2)",
        "Work",
        "work (2)",
        "Done",
    ]
    assert board_io._date("bad", "now") == "now"
    assert board_io._trello_color("black_dark") == "gray"


def test_http(new_list):
    made = new_list()
    c, api = made["client"], made["api"]
    response = c.post(f"{api}/boards/import/trello", json=trello())
    assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
    board_id = response.json()["project"]["id"]
    for format in ("csv", "json"):
        res = c.get(f"{api}/boards/{board_id}/export?format={format}")
        assert res.status_code == 200 and res.headers["cache-control"] == "no-store"
        assert res.headers["content-type"].startswith("text/csv" if format == "csv" else "application/json")
        assert res.headers["content-disposition"] == f'attachment; filename="project-{board_id}.{format}"'
    deep = b'{"lists":[],"cards":[],"extra":' + b"[" * 10000 + b"]" * 10000 + b"}"
    invalid_text = rb'{"lists":[],"cards":[],"name":"\ud800"}'
    for body in (invalid_text, deep, b"invalid", b"[]", b'{"lists": []}'):
        res = c.post(f"{api}/boards/import/trello", content=body)
        assert res.status_code == 400 and res.headers["cache-control"] == "no-store"
        assert res.json()["detail"] == board_io.BAD_EXPORT
    assert len(c.get(f"{api}/boards").json()["boards"]) == 1
    assert (
        c.post(f"{api}/boards/import/trello", content=b"{}", headers={"content-length": "5242881"}).status_code == 413
    )
    for headers in ({}, {"content-length": "0"}):
        res = c.post(f"{api}/boards/import/trello", content=b" " * (5 * 1024 * 1024 + 1), headers=headers)
        assert res.status_code == 413 and res.headers["cache-control"] == "no-store"
    assert c.get(f"{api}/boards/{board_id}/export?format=bad").status_code == 400
    other = new_list()
    res = other["client"].get(f"{api}/boards/{board_id}/export")
    assert res.status_code == 404 and res.headers["cache-control"] == "no-store"
    assert c.post(f"{api}/boards/import/trello", json=trello(), headers={"X-List": "0"}).status_code == 409
    assert (
        c.post(f"{api}/boards/import/trello", json=trello(), headers={"Sec-Fetch-Site": "cross-site"}).status_code
        == 403
    )


@pytest.mark.parametrize("prefix", ["=", "+", "-", "@", "\t", "\r", "\n"])
def test_csv_protects_every_text_cell(L, prefix):
    result = board_io.import_trello(L, trello())
    board_id = result["project"]["id"]
    with db.transaction() as conn:
        for table, field in (("cards", "title"), ("cards", "notes"), ("board_columns", "name"), ("labels", "name")):
            conn.execute(f"UPDATE {table} SET {field} = ? WHERE board_id = ?", (prefix + "formula", board_id))
        conn.execute("UPDATE people SET name = ? WHERE list_id = ? AND kind = 'person'", (prefix + "person", L))
    rows = list(csv.reader(io.StringIO(board_io.export_csv(L, board_id))))
    assert rows[1][0].startswith("'" + prefix)
    row = rows[3]
    assert all(value.startswith("'" + prefix) for value in row[:5])


def test_archived_columns_and_labels_and_read_only_export(L):
    result = board_io.import_trello(L, trello())
    board_id = result["project"]["id"]
    with db.transaction() as conn:
        conn.execute("UPDATE board_columns SET status = 'archived' WHERE board_id = ? AND kind = 'column'", (board_id,))
        conn.execute("UPDATE labels SET status = 'archived' WHERE board_id = ?", (board_id,))
    conn = db.get_db()
    before = conn.total_changes
    exported = board_io.export_board(L, board_id)
    board_io.export_csv(L, board_id)
    assert conn.total_changes == before
    assert exported["columns"][-1]["status"] == "archived"
    assert exported["columns"][-1]["cards"][0]["title"] == "=formula"
    assert all(label["status"] == "archived" for label in exported["labels"])


def test_text_limits_comment_order_and_assignee_limit(L, monkeypatch):
    data = trello()
    data["name"] = "n" * 600
    data["desc"] = "d" * (common.MAX_TEXT_CHARS + 1)
    data["members"] += [{"id": "second", "username": "Second"}]
    data["cards"][0]["idMembers"] = ["m", "second"]
    data["actions"] += [
        dict(data["actions"][0], date="2020-01-01T00:00:00Z", data={"card": {"id": "a"}, "text": "Older"})
    ]
    monkeypatch.setattr(board_io.recordings, "MAX_ASSIGNEES", 1)
    result = board_io.import_trello(L, data)
    assert len(result["project"]["name"]) == 500
    assert result["skipped"]["assignments"] == 1
    export = board_io.export_board(L, result["project"]["id"])
    assert len(export["project"]["notes"]) == common.MAX_TEXT_CHARS
    assert [c["body"] for c in export["columns"][2]["cards"][0]["comments"]] == ["Older", "Hello"]
    second = board_io.import_trello(L, data)
    assert len(second["project"]["name"]) == 500 and second["project"]["name"].endswith(" (2)")


def test_export_reads_one_snapshot(L, monkeypatch):
    board_id = board_io.import_trello(L, trello())["project"]["id"]
    pick, moved = board_io._pick, []

    def move_once(row, fields):
        if "title" in fields and not moved:  # the first card read: Triage is already done
            moved.append(1)
            with db.transaction() as conn:
                triage = conn.execute(
                    "SELECT id FROM board_columns WHERE board_id = ? AND kind = 'triage'", (board_id,)
                ).fetchone()[0]
                conn.execute("UPDATE cards SET column_id = ? WHERE title = 'Finished'", (triage,))
        return pick(row, fields)

    monkeypatch.setattr(board_io, "_pick", move_once)
    columns = board_io.export_board(L, board_id)["columns"]
    assert moved and [c["title"] for col in columns for c in col["cards"]].count("Finished") == 1


def test_archived_namesake_takes_no_assignment(L):
    alex = people.add(L, "Alex")
    people.update(L, alex["id"], dict(status="archived"))
    result = board_io.import_trello(L, trello())
    assert result["imported"]["people"] == 0 and result["skipped"]["assignments"] == 1
    card = board_io.export_board(L, result["project"]["id"])["columns"][2]["cards"][0]
    assert card["assignee_ids"] == [] and card["comments"][0]["by"] == alex["id"]
