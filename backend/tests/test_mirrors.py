"""Mirrored cards: placements of one card, lifecycle, caps, automation and restore."""

import pytest

from backend import apps, automation, backup, board_io, board_links, boards, common, db, lists, recordings, templates
from backend.common import NotFoundError, ValidationError
from scripts import restore_list


@pytest.fixture()
def B(L) -> int:
    return boards.create_board(L, "Kitchen")["id"]


def column(L, board, kind="triage"):
    return next(c for c in boards.get_board(L, board)["columns"] if c["kind"] == kind)


def placement(L, B, kind="triage"):
    shop = boards.create_board(L, "Shop")["id"]
    card = boards.create_card(L, B, "Order tile")
    col = column(L, shop, kind)
    boards.mirror_card(L, card["id"], shop, col["id"])
    return card, shop, col


def test_a_mirror_shows_the_one_card_on_another_board(L, B, freeze):
    freeze("2026-11-10T10:00:00")
    shop = boards.create_board(L, "Shop")["id"]
    card = boards.create_card(L, B, "Order tile", notes="x" * 300)
    before = next(b for b in boards.list_boards(L) if b["id"] == shop)
    freeze("2026-11-10T11:00:00")
    out = boards.mirror_card(L, card["id"], shop)
    triage = column(L, shop)
    assert triage["cards"] == []
    [mirror] = triage["mirrors"]
    assert (mirror["id"], mirror["board_name"]) == (card["id"], "Kitchen")
    assert out["mirrors"] == [
        {
            "project_id": shop,
            "project_name": "Shop",
            "column_id": triage["id"],
            "column_name": "Triage",
        }
    ]
    assert out["version"] == card["version"]
    assert db.get_db().execute("SELECT COUNT(*) FROM cards").fetchone()[0] == 1
    after = next(b for b in boards.list_boards(L) if b["id"] == shop)
    assert after["cards"] == before["cards"] == 0
    assert after["columns"] == before["columns"]
    for board in (B, shop):
        assert boards.get_board(L, board)["updated_at"] == common.now_iso()
    event = recordings.activity(L, board_id=B)["events"][0]
    assert (event["action"], event["detail"]) == ("mirrored", "Triage in Shop")
    boards.update_card(L, card["id"], {"title": "Order blue tile"})
    assert column(L, shop)["mirrors"][0]["title"] == "Order blue tile"
    snippet = boards.get_board(L, shop, snippets=True)["columns"][0]["mirrors"][0]
    assert snippet["notes"] == "x" * boards.SNIPPET_CHARS + "…" and snippet["notes_cut"]


def test_what_a_mirror_refuses(L, B):
    card = boards.create_card(L, B, "Tile")
    shop = boards.create_board(L, "Shop")["id"]
    third = boards.create_board(L, "Third")["id"]
    with pytest.raises(ValidationError, match="another project"):
        boards.mirror_card(L, card["id"], B)
    with pytest.raises(ValidationError, match="can't sit in Done"):
        boards.mirror_card(L, card["id"], shop, "done")
    with pytest.raises(ValidationError, match="id or name"):
        boards.mirror_card(L, card["id"], True)
    with pytest.raises(NotFoundError, match="Column not found"):
        boards.mirror_card(L, card["id"], shop, column(L, third)["id"])
    with pytest.raises(NotFoundError, match="no mirror"):
        boards.mirror_card(L, card["id"], shop, remove=True)
    boards.update_card(L, card["id"], {"status": "archived"})
    with pytest.raises(ValidationError, match="card is archived"):
        boards.mirror_card(L, card["id"], shop)
    boards.update_card(L, card["id"], {"status": "active"})
    boards.update_board(L, shop, {"status": "archived"})
    with pytest.raises(ValidationError, match="project is archived"):
        boards.mirror_card(L, card["id"], shop)
    other = lists.create_list("UTC")["list_id"]
    theirs = boards.create_board(other, "Private")["id"]
    their_card = boards.create_card(other, theirs, "Private")
    with pytest.raises(NotFoundError):
        boards.mirror_card(L, their_card["id"], third)
    with pytest.raises(NotFoundError):
        boards.mirror_card(L, card["id"], theirs)
    # A card of an archived project: its mirror would never show, so none is made.
    boards.update_board(L, B, {"status": "archived"})
    with pytest.raises(ValidationError, match="card's project is archived"):
        boards.mirror_card(L, card["id"], third)
    assert db.get_db().execute("SELECT COUNT(*) FROM card_mirrors").fetchone()[0] == 0


def test_mirroring_again_moves_it_and_removing_archives_it(L, B, freeze):
    freeze("2026-11-10T10:00:00")
    card, shop, _ = placement(L, B)
    older = boards.create_card(L, B, "Older placement")
    work = column(L, shop, "column")
    boards.mirror_card(L, older["id"], shop, work["id"])
    freeze("2026-11-10T11:00:00")
    moved = boards.mirror_card(L, card["id"], shop, work["id"])
    assert moved["version"] == card["version"]
    assert [c["id"] for c in column(L, shop, "column")["mirrors"]] == [older["id"], card["id"]]
    assert db.get_db().execute("SELECT COUNT(*) FROM card_mirrors WHERE card_id = ?", (card["id"],)).fetchone()[0] == 1
    assert len([e for e in recordings.activity(L, board_id=B)["events"] if e["action"] == "mirrored"]) == 2
    removed = boards.mirror_card(L, card["id"], shop, remove=True)
    assert removed["mirrors"] == []
    assert [c["id"] for c in column(L, shop, "column")["mirrors"]] == [older["id"]]
    event = recordings.activity(L, board_id=B)["events"][0]
    assert (event["action"], event["detail"], event["verb"]) == ("unmirrored", "Shop", "removed the mirror of")
    assert (
        db.get_db().execute("SELECT status FROM card_mirrors WHERE card_id = ?", (card["id"],)).fetchone()[0]
        == "archived"
    )
    restored = boards.mirror_card(L, card["id"], shop)
    assert restored["mirrors"][0]["column_name"] == "Triage"
    assert column(L, shop)["mirrors"][0]["id"] == card["id"]
    # Omitted column also resets an already-active placement to Triage.
    boards.mirror_card(L, card["id"], shop, work["id"])
    assert boards.mirror_card(L, card["id"], shop)["mirrors"][0]["column_name"] == "Triage"


def test_an_archived_card_hides_its_mirrors_until_restored(L, B):
    card, shop, _ = placement(L, B)
    boards.update_card(L, card["id"], {"status": "archived"})
    assert column(L, shop)["mirrors"] == []
    assert db.get_db().execute("SELECT status FROM card_mirrors").fetchone()[0] == "active"
    boards.update_card(L, card["id"], {"status": "active"})
    assert column(L, shop)["mirrors"][0]["id"] == card["id"]
    boards.update_card(L, card["id"], {"status": "archived"})
    assert boards.mirror_card(L, card["id"], shop, remove=True)["status"] == "archived"


def test_a_finished_card_stays_mirrored_and_shows_completed(L, B):
    card, shop, col = placement(L, B, "column")
    boards.move_card(L, card["id"], "done")
    [mirror] = column(L, shop, "column")["mirrors"]
    assert mirror["completed"] is True
    assert mirror["column_name"] == "Done"
    assert boards.get_card(L, card["id"])["mirrors"][0]["column_id"] == col["id"]


def test_an_archived_project_hides_mirrors_from_and_onto_it(L, B):
    card, shop, _ = placement(L, B)
    boards.update_board(L, B, {"status": "archived"})
    assert column(L, shop)["mirrors"] == []
    boards.update_board(L, B, {"status": "active"})
    assert column(L, shop)["mirrors"][0]["id"] == card["id"]
    boards.update_board(L, shop, {"status": "archived"})
    assert boards.get_card(L, card["id"])["mirrors"] == []
    boards.update_board(L, shop, {"status": "active"})
    assert boards.get_card(L, card["id"])["mirrors"][0]["project_id"] == shop


def test_moving_the_card_onto_its_mirrors_board_ends_the_mirror(L, B):
    card, shop, _ = placement(L, B)
    boards.move_card(L, card["id"], "triage", board=shop)
    triage = column(L, shop)
    assert [c["id"] for c in triage["cards"]] == [card["id"]]
    assert triage["mirrors"] == []
    assert db.get_db().execute("SELECT status FROM card_mirrors").fetchone()[0] == "archived"
    boards.move_card(L, card["id"], "triage", board=B)
    assert column(L, shop)["mirrors"] == []


def test_a_column_with_a_mirror_cannot_be_archived(L, B):
    card, shop, work = placement(L, B, "column")
    with pytest.raises(ValidationError, match="mirrored cards"):
        boards.update_column(L, work["id"], {"status": "archived"})
    boards.update_card(L, card["id"], {"status": "archived"})
    boards.update_column(L, work["id"], {"status": "archived"})
    boards.update_card(L, card["id"], {"status": "active"})
    assert all(c["mirrors"] == [] for c in boards.get_board(L, shop)["columns"])
    assert boards.get_card(L, card["id"])["mirrors"] == []
    boards.mirror_card(L, card["id"], shop)
    assert column(L, shop)["mirrors"][0]["id"] == card["id"]


def test_column_wide_actions_leave_mirrors_alone(L, B):
    card, shop, work = placement(L, B, "column")
    own = boards.create_card(L, shop, "Own", column=work["id"])
    boards.move_all_cards(L, work["id"], column(L, shop)["id"])
    assert boards.get_card(L, own["id"])["column_kind"] == "triage"
    boards.sort_column(L, work["id"], "title")
    boards.archive_all_cards(L, work["id"])
    rule = automation.create_rule(L, shop, "board_button", "Clear", {"column": work["id"]}, [{"do": "archive"}])
    assert automation.press(L, rule["id"])["cards"] == 0
    assert column(L, shop, "column")["mirrors"][0]["id"] == card["id"]
    assert boards.get_card(L, card["id"])["status"] == "active"


def test_mirrors_fire_no_rules_and_card_edits_fire_only_home_rules(L, B):
    shop = boards.create_board(L, "Shop")["id"]
    work = column(L, shop, "column")
    card = boards.create_card(L, B, "Tile")
    for trigger in ({"on": "card_added"}, {"on": "card_moved", "column": work["id"]}, {"on": "card_completed"}):
        automation.create_rule(L, shop, "rule", "", trigger, [{"do": "comment", "text": "Shop"}])
    automation.create_rule(L, B, "rule", "", {"on": "card_completed"}, [{"do": "comment", "text": "Kitchen"}])
    boards.mirror_card(L, card["id"], shop)
    boards.mirror_card(L, card["id"], shop, work["id"])
    boards.mirror_card(L, card["id"], shop, remove=True)
    assert recordings.comments(L, card_id=card["id"]) == []
    boards.mirror_card(L, card["id"], shop)
    boards.update_card(L, card["id"], {"completed": True})
    assert [c["body"] for c in recordings.comments(L, card_id=card["id"])] == ["Kitchen"]


def test_a_mirror_never_counts_as_a_card(L, B, monkeypatch):
    card = boards.create_card(L, B, "Tile")
    shop = boards.create_board(L, "Shop")["id"]
    monkeypatch.setattr(common, "board_caps_for", lambda verified, hosted, plan=None: (10, 1))
    boards.mirror_card(L, card["id"], shop)
    with pytest.raises(ValidationError, match="holds"):
        boards.create_card(L, shop, "Too many")
    assert db.get_db().execute("SELECT COUNT(*) FROM cards").fetchone()[0] == 1


def test_copies_and_templates_carry_no_mirrors(L, B):
    card, shop, _ = placement(L, B)
    copied = boards.copy_card(L, card["id"])
    assert copied["mirrors"] == []
    boards.update_board(L, B, {"template": True})
    made = templates.make_project(L, B, "New kitchen")
    assert all(c["mirrors"] == [] for col in boards.get_board(L, made["id"])["columns"] for c in col["cards"])
    assert db.get_db().execute("SELECT COUNT(*) FROM card_mirrors").fetchone()[0] == 1
    # A repeating card's next occurrence is a new card, with no placements.
    boards.update_card(L, card["id"], {"repeat": "every_day"})
    boards.move_card(L, card["id"], "done")
    [next_card] = [c for c in column(L, B)["cards"] if c["id"] not in (card["id"], copied["id"])]
    assert next_card["mirrors"] == []
    assert len(column(L, shop)["mirrors"]) == 1


def test_the_mirror_route(new_list):
    made = new_list()
    c, api, L = made["client"], made["api"], made["list_id"]
    home = boards.create_board(L, "Kitchen")["id"]
    shop = boards.create_board(L, "Shop")["id"]
    card = boards.create_card(L, home, "Tile")
    url = f"{api}/cards/{card['id']}/mirror"
    out = c.post(url, json={"project_id": shop})
    assert out.status_code == 200 and out.json()["mirrors"][0]["project_id"] == shop
    assert out.headers["Cache-Control"] == "no-store"
    assert c.get(f"{api}/boards/{shop}").json()["columns"][0]["mirrors"][0]["id"] == card["id"]
    out = c.post(url, json={"project_id": shop, "remove": True})
    assert out.status_code == 200 and out.json()["mirrors"] == []
    assert c.post(url, json={"project_id": home}).status_code == 400
    assert c.post(f"{api}/cards/999999/mirror", json={"project_id": shop}).status_code == 404
    assert c.post(url, json={"project_id": shop}, headers={"X-List": "999999"}).status_code == 409
    assert c.post(url, json={"project_id": shop}, headers={"Sec-Fetch-Site": "cross-site"}).status_code == 403


def test_a_list_with_mirrors_restores_and_registers(L, B):
    tables = apps.content_tables()
    assert tables.index("card_mirrors") < tables.index("cards")
    card, shop, _ = placement(L, B)
    snapshot = backup.snapshot()
    assert snapshot is not None
    boards.mirror_card(L, card["id"], shop, remove=True)
    db.close_db()
    copied = restore_list.restore(snapshot, L, db.db_path())
    db.init_db()
    assert copied["card_mirrors"] == 1
    assert column(L, shop)["mirrors"][0]["id"] == card["id"]
    assert db.get_db().execute("PRAGMA foreign_key_check").fetchall() == []


def test_public_links_only_reach_the_home_boards_cards(L, B):
    shop = boards.create_board(L, "Shop")["id"]
    card = boards.create_card(L, B, "Order tile")
    home_link = board_links.link(L, B, "rotate")["url"].rsplit("/", 1)[1]
    shop_link = board_links.link(L, shop, "rotate")["url"].rsplit("/", 1)[1]
    before = board_links.read(home_link)
    assert [c["id"] for c in before["cards"]] == [card["id"]]
    mirrored = boards.mirror_card(L, card["id"], shop)
    assert board_links.read(home_link) == before
    public = board_links.read(shop_link)
    assert public["cards"] == [] and card["title"] not in str(public)
    with pytest.raises(NotFoundError, match="not on this board"):
        board_links.done(shop_link, card["id"])
    assert boards.get_card(L, card["id"]) == mirrored


def test_todo_shows_one_assignment_and_every_mirror_follows_the_card(L, B):
    card = boards.create_card(L, B, "Order tile", assignee_ids=["me"])
    for project in ("Shop", "Garage"):
        boards.create_board(L, project)
        boards.mirror_card(L, card["id"], project)
    boards.update_card(L, card["id"], {"title": "Order blue tile", "due_date": "2027-01-15"})
    [assigned] = boards.assigned_cards(L)
    assert (assigned["id"], assigned["board_id"], assigned["board_name"]) == (card["id"], B, "Kitchen")
    assert [m["project_name"] for m in assigned["mirrors"]] == ["Garage", "Shop"]
    boards.move_card(L, assigned["id"], "done", version=assigned["version"])
    assert boards.assigned_cards(L) == []
    for project in ("Shop", "Garage"):
        [mirror] = column(L, project)["mirrors"]
        assert (mirror["title"], mirror["due_date"], mirror["completed"]) == ("Order blue tile", "2027-01-15", True)


def test_downloads_and_projects_from_templates_include_only_own_cards(L, B):
    card, shop, _ = placement(L, B)
    own = boards.create_card(L, shop, "Order grout")
    download = board_io.export_board(L, shop)
    assert [c["id"] for col in download["columns"] for c in col["cards"]] == [own["id"]]
    assert card["title"] not in str(download)
    assert card["title"] not in board_io.export_csv(L, shop)
    [exported] = [c for col in board_io.export_board(L, B)["columns"] for c in col["cards"]]
    assert exported["id"] == card["id"] and "mirrors" not in exported
    boards.update_board(L, shop, {"template": True})
    made = templates.make_project(L, shop, "New shop")
    columns = boards.get_board(L, made["id"])["columns"]
    assert [c["title"] for col in columns for c in col["cards"]] == [own["title"]]
    assert not any(col["mirrors"] for col in columns)


def test_rollback_can_remove_board_rows_without_knowing_about_mirrors(L, B):
    placement(L, B)
    with db.transaction() as conn:
        # Earlier versions already clear the activity trail before the boards it references.
        conn.execute("DELETE FROM events WHERE list_id = ?", (L,))
        assert conn.execute("SELECT COUNT(*) FROM card_mirrors WHERE list_id = ?", (L,)).fetchone()[0] == 1
        for table in ("cards", "board_columns", "boards"):
            conn.execute(f"DELETE FROM {table} WHERE list_id = ?", (L,))
        assert conn.execute("SELECT COUNT(*) FROM card_mirrors WHERE list_id = ?", (L,)).fetchone()[0] == 0
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
