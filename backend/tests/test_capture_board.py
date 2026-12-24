"""A project's capture link: the write-only capture link with `board` drops a
card into that project's Triage, reads nothing back, and an unknown project is a 404
that is never charged to the wrong-token bucket (a valid token is always served)."""

import pytest

from backend import boards, db, lists, ratelimit
from backend.ratelimit import IPRateLimiter
from backend.tests import test_pages
from backend.tests.conftest import turn_on

built = test_pages.built  # the stand-in build the page test needs


@pytest.fixture()
def made(new_list):
    m = new_list()
    turn_on(m["list_id"], "projects")
    m["board"] = boards.create_board(m["list_id"], "Kitchen")
    return m


def _refused_as_missing(res) -> None:
    """Every refusal of a project answers the same, so the link never learns it exists."""
    assert (res.status_code, res.json()) == (404, {"detail": "Project not found"})
    assert "www-authenticate" not in res.headers


def _post(client, made, **body):
    return client.post(f"/api/c/{made['capture_token']}", json={"text": "fix the mixer", **body})


def test_a_capture_with_a_board_lands_in_its_triage_as_the_capture_link(client, made):
    res = _post(client, made, board=made["board"]["id"])
    assert res.status_code == 200
    body = res.json()
    assert set(body) == {"ok", "id"}  # write-only: nothing read back
    card = boards.get_card(made["list_id"], body["id"])
    triage = next(c for c in made["board"]["columns"] if c["kind"] == "triage")
    assert (card["title"], card["column_id"], card["board_id"]) == ("fix the mixer", triage["id"], made["board"]["id"])
    assert (card["source"], card["source_client"]) == ("agent", boards.CAPTURE_CLIENT)
    # No todo was made: the board took it instead of the inbox.
    assert made["client"].get(f"{made['api']}/todos").json()["todos"] == []


def test_the_board_may_come_as_a_digit_string(client, made):
    assert _post(client, made, board=str(made["board"]["id"])).status_code == 200


def test_first_line_is_the_title_and_the_rest_the_notes(client, made):
    res = client.post(
        f"/api/c/{made['capture_token']}",
        json={"text": "  Order flour \n\n50 lb, King Arthur\n", "board": made["board"]["id"]},
    )
    card = boards.get_card(made["list_id"], res.json()["id"])
    assert (card["title"], card["notes"]) == ("Order flour", "50 lb, King Arthur")


def test_a_long_first_line_is_clipped_and_kept_whole_in_the_notes(client, made):
    text = "x" * 600 + "\nmore"
    res = client.post(f"/api/c/{made['capture_token']}", json={"text": text, "board": made["board"]["id"]})
    card = boards.get_card(made["list_id"], res.json()["id"])
    assert len(card["title"]) == 500 and card["title"].endswith("…")
    assert card["notes"] == text


@pytest.mark.parametrize("board", ["Kitchen", "1.5", 1.5, -1, 0, True, [1], {"id": 1}, "", 2**63, "9" * 4301])
def test_a_board_that_is_not_an_id_is_400(client, made, board):
    # Never by name: a name would let a link holder probe project names.
    assert _post(client, made, board=board).status_code == 400


def test_an_unknown_or_other_lists_board_is_404_and_never_charged(client, made, new_list, monkeypatch):
    monkeypatch.setattr(ratelimit, "bad_token_limiter", IPRateLimiter(window=600, max_hits=1))
    other = new_list()
    theirs = boards.create_board(other["list_id"], "Theirs")
    for board in (theirs["id"], 999_999, theirs["id"]):
        _refused_as_missing(_post(client, made, board=board))
    assert boards.list_boards(other["list_id"])[0]["cards"] == 0
    # None of those were charged: the one miss the bucket holds is still there.
    assert client.post("/api/c/not-a-real-token", json={"text": "x", "board": 1}).status_code == 404
    assert client.post("/api/c/not-a-real-token", json={"text": "x", "board": 1}).status_code == 429


def test_an_archived_project_answers_as_a_missing_one_and_gets_nothing(client, made):
    boards.update_board(made["list_id"], made["board"]["id"], {"status": "archived"})
    _refused_as_missing(_post(client, made, board=made["board"]["id"]))
    assert boards.list_boards(made["list_id"], "archived")[0]["cards"] == 0


def test_with_projects_turned_off_a_board_capture_answers_as_missing(client, made):
    with db.transaction() as conn:
        lists.set_app_in(conn, made["list_id"], "projects", False)
    _refused_as_missing(_post(client, made, board=made["board"]["id"]))
    assert boards.list_boards(made["list_id"])[0]["cards"] == 0
    # The inbox capture is the todo app's and keeps working.
    assert client.post(f"/api/c/{made['capture_token']}", json={"text": "x"}).status_code == 200


def test_the_capture_link_never_shows_a_project_name(client, built, made):
    name = made["board"]["name"]
    res = _post(client, made, board=made["board"]["id"])
    assert name not in res.text
    token, board = made["capture_token"], made["board"]["id"]
    assert name not in client.get(f"/c/{token}?board={board}").text
    assert name not in client.get(f"/c/{token}/manifest.webmanifest?board={board}").text


def test_the_card_cap_holds(client, made, monkeypatch):
    monkeypatch.setattr("backend.common.board_caps_for", lambda *a, **k: (10, 0))
    res = _post(client, made, board=made["board"]["id"])
    assert res.status_code == 400 and "Nothing was changed" in res.json()["detail"]


def test_a_rotated_capture_link_is_a_wrong_token(client, made):
    old = made["capture_token"]
    made["client"].post(f"{made['api']}/capture-link/rotate")
    assert client.post(f"/api/c/{old}", json={"text": "x", "board": made["board"]["id"]}).status_code == 404
    assert boards.list_boards(made["list_id"])[0]["cards"] == 0


def test_the_page_and_manifest_keep_the_project(client, built, made):
    token, board = made["capture_token"], made["board"]["id"]
    res = client.get(f"/c/{token}?board={board}")
    assert f'href="/c/{token}/manifest.webmanifest?board={board}"' in res.text
    manifest = client.get(f"/c/{token}/manifest.webmanifest?board={board}").json()
    assert manifest["id"] == manifest["start_url"] == f"/c/{token}?board={board}"
    assert manifest["scope"] == f"/c/{token}"
    # Anything but digits is dropped, never echoed into the page.
    res = client.get(f"/c/{token}?board=%22%3E%3Cscript%3E")
    assert '"><script>' not in res.text
    assert f'href="/c/{token}/manifest.webmanifest"' in res.text


def test_the_projects_and_archived_checks_run_inside_the_write(client, made, monkeypatch):
    # Turning Projects off or archiving between a check and the insert must not let a card in.
    seen = []
    real = lists.apps_on

    def spy(list_id):
        seen.append(db.get_db().in_transaction)
        return real(list_id)

    monkeypatch.setattr(lists, "apps_on", spy)
    assert _post(client, made, board=made["board"]["id"]).status_code == 200
    assert seen == [True]


def test_a_link_rotated_before_the_write_adds_nothing_and_is_a_wrong_token(client, made, monkeypatch):
    # Rotated between the router's lookup and the write: the guard, in the write's own transaction.
    real = boards.create_card

    def rotate_first(*args, **kwargs):
        lists.rotate_capture(made["list_id"])
        return real(*args, **kwargs)

    monkeypatch.setattr(boards, "create_card", rotate_first)
    monkeypatch.setattr(ratelimit, "bad_token_limiter", IPRateLimiter(window=600, max_hits=1))
    res = _post(client, made, board=made["board"]["id"])
    assert res.status_code == 404 and res.json() != {"detail": "Project not found"}
    assert boards.list_boards(made["list_id"])[0]["cards"] == 0
    # It was charged as a miss: the one-hit bucket is now empty.
    assert client.post("/api/c/not-a-real-token", json={"text": "x"}).status_code == 429


def test_the_first_of_repeated_boards_is_the_one_kept(client, built, made):
    token = made["capture_token"]
    assert 'manifest.webmanifest?board=7"' in client.get(f"/c/{token}?board=7&board=8").text
