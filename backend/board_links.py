"""Board links: one revocable public link per board (`board_links`), so a page (a morning
meeting's Safety, OFI or Henkaten slide) can list a board's open cards, add one and mark
one done, with no sign-in.

The token lives in its own table, never in `boards`, so no board read (`select *`) carries
it. Off deletes the row and rotate replaces the token. The table is not content: a restore
deletes and reinserts the account's boards, and the cascade turns every link off.

What a link reaches is one board's own columns and cards: no wormholes, no archived cards,
no notes but a first line `Owner: <name>`. Its writes are `source="agent"` as the client
"Board link", and answer only the card's id.
"""

import re

from backend import apps, common, db, lists, settings
from backend import boards
from backend.common import NotFoundError, ValidationError

CLIENT = "Board link"
_OWNER = re.compile(r"Owner: ([^\n]{1,60})(?:\n|$)")


class Gone(NotFoundError):
    """The link is unknown, off, rotated, or its account or board is no longer live: a miss."""


def url(token: str | None, request=None) -> str | None:
    return f"{settings.app_url(apps.ANCHOR, request)}/api/b/{token}" if token else None


def link(list_id: int, board_ref, action, request=None) -> dict:
    """A board's link: get (the current one, or null), rotate (a new one; the old one
    stops) or off."""
    if action not in ("get", "rotate", "off"):
        raise ValidationError("action must be 'get', 'rotate' or 'off'")
    with db.transaction() as conn:
        return link_in(conn, list_id, board_ref, action, request)


def link_in(conn, list_id: int, board_ref, action, request=None) -> dict:
    """link's change, inside the caller's transaction."""
    board = boards._board(conn, list_id, board_ref)
    row = conn.execute("SELECT token FROM board_links WHERE board_id = ?", (board["id"],)).fetchone()
    token = row["token"] if row else None
    if action == "off":
        conn.execute("DELETE FROM board_links WHERE board_id = ?", (board["id"],))
        token = None
    elif action == "rotate":
        token = lists.mint_token()
        conn.execute(
            "INSERT INTO board_links (board_id, list_id, token, created) VALUES (?, ?, ?, ?) "
            "ON CONFLICT(board_id) DO UPDATE SET token = excluded.token, created = excluded.created",
            (board["id"], list_id, token, common.now_iso()),
        )
    return {"project": board["id"], "url": url(token, request)}


def _resolve(conn, token: str) -> dict:
    """The live link's list and board, or Gone: the account live, the board active."""
    live, params = lists.live_where()
    row = conn.execute(
        "SELECT l.list_id, l.board_id FROM board_links l JOIN boards b ON b.id = l.board_id "
        f"WHERE l.token = ? AND b.status = 'active' AND l.list_id IN (SELECT id FROM lists WHERE {live})",
        (token, *params),
    ).fetchone()
    if row is None:
        raise Gone("Unknown board link")
    return dict(row)


def _owner(notes: str) -> str:
    match = _OWNER.match(notes or "")
    return match.group(1).strip() if match else ""


def read(token: str) -> dict:
    """The board's name, its active columns, and its open cards on them (none in Done)."""
    conn = db.get_db()
    found = _resolve(conn, token)
    name = conn.execute("SELECT name FROM boards WHERE id = ?", (found["board_id"],)).fetchone()["name"]
    columns = boards._columns(conn, found["board_id"])
    order = {c["id"]: i for i, c in enumerate(columns)}
    cards = conn.execute(
        "SELECT id, column_id, title, notes, created_at FROM cards "
        "WHERE board_id = ? AND list_id = ? AND status = 'active' AND column_id NOT IN "
        "(SELECT id FROM board_columns WHERE board_id = ? AND kind = 'done') ORDER BY position, id",
        (found["board_id"], found["list_id"], found["board_id"]),
    ).fetchall()
    return {
        "name": name,
        "columns": [{"id": c["id"], "name": c["name"], "done": c["kind"] == "done"} for c in columns],
        "cards": [
            {
                "id": c["id"],
                "column_id": c["column_id"],
                "title": c["title"],
                "owner": _owner(c["notes"]),
                "created": c["created_at"],
            }
            for c in sorted((c for c in cards if c["column_id"] in order), key=lambda c: order[c["column_id"]])
        ],
    }


def _guard(token: str, found: dict, card_id: int | None = None):
    """Re-checks inside the write's own transaction: the link is still this board's, and
    for Done, the card is on it now."""

    def check(conn) -> None:
        if _resolve(conn, token) != found:
            raise Gone("Unknown board link")
        if card_id is not None:
            row = conn.execute(
                "SELECT board_id FROM cards WHERE id = ? AND list_id = ?", (card_id, found["list_id"])
            ).fetchone()
            if row is None or row["board_id"] != found["board_id"]:
                raise NotFoundError("That card is not on this board")

    return check


def add(token: str, title, owner=None) -> dict:
    """A card in Triage; the owner, when given, as the notes' first line."""
    if owner not in (None, "") and (not isinstance(owner, str) or len(owner.strip()) > 60 or "\n" in owner):
        raise ValidationError("owner must be one line of at most 60 characters")
    owner = (owner or "").strip()
    found = _resolve(db.get_db(), token)
    card = boards.create_card(
        found["list_id"],
        found["board_id"],
        title,
        notes=f"Owner: {owner}" if owner else "",
        source="agent",
        source_client=CLIENT,
        guard=_guard(token, found),
    )
    return {"ok": True, "id": card["id"]}


def done(token: str, card_id: int) -> dict:
    found = _resolve(db.get_db(), token)
    boards.move_card(
        found["list_id"], card_id, "done", source="agent", client=CLIENT, guard=_guard(token, found, card_id)
    )
    return {"ok": True, "id": card_id}
