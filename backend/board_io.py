"""Download a card table, or bring a Trello JSON board into a new project."""

import csv
import datetime
import io
import json

from backend import boards, common, db, people, recordings
from backend.common import ValidationError

BAD_EXPORT = "That isn't a Trello board export (JSON)."


def _obj(value) -> dict:
    return value if isinstance(value, dict) else {}


def _array(value) -> list:
    return value if isinstance(value, list) else []


def _rows(value) -> list[dict]:
    return [r for r in _array(value) if isinstance(r, dict)]


def _cut(value, limit=common.MAX_SHORT_CHARS) -> str:
    text = value[:limit] if isinstance(value, str) else ""
    try:
        text.encode("utf-8")  # JSON escapes can contain unpaired surrogates that SQLite cannot store.
    except UnicodeEncodeError:
        raise ValidationError(BAD_EXPORT) from None
    return text


def _key(value) -> str:
    return value if isinstance(value, str) else ""


def _pos(row):
    value = row.get("pos")
    return value if isinstance(value, (int, float)) else 0


def _day(value):
    try:
        return common.validate_due(_cut(value, 10))
    except ValidationError:
        return None


def _date(value, now):
    try:
        parsed = datetime.datetime.fromisoformat(_cut(value))
        return common.to_iso(parsed.replace(tzinfo=parsed.tzinfo or datetime.timezone.utc))
    except (ValueError, OverflowError):
        return now


def _trello_color(value) -> str:
    color = _cut(value).removesuffix("_light").removesuffix("_dark")
    color = {"sky": "aqua", "lime": "green", "black": "gray"}.get(color, color)
    return color if color in recordings.COLORS else ""


def _free_name(name: str, used: set[str]) -> str:
    result, n = name, 2
    while result.lower() in used:
        suffix = f" ({n})"
        result = name[: common.MAX_SHORT_CHARS - len(suffix)] + suffix
        n += 1
    used.add(result.lower())
    return result


def _insert(conn, table, row) -> int:
    result = conn.execute(
        f"INSERT INTO {table} ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})", tuple(row.values())
    ).lastrowid
    assert result is not None
    return result


def import_trello(list_id: int, data, *, source="ui", client=None) -> dict:
    """Import only open lists and cards; refuse the whole import if it exceeds a cap."""
    if not isinstance(data, dict) or not isinstance(data.get("lists"), list) or not isinstance(data.get("cards"), list):
        raise ValidationError(BAD_EXPORT)
    lists, cards = data["lists"], data["cards"]
    for rows in (lists, cards):
        ids = {_key(_obj(row).get("id")) for row in rows}
        if len(ids) != len(rows) or any(not key.strip() for key in ids):
            raise ValidationError(BAD_EXPORT)
    skipped = dict(archived_lists=0, archived_cards=0, labels=0, assignments=0, authors=0)
    imported = dict(columns=0, cards=0, labels=0, subtasks=0, comments=0, people=0)
    columns = []
    list_ids = {row["id"] for row in lists}
    archived_ids = {row["id"] for row in lists if row.get("closed") is True}
    fixed: set[str] = set()
    for row in sorted(lists, key=_pos):
        if row.get("closed") is True:
            skipped["archived_lists"] += 1
            continue
        name = _cut(row.get("name")).strip() or "Untitled"
        kind = {"triage": "triage", "not now": "not_now", "done": "done"}.get(name.lower(), "column")
        if kind in fixed:
            kind = "column"
        if kind != "column":
            fixed.add(kind)
        columns.append((row["id"], name, kind))
    work_count = sum(kind == "column" for _, _, kind in columns)
    if work_count > common.MAX_COLUMNS - 3:
        raise ValidationError(
            f"This export has {work_count} work lists. Archive lists in Trello and export again. Nothing was changed."
        )
    used = set(boards.KIND_WORDS)
    work = [_free_name(name, used) for _, name, kind in columns if kind == "column"]
    selected = []
    card_keys: set[str] = set()
    for row in sorted(cards, key=_pos):
        if _key(row.get("idList")) not in list_ids:
            raise ValidationError(BAD_EXPORT)
        if row.get("closed") is True or row["idList"] in archived_ids:
            skipped["archived_cards"] += 1
            continue
        selected.append(row)
        card_keys.add(row["id"])
    steps = []
    for checklist in sorted(_rows(data.get("checklists")), key=_pos):
        key = _key(checklist.get("idCard"))
        if key in card_keys:
            for item in sorted(_rows(checklist.get("checkItems")), key=_pos):
                if _cut(item.get("name")).strip():
                    steps.append((key, item))
    comments = [
        a
        for a in _rows(data.get("actions"))
        if a.get("type") == "commentCard"
        and _key(_obj(_obj(a.get("data")).get("card")).get("id")) in card_keys
        and _cut(_obj(a.get("data")).get("text"), common.MAX_TEXT_CHARS).strip()
    ]
    with db.transaction() as conn:
        boards._check_cap(conn, list_id, "cards", adding=len(selected))
        recordings._check_cap(conn, list_id, adding=len(steps) + len(comments))
        now = common.now_iso()
        base = dict(list_id=list_id, created_at=now, updated_at=now)
        names = {r[0].lower() for r in conn.execute("SELECT name FROM boards WHERE list_id = ?", (list_id,))}
        name = _free_name(_cut(data.get("name")).strip() or "Trello board", names)
        board_id = boards.create_board_in(
            conn,
            list_id,
            name,
            _cut(data.get("desc"), common.MAX_TEXT_CHARS),
            [*work, "Done"],
            tools=["kanban_board"],
            source=source,
            client=client,
        )
        base["board_id"] = board_id
        created = boards._columns(conn, board_id)
        fixed_ids = {col["kind"]: col["id"] for col in created if col["kind"] != "column"}
        # create_board_in preserves the supplied order of work columns.
        work_ids = (col["id"] for col in created if col["kind"] == "column")
        mapping = {key: (next(work_ids) if kind == "column" else fixed_ids[kind], kind) for key, _, kind in columns}
        imported["columns"] = len(created)
        labels = {}
        for label in _rows(data.get("labels")):
            label_name, color = _cut(label.get("name")), _trello_color(label.get("color"))
            if not label_name and not color:
                continue
            if imported["labels"] >= boards.MAX_LABELS:
                skipped["labels"] += 1
                continue
            label_id = _insert(conn, "labels", dict(base, name=label_name, color=color, position=imported["labels"]))
            imported["labels"] += 1
            if _key(label.get("id")):
                labels[_key(label.get("id"))] = label_id
        me = people.me_in(conn, list_id)

        def person(value, assignee=False):
            """The person by name, made if new; an archived match authors comments but
            takes no assignment (card edits accept active people only)."""
            person_name = _cut(value).strip()
            if not person_name:
                return None
            known = conn.execute(
                "SELECT id, status FROM people WHERE list_id = ? AND kind = 'person' AND lower(name) = lower(?)",
                (list_id, person_name),
            ).fetchone()
            if known:
                return None if assignee and known["status"] != "active" else known["id"]
            if (
                conn.execute("SELECT COUNT(*) FROM people WHERE list_id = ?", (list_id,)).fetchone()[0]
                >= people.MAX_PEOPLE - people._KEPT
            ):
                return None
            imported["people"] += 1
            return people._find_or_make(conn, list_id, "person", person_name)

        members = {
            _key(m.get("id")): _cut(m.get("fullName")).strip() or _cut(m.get("username"))
            for m in _rows(data.get("members"))
            if _key(m.get("id"))
        }
        new_cards = {}
        positions = {}
        provenance = dict(source=source, source_client=common.clean_source_client(client))
        for card in selected:
            column_id, kind = mapping[_key(card.get("idList"))]
            assignees = []
            for member in _array(card.get("idMembers")):
                if len(assignees) >= recordings.MAX_ASSIGNEES:
                    skipped["assignments"] += 1
                    continue
                pid = person(members.get(_key(member)), assignee=True)
                if pid is None:
                    skipped["assignments"] += 1
                elif pid not in assignees:
                    assignees.append(pid)
            due, start = _day(card.get("due")), _day(card.get("start"))
            if due and start and start > due:
                start = None
            label_ids = list(dict.fromkeys(labels[_key(k)] for k in _array(card.get("idLabels")) if _key(k) in labels))
            new_cards[_key(card.get("id"))] = _insert(
                conn,
                "cards",
                dict(
                    base,
                    **provenance,
                    column_id=column_id,
                    title=_cut(card.get("name")).strip() or "Untitled",
                    notes=_cut(card.get("desc"), common.MAX_TEXT_CHARS),
                    position=positions.get(column_id, 0),
                    due_date=due,
                    starts_on=start,
                    completed_at=now if kind == "done" else None,
                    cover=_trello_color(_obj(card.get("cover")).get("color")),
                    assignee_ids=json.dumps(assignees),
                    label_ids=json.dumps(label_ids),
                ),
            )
            positions[column_id] = positions.get(column_id, 0) + 1
        step_positions = {}
        for key, step in steps:
            complete = step.get("state") == "complete"
            _insert(
                conn,
                "recordings",
                dict(
                    base,
                    **provenance,
                    card_id=new_cards[key],
                    type="step",
                    title=_cut(step.get("name")),
                    position=step_positions.get(key, 0),
                    due_on=_day(step.get("due")),
                    completed_at=now if complete else None,
                    completer_id=me if complete else None,
                    creator_id=me,
                    data="{}",
                ),
            )
            step_positions[key] = step_positions.get(key, 0) + 1
        for action in sorted(comments, key=lambda a: _date(a.get("date"), now)):
            author = person(_obj(action.get("memberCreator")).get("fullName"))
            if author is None:
                skipped["authors"] += 1
            content = _obj(action.get("data"))
            stamp = _date(action.get("date"), now)
            _insert(
                conn,
                "recordings",
                dict(
                    base,
                    **provenance,
                    card_id=new_cards[_key(_obj(content.get("card")).get("id"))],
                    type="comment",
                    body=_cut(content.get("text"), common.MAX_TEXT_CHARS),
                    creator_id=author or me,
                    created_at=stamp,
                    updated_at=stamp,
                    data="{}",
                ),
            )
        imported.update(cards=len(selected), subtasks=len(steps), comments=len(comments))
    return dict(project=dict(id=board_id, name=name), imported=imported, skipped=skipped)


def _pick(row, fields):
    return {key: row[key] for key in fields.split()}


def export_board(list_id: int, ref) -> dict:
    """All card table rows, including archived content, with id-based definitions, read
    from one snapshot so a card moved meanwhile appears exactly once."""
    conn = db._connect()
    try:
        conn.execute("BEGIN")
        result = _export_in(conn, list_id, ref)
        conn.execute("COMMIT")
    finally:
        conn.close()
    return result


def _export_in(conn, list_id: int, ref) -> dict:
    board = boards._board(conn, list_id, ref)
    result: dict = dict(
        format="projects-gtd-board",
        version=1,
        exported_at=common.now_iso(),
        project=_pick(
            board, "id name notes starts_on ends_on status folder pinned template sample created_at updated_at"
        ),
        people=[],
        labels=[],
        columns=[],
    )
    args = (list_id, board["id"])
    result["labels"] = [
        _pick(r, "id name color status position created_at updated_at")
        for r in conn.execute("SELECT * FROM labels WHERE list_id = ? AND board_id = ? ORDER BY position, id", args)
    ]
    person_ids = set()
    for col in conn.execute(
        f"SELECT * FROM board_columns WHERE list_id = ? AND board_id = ? ORDER BY status != 'active', {boards.KIND_ORDER}, position, id",
        args,
    ).fetchall():
        column = _pick(
            col, "id name kind status position color has_on_hold card_limit description created_at updated_at"
        )
        column["cards"] = []
        for row in conn.execute(
            "SELECT * FROM cards WHERE list_id = ? AND board_id = ? AND column_id = ? ORDER BY position, id",
            (*args, col["id"]),
        ).fetchall():
            card = _pick(
                row,
                "id title notes status position due_date starts_on completed_at on_hold cover repeat template version created_at updated_at",
            )
            for key in ("label_ids", "assignee_ids"):
                card[key] = json.loads(row[key])
            person_ids.update(card["assignee_ids"])
            card.update(subtasks=[], comments=[])
            for item in conn.execute(
                "SELECT * FROM recordings WHERE list_id = ? AND board_id = ? AND card_id = ? AND type IN ('step', 'comment') ORDER BY position, created_at, id",
                (*args, row["id"]),
            ):
                person_ids.update(pid for pid in (item["creator_id"], item["completer_id"]) if pid)
                if item["type"] == "step":
                    step = _pick(
                        item,
                        "id title body status completed_at completer_id creator_id starts_on due_on position version created_at updated_at",
                    )
                    step["assignee_ids"] = json.loads(item["assignee_ids"])
                    person_ids.update(step["assignee_ids"])
                    card["subtasks"].append(step)
                else:
                    card["comments"].append(
                        dict(_pick(item, "id body status version created_at updated_at"), by=item["creator_id"])
                    )
            column["cards"].append(card)
        result["columns"].append(column)
    result["people"] = [
        _pick(p, "id name kind")
        for p in conn.execute("SELECT * FROM people WHERE list_id = ? ORDER BY id", (list_id,))
        if p["id"] in person_ids
    ]
    return result


def export_csv(list_id: int, ref) -> str:
    """One spreadsheet-safe row per card or empty column."""
    board = export_board(list_id, ref)
    labels = {r["id"]: r["name"] or r["color"] for r in board["labels"]}
    names = {r["id"]: r["name"] for r in board["people"]}
    out = io.StringIO(newline="")
    writer = csv.writer(out)
    header = [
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
    writer.writerow(header)

    def write_row(cells):
        writer.writerow(
            "'" + value
            if isinstance(value, str) and value.startswith(("=", "+", "-", "@", "\t", "\r", "\n"))
            else value
            for value in cells
        )

    for column in board["columns"]:
        if not column["cards"]:
            write_row([column["name"]] + [""] * (len(header) - 1))
        for card in column["cards"]:
            cells = [
                column["name"],
                card["title"],
                card["notes"],
                ", ".join(labels.get(k, "") for k in card["label_ids"]),
                ", ".join(names.get(k, "") for k in card["assignee_ids"]),
                card["starts_on"],
                card["due_date"],
                card["completed_at"],
                "Yes" if card["on_hold"] else "No",
                "Yes" if card["status"] == "archived" else "No",
                "\n".join(f"[{'x' if step['completed_at'] else ' '}] {step['title']}" for step in card["subtasks"]),
                len(card["comments"]),
                card["created_at"],
                card["updated_at"],
            ]
            write_row(cells)
    return out.getvalue()
