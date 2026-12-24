"""Named card checklists keep flat subtasks compatible."""

import pytest

from backend import boards, common, db, recordings, reports, schedules, templates
from backend.common import ValidationError


@pytest.fixture()
def card(L):
    board = boards.create_board(L, "Kitchen")
    return boards.create_card(L, board["id"], "Paint")


def checklist(L, card, title="Preparation"):
    return recordings.create(L, None, "checklist", {"title": title}, card_id=card["id"])


def step(L, parent):
    return recordings.create(L, None, "step", {"title": "Sand"}, parent_id=parent["id"])


def test_lists_positions_thread_and_counts(L, card):
    first = checklist(L, card)
    a = step(L, first)
    flat = recordings.create(L, None, "step", {"title": "Flat"}, card_id=card["id"])
    second = checklist(L, card, "Finish")
    b = step(L, second)
    c = step(L, first)
    assert [first["position"], second["position"]] == [0, 1]
    assert [a["position"], b["position"], c["position"], flat["position"]] == [0, 0, 1, 0]
    assert (a["card_id"], a["parent_id"]) == (card["id"], first["id"])
    assert flat["parent_id"] is None
    thread = recordings.card_thread(L, card["id"])
    assert [x["id"] for x in thread["checklists"]] == [first["id"], second["id"]]
    assert {x["id"] for x in thread["subtasks"]} == {a["id"], b["id"], c["id"], flat["id"]}
    recordings.complete(L, a["id"])
    shaped = boards.get_card(L, card["id"], thread=True)
    assert (shaped["steps_count"], shaped["steps_done"]) == (4, 1)
    assert shaped["checklists"] == [
        {"id": first["id"], "title": "Preparation"},
        {"id": second["id"], "title": "Finish"},
    ]
    assert {x["id"]: x["checklist_id"] for x in shaped["subtasks"]}[a["id"]] == first["id"]
    recordings.update(L, first["id"], {"title": "Prepare"})
    assert recordings.card_checklists(L, card["id"])[0]["title"] == "Prepare"


def test_archive_restore_counts_reports_and_all_done(L, card, monkeypatch):
    group = checklist(L, card)
    hidden = step(L, group)
    flat = recordings.create(L, None, "step", {"title": "Flat"}, card_id=card["id"])
    fired = []
    monkeypatch.setattr(boards, "_fire", lambda *args: fired.append(args))
    recordings.complete(L, flat["id"])
    assert not fired
    recordings.update(L, group["id"], {"status": "archived"})
    assert not recordings.card_thread(L, card["id"])["checklists"]
    assert [s["id"] for s in recordings.card_steps(L, card["id"])] == [flat["id"]]
    assert boards.get_card(L, card["id"])["steps_count"] == 1
    assert hidden["id"] not in [
        i["id"] for i in reports.everything(L, "tasks", subtasks=True)["items"] if i["type"] == "step"
    ]
    with pytest.raises(ValidationError, match="Restore"):
        step(L, group)
    recordings.complete(L, flat["id"], False)
    recordings.complete(L, flat["id"])
    assert fired[-1][2] == "subtasks_done"
    recordings.update(L, group["id"], {"status": "active"})
    assert boards.get_card(L, card["id"])["steps_count"] == 2
    assert hidden["id"] in [
        i["id"] for i in reports.everything(L, "tasks", subtasks=True)["items"] if i["type"] == "step"
    ]
    assert len(recordings.card_steps(L, card["id"])) == 2


def test_invalid_parents_and_moves(L, card):
    with pytest.raises(ValidationError, match="goes on a card"):
        recordings.create(L, card["board_id"], "checklist", {"title": "No card"})
    group = checklist(L, card)
    with pytest.raises(ValidationError, match="can't take comments"):
        recordings.create(L, None, "comment", {"body": "Hello"}, parent_id=group["id"])
    with pytest.raises(ValidationError, match="boosted"):
        recordings.boost(L, "Hi", rec_id=group["id"])
    todo = recordings.create(L, card["board_id"], "todo", {"title": "Loose"})
    subtask = step(L, todo)
    with pytest.raises(ValidationError, match="Add it to the checklist"):
        recordings.move(L, subtask["id"], parent_id=group["id"])
    boards.update_card(L, card["id"], {"status": "archived"})
    with pytest.raises(ValidationError, match="That card is archived"):
        step(L, group)


@pytest.mark.parametrize("repeat", [False, True])
def test_copy_preserves_groups_and_ignores_archived_at_cap(L, card, monkeypatch, repeat):
    group = checklist(L, card)
    a = step(L, group)
    recordings.complete(L, a["id"])
    recordings.create(L, None, "step", {"title": "Flat"}, card_id=card["id"])
    archived = checklist(L, card, "Archived")
    for _ in range(3):
        step(L, archived)
    recordings.update(L, archived["id"], {"status": "archived"})
    count = db.get_db().execute("SELECT COUNT(*) FROM recordings WHERE list_id = ?", (L,)).fetchone()[0]
    monkeypatch.setattr(common, "recording_cap_for", lambda *args: count + 2)
    with pytest.raises(ValidationError, match="holds"):
        boards.copy_card(L, card["id"])
    monkeypatch.setattr(common, "recording_cap_for", lambda *args: count + 3)
    if repeat:
        boards.update_card(L, card["id"], {"repeat": "every_week", "due_date": "2026-11-11"})
        boards.update_card(L, card["id"], {"completed": True})
        new_id = db.get_db().execute("SELECT MAX(id) FROM cards WHERE list_id = ?", (L,)).fetchone()[0]
    else:
        new_id = boards.copy_card(L, card["id"])["id"]
    thread = recordings.card_thread(L, new_id)
    assert len(thread["checklists"]) == 1
    new_group = thread["checklists"][0]
    assert new_group["id"] != group["id"]
    assert new_group["title"] == group["title"]
    assert {(s["title"], s["parent_id"]) for s in thread["subtasks"]} == {("Sand", new_group["id"]), ("Flat", None)}
    assert all(s["card_id"] == new_id and not s["completed"] for s in thread["subtasks"])


def test_project_template_copies_named_checklists(L, card):
    group = checklist(L, card)
    step(L, group)
    boards.update_board(L, card["board_id"], {"template": True})
    project = templates.make_project(L, card["board_id"], "New kitchen")
    cards = [c for column in boards.get_board(L, project["id"])["columns"] for c in column["cards"]]
    assert len(cards) == 1
    thread = recordings.card_thread(L, cards[0]["id"])
    assert thread["checklists"][0]["title"] == group["title"]
    assert thread["subtasks"][0]["parent_id"] == thread["checklists"][0]["id"]
    assert thread["subtasks"][0]["card_id"] == cards[0]["id"]


def test_everything_keeps_comments_on_archived_items(L, card):
    message = recordings.create(L, card["board_id"], "message", {"title": "Plan", "body": "Hi"})
    said = recordings.comment(L, "Noted", rec_id=message["id"])
    recordings.update(L, message["id"], {"status": "archived"})
    assert said["id"] in [i["id"] for i in reports.everything(L, "comments")["items"]]


def test_a_step_in_an_archived_checklist_cannot_be_completed(L, card, monkeypatch):
    group = checklist(L, card)
    hidden = step(L, group)
    flat = recordings.create(L, None, "step", {"title": "Flat"}, card_id=card["id"])
    recordings.complete(L, flat["id"])
    recordings.update(L, group["id"], {"status": "archived"})
    fired = []
    monkeypatch.setattr(boards, "_fire", lambda *args: fired.append(args))
    with pytest.raises(ValidationError, match="Restore"):
        recordings.complete(L, hidden["id"])
    assert not fired


def test_template_cap_ignores_an_archived_checklists_steps(L, card, monkeypatch):
    group = checklist(L, card)
    step(L, group)
    archived = checklist(L, card, "Archived")
    for _ in range(3):
        step(L, archived)
    recordings.update(L, archived["id"], {"status": "archived"})
    boards.update_board(L, card["board_id"], {"template": True})
    count = db.get_db().execute("SELECT COUNT(*) FROM recordings WHERE list_id = ?", (L,)).fetchone()[0]
    monkeypatch.setattr(common, "recording_cap_for", lambda *args: count + 2)
    project = templates.make_project(L, card["board_id"], "Near the cap")
    cards = [c for column in boards.get_board(L, project["id"])["columns"] for c in column["cards"]]
    assert len(recordings.card_thread(L, cards[0]["id"])["subtasks"]) == 1


def test_template_cap_ignores_an_archived_cards_checklists(L, card, monkeypatch):
    shelved = boards.create_card(L, card["board_id"], "Shelved")
    group = checklist(L, shelved)
    for _ in range(3):
        step(L, group)
    boards.update_card(L, shelved["id"], {"status": "archived"})
    boards.update_board(L, card["board_id"], {"template": True})
    count = db.get_db().execute("SELECT COUNT(*) FROM recordings WHERE list_id = ?", (L,)).fetchone()[0]
    monkeypatch.setattr(common, "recording_cap_for", lambda *args: count + 1)
    project = templates.make_project(L, card["board_id"], "Near the cap")
    cards = [c for column in boards.get_board(L, project["id"])["columns"] for c in column["cards"]]
    assert [c["title"] for c in cards] == ["Paint"]


def test_an_archived_checklists_page_still_lists_its_subtasks(L, card):
    group = checklist(L, card)
    hidden = step(L, group)
    recordings.update(L, group["id"], {"status": "archived"})
    page = recordings.thread(L, group["id"])
    assert page["recording"]["status"] == "archived"
    assert [k["id"] for k in page["children"]] == [hidden["id"]]


def test_archiving_a_todo_keeps_its_steps_in_lists_and_everything(L, card):
    todo = recordings.create(L, card["board_id"], "todo", {"title": "Loose"})
    subtask = step(L, todo)
    recordings.update(L, todo["id"], {"status": "archived"})
    assert [s["id"] for s in recordings.list_items(L, card["board_id"], "step")] == [subtask["id"]]
    assert subtask["id"] in [s["id"] for s in reports.everything(L, "tasks", subtasks=True)["items"]]


def test_calendar_follows_checklist_archive_and_restore(L, card):
    group = checklist(L, card)
    task = step(L, group)
    recordings.update(L, task["id"], {"due_on": "2026-11-11"})

    def due():
        return [s["id"] for s in schedules.calendar(L, "2026-11-01", "2026-11-30")["due"]]

    assert due() == [task["id"]]
    recordings.update(L, group["id"], {"status": "archived"})
    assert due() == []
    recordings.update(L, group["id"], {"status": "active"})
    assert due() == [task["id"]]
