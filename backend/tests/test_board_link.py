"""Board links (board_links.py): a board's public address that lists its open cards, adds
one and marks one done, against the real app and a real SQLite file."""

import pytest
from fastmcp.exceptions import ToolError

from backend import automation, backup, board_links, boards, db, keys, logscrub, ratelimit, recordings, router, sites
from backend.tests import test_mcp
from backend.tests.conftest import turn_on

anyio_backend, app, http, made = test_mcp.anyio_backend, test_mcp.app, test_mcp.http, test_mcp.made
call, connect, link, browser = test_mcp.call, test_mcp.connect, test_mcp.link, test_mcp.browser
pytestmark = pytest.mark.anyio


@pytest.fixture()
def board(made):
    """A Safety board with its link on, plus a stranger card on another board."""
    lid = made["list_id"]
    bid = boards.create_board(lid, "Safety", columns=["Doing", "Done"])["id"]
    url = board_links.link(lid, bid, "rotate")["url"]
    return {
        "lid": lid,
        "id": bid,
        "url": url,
        "path": url.removeprefix("http://testserver"),
        "token": url.rsplit("/", 1)[1],
    }


def cors(res) -> bool:
    return (
        res.headers["access-control-allow-origin"] == "*"
        and res.headers["cache-control"] == "no-store"
        and res.headers["content-type"].startswith("application/json")
    )


def trail(lid, bid) -> list[tuple]:
    return [(e["action"], e["creator"]["name"]) for e in recordings.activity(lid, board_id=bid)["events"]]


async def test_shape_and_cors_on_success_and_on_a_miss(http, board):
    lid, bid = board["lid"], board["id"]
    boards.create_card(lid, bid, "Wet floor by dock 2", notes="Owner: Sam\nprivate details")
    boards.create_card(lid, bid, "Private", notes="Some notes\nOwner: Pat")  # not a first line
    boards.create_card(lid, bid, "Too long", notes="Owner: " + "x" * 61)
    gone = boards.create_card(lid, bid, "Archived one")
    boards.update_card(lid, gone["id"], {"status": "archived"})
    other = boards.create_board(lid, "Shop")["id"]
    boards.create_card(lid, other, "Not this board")
    shop_triage = next(c for c in boards.get_board(lid, other)["columns"] if c["kind"] == "triage")
    recordings.create(lid, bid, "wormhole", {"column_id": shop_triage["id"]})
    res = await http.get(board["path"])
    assert res.status_code == 200 and cors(res)
    body = res.json()
    assert set(body) == {"name", "columns", "cards"} and body["name"] == "Safety"
    assert [(c["name"], c["done"]) for c in body["columns"]] == [
        ("Triage", False),
        ("Not now", False),
        ("Doing", False),
        ("Done", True),
    ]
    assert [(c["title"], c["owner"]) for c in body["cards"]] == [
        ("Wet floor by dock 2", "Sam"),
        ("Private", ""),
        ("Too long", ""),
    ]
    assert set(body["cards"][0]) == {"id", "column_id", "title", "owner", "created"}
    assert "private details" not in res.text and "Pat" not in res.text
    options = await http.options(board["path"] + "/cards")
    assert options.status_code == 204 and options.headers["access-control-allow-origin"] == "*"
    assert "POST" in options.headers["access-control-allow-methods"]
    for miss in (
        await http.get("/api/b/not-a-real-token"),
        await http.post("/api/b/not-a-real-token/cards", json={"title": "x"}),
    ):
        assert miss.status_code == 404 and cors(miss) and miss.json() == {"ok": False, "error": "not found"}
        assert "www-authenticate" not in miss.headers


async def test_misses_are_404_then_429_and_a_valid_link_still_works(http, board):
    assert (await http.get("/api/b/wrong")).status_code == 404
    for _ in range(59):  # the rest of this address's misses, without its request budget
        assert ratelimit.bad_token_limiter.allow("127.0.0.1")
    res = await http.get("/api/b/wrong")
    assert res.status_code == 429 and cors(res)
    assert (await http.get(board["path"])).status_code == 200
    ratelimit.clear_all()
    for _ in range(60):
        assert router.board_token_limiter.allow(board["token"])
    res = await http.get(board["path"])
    assert res.status_code == 429 and cors(res)  # the link's own limit, before the lookup


async def test_add_and_done_answer_only_the_id_as_board_link(http, board):
    lid, bid = board["lid"], board["id"]
    res = await http.post(board["path"] + "/cards", json={"title": "Guard missing on saw", "owner": "Jo"})
    assert res.status_code == 200 and cors(res)
    answer = res.json()
    assert set(answer) == {"ok", "id"} and answer["ok"] is True
    card = boards.get_card(lid, answer["id"])
    assert (card["title"], card["notes"], card["column_kind"]) == ("Guard missing on saw", "Owner: Jo", "triage")
    [listed] = (await http.get(board["path"])).json()["cards"]
    assert listed["owner"] == "Jo"
    res = await http.post(f"{board['path']}/cards/{answer['id']}/done")
    assert res.status_code == 200 and res.json() == {"ok": True, "id": answer["id"]}
    assert boards.get_card(lid, answer["id"])["completed"]
    assert trail(lid, bid)[:2] == [("completed", "Board link"), ("created", "Board link")]
    for bad, status in (
        ({"json": {"title": ""}}, 400),
        ({"json": {"title": "x", "owner": "y" * 61}}, 400),
        ({"json": {"title": "x", "owner": "a\nb"}}, 400),
        ({"json": ["title"]}, 400),
        ({"content": b"not json"}, 400),
        ({"content": b"x" * (8 * 1024 + 1)}, 413),
    ):
        res = await http.post(board["path"] + "/cards", **bad)
        assert res.status_code == status and cors(res), bad
    assert (await http.get(board["path"])).json()["cards"] == []  # done, so no longer open


async def test_a_card_in_done_never_appears(http, board):
    lid, bid = board["lid"], board["id"]
    boards.create_card(lid, bid, "Made in Done", column="done")
    moved = boards.create_card(lid, bid, "Moved to Done", column="Doing")
    boards.move_card(lid, moved["id"], "done")
    boards.create_card(lid, bid, "Still open", column="Doing")
    res = await http.get(board["path"])
    assert [c["title"] for c in res.json()["cards"]] == ["Still open"]


async def test_wrong_methods_and_server_errors_answer_with_cors(http, board, monkeypatch):
    for res in (
        await http.post(board["path"], json={"title": "x"}),
        await http.get(board["path"] + "/cards"),
        await http.get(board["path"] + "/cards/1/done"),
    ):
        assert res.status_code == 405 and cors(res) and res.json()["ok"] is False
    assert len(boards.get_board(board["lid"], board["id"])["columns"][0]["cards"]) == 0

    def broken(token):
        raise RuntimeError("boom")

    monkeypatch.setattr(board_links, "read", broken)
    res = await http.get(board["path"])
    assert res.status_code == 500 and cors(res) and res.json() == {"ok": False, "error": "server error"}


async def test_a_link_revoked_before_done_writes_nothing(http, board, monkeypatch):
    lid, bid = board["lid"], board["id"]
    card = boards.create_card(lid, bid, "Open hazard")
    real = boards.move_card

    def revoke_first(*args, **kwargs):
        board_links.link(lid, bid, "off")
        return real(*args, **kwargs)

    monkeypatch.setattr(boards, "move_card", revoke_first)
    res = await http.post(f"{board['path']}/cards/{card['id']}/done")
    assert res.status_code == 404 and cors(res)
    assert not boards.get_card(lid, card["id"])["completed"]


async def test_refusals(http, board, monkeypatch):
    lid, bid = board["lid"], board["id"]
    other = boards.create_board(lid, "Shop")["id"]
    stranger = boards.create_card(lid, other, "Not yours")
    res = await http.post(f"{board['path']}/cards/{stranger['id']}/done")
    assert res.status_code == 404 and cors(res)
    assert not boards.get_card(lid, stranger["id"])["completed"]
    mine = boards.create_card(lid, bid, "Moved away")
    boards.move_card(lid, mine["id"], "triage", board=other)
    assert (await http.post(f"{board['path']}/cards/{mine['id']}/done")).status_code == 404
    assert not boards.get_card(lid, mine["id"])["completed"]
    # Revoked between the lookup and the write: the guard, in the write's own transaction.
    real = boards.create_card

    def revoke_first(*args, **kwargs):
        board_links.link(lid, bid, "off")
        return real(*args, **kwargs)

    monkeypatch.setattr(boards, "create_card", revoke_first)
    res = await http.post(board["path"] + "/cards", json={"title": "Too late"})
    assert res.status_code == 404 and cors(res)
    monkeypatch.undo()
    assert not [c for c in boards.get_board(lid, bid)["columns"][0]["cards"] if c["title"] == "Too late"]
    # Rotated: the old link is a miss, the new one works. An archived board's link is a miss.
    fresh = board_links.link(lid, bid, "rotate")["url"].removeprefix("http://testserver")
    assert (await http.get(board["path"])).status_code == 404
    assert (await http.get(fresh)).status_code == 200
    boards.update_board(lid, bid, {"status": "archived"})
    assert (await http.get(fresh)).status_code == 404
    boards.update_board(lid, bid, {"status": "active"})
    with db.transaction() as conn:
        conn.execute("UPDATE lists SET disabled_at = '2026-11-29T00:00:00.000Z' WHERE id = ?", (lid,))
    assert (await http.get(fresh)).status_code == 404
    assert (await http.post(fresh + "/cards", json={"title": "x"})).status_code == 404


async def test_an_automated_board_still_runs_its_automation(http, board):
    lid, bid = board["lid"], board["id"]
    automation.create_rule(
        lid, bid, "rule", "", {"on": "card_added", "column": "Triage"}, [{"do": "move", "column": "Doing"}]
    )
    added = (await http.post(board["path"] + "/cards", json={"title": "Trip hazard"})).json()
    assert boards.get_card(lid, added["id"])["column_name"] == "Doing"


async def test_owner_controls_main_link_only_and_no_token_in_metadata(connect, http, made, board, monkeypatch):
    lid, bid, token = board["lid"], board["id"], board["token"]
    monkeypatch.setenv("SITES_BASE_URL", "https://sites.example")
    turn_on(lid, "sites")
    sites.publish(lid, f"<p>Meeting</p><script>const SAFETY = '{board['url']}'</script>", "html")
    async with connect(link(made)) as c:
        assert (await call(c, "board_link", project="Safety", action="get"))["url"] == "http://testserver" + board[
            "path"
        ]
        metadata = repr(
            [
                await call(c, "board_list"),
                await call(c, "board_get", project=str(bid)),
                await call(c, "card_create", project="Safety", title="t"),
            ]
        )
    assert token not in metadata
    agent = f"/link/{made['agent_token']}"
    res = await http.post(f"{agent}?cmd=BOARD_LINK&project={bid}", json={"action": "rotate"})
    assert res.status_code == 200 and res.json()["url"] != board["url"]
    assert (await http.get(board["path"])).status_code == 404
    # The person's own Share link in the Projects app.
    res = await http.get(f"/api/app/boards/{bid}/link", headers=browser(made))
    assert res.status_code == 200 and res.headers["cache-control"] == "no-store"
    assert res.json()["url"].endswith("/api/b/" + db.get_db().execute("SELECT token FROM board_links").fetchone()[0])
    res = await http.post(f"/api/app/boards/{bid}/link", headers=browser(made), json={"action": "off"})
    assert res.json()["url"] is None and db.get_db().execute("SELECT COUNT(*) FROM board_links").fetchone()[0] == 0
    res = await http.post(f"/api/app/boards/{bid}/link", headers=browser(made), json={"action": "get"})
    assert res.status_code == 400
    # A program key never sees or changes a board link.
    token = board_links.link(lid, bid, "rotate")["url"].rsplit("/", 1)[1]
    headers = {"Authorization": f"Bearer {keys.create(lid, 'Helper', app='all', access='write')['key']}"}
    res = await http.post("/api/v1/tools/board_link", headers=headers, json={"project": "Safety", "action": "get"})
    assert res.status_code == 403 and "main agent link" in res.json()["error"]
    async with connect("http://testserver/mcp", headers=headers) as c:
        assert "board_link" not in {t.name for t in await c.list_tools()}
        with pytest.raises(ToolError, match="main agent link"):
            await c.call_tool("board_link", {"project": "Safety", "action": "get"})
        sites_meta = repr(await call(c, "site_list"))
    assert board["token"] not in sites_meta and token not in sites_meta  # site_get has the HTML: accepted
    assert token not in logscrub.scrub(f"GET /api/b/{token}/cards/3/done")


@pytest.mark.parametrize("case", ["live", "revoked", "missing"])
async def test_after_a_restore_no_link_works(http, board, case):
    from scripts import restore_list

    lid, path = board["lid"], board["path"]
    snapshot = backup.snapshot()  # the Safety board's link is live in it
    if case == "revoked":
        board_links.link(lid, board["id"], "off")
    elif case == "missing":  # a board made after the snapshot is not in it
        henkaten = boards.create_board(lid, "Henkaten")["id"]
        path = board_links.link(lid, henkaten, "rotate")["url"].removeprefix("http://testserver")
    assert (await http.get(path)).status_code == (404 if case == "revoked" else 200)
    restore_list.restore(snapshot, lid, db.db_path())
    assert (await http.get(path)).status_code == 404
    assert (await http.get(board["path"])).status_code == 404
    assert db.get_db().execute("SELECT COUNT(*) FROM board_links").fetchone()[0] == 0
