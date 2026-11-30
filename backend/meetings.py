"""Morning meetings, put together by the server from the vendored kit (meeting_kit/), so a
chat client sets one up, and changes it later, without handling page code.

A meeting is a set of Simple Sites pages (meeting_kit/guide.md) and one `meetings` row: the
caller's client_ref and the pages' ids, retired ones too. Never a key or a token: the owner
key is in `sites`, a board's in `board_links`, and neither is in any answer. The row is not
content: a restore leaves it (it is how repair finds every page) and turns every grant off,
and then only repair turns them back on (_Work.broken).

Every action is one transaction: a failure anywhere leaves everything as it was. Only a
revoke that fails goes further: the host is still cut off, and the meeting waits for repair (_cut).
"""

import hashlib
import json
import logging
import re
from datetime import date
from pathlib import Path

from backend import board_links, boards as projects, common, db, lists, settings, sites
from backend.common import NotFoundError, ValidationError

log = logging.getLogger(__name__)

KIT_DIR = Path(__file__).with_name("meeting_kit")
_KIT = {p.name: p.read_text(encoding="utf-8") for p in (KIT_DIR / "kit").iterdir()}
_PAGE = '<!doctype html><meta name="robots" content="noindex"><title>{0}</title><p>{0}.</p>'
_SETTING_UP, _EMPTY = _PAGE.format("Setting up"), _PAGE.format("Nothing here")
BOARDS = {"safety": "Safety", "ofi": "OFI", "henkaten": "Henkaten"}
REPAIR = (
    "This meeting's pages or grants were removed (a restore does that, and so does a revoke that was cut short). "
    "Confirm the current hosts with the owner in chat, then use action 'repair' with those hosts."
)
ACTIONS = ("get", "create", "refresh", "add_host", "revoke_host", "repair")
MAX_HOSTS = 60
SECTIONS = ("starred", "calendar", "waiting", "wins", "checkins")

# ── What a caller may send ────────────────────────────────────────────────────

# Each slide type's own fields, beside title, when and filled_by; and who may fill it.
_FIELDS = {
    "text": ("text", "pictures", "items", "nextup"),
    "picture": ("src", "alt"),
    "video": ("youtube", "tiktok", "advance"),
    "quote": ("text", "cite", "questions"),
    "today": ("section", "empty"),
    "board": ("board",),
}
_FILLED = {
    "text": ("host", "done", "rotating"),
    "picture": ("host", "done"),
    "video": ("host", "done", "video"),
    "quote": ("host", "done"),
    "today": ("done",),
    "board": ("board", "done"),
}
_YOUTUBE = re.compile(
    r"(?:https?://)?(?:www\.|m\.)?(?:youtube(?:-nocookie)?\.com/(?:watch\?(?:.*&)?v=|embed/|shorts/|live/)|youtu\.be/)"
    r"[\w-]{11}(?:[?&#/].*)?"
)
_TIKTOK = re.compile(r"(?:https?://)?(?:www\.)?tiktok\.com/(?:@[\w.-]+/video|embed(?:/v2)?)/\d{6,25}(?:[?&#/].*)?")
_PICTURE = re.compile(r"https://\S+|data:image/(?:webp|png|jpeg);base64,[\w+/=]+")


def _need(ok, message: str) -> None:
    if not ok:
        raise ValidationError(f"{message} Nothing was changed.")


def _strings(value) -> bool:
    return isinstance(value, list) and all(isinstance(x, str) for x in value)


def _weekdays(value) -> bool:
    return isinstance(value, list) and bool(value) and all(type(d) is int and 0 <= d <= 6 for d in value)


def _is_date(value) -> bool:
    try:
        return isinstance(value, str) and len(value) == 10 and bool(date.fromisoformat(value))
    except ValueError:
        return False


def _slide(n: int, s, boards_map: dict) -> None:
    where = f"Slide {n}"
    _need(
        isinstance(s, dict) and s.get("type") in tuple(_FIELDS), f"{where}: type must be one of {', '.join(_FIELDS)}."
    )
    kind, by = s["type"], s.get("filled_by")
    valid = ("type", "title", "when", "filled_by", *_FIELDS[kind])
    unknown = sorted(set(s) - set(valid))
    _need(not unknown, f"{where} ({kind}): unknown fields {', '.join(unknown)}. Valid: {', '.join(valid)}.")
    for field in ("title", "text", "src", "alt", "youtube", "tiktok", "cite", "empty"):
        _need(isinstance(s.get(field, ""), str), f"{where}: {field} must be text.")
    for field in ("pictures", "items", "questions"):
        _need(_strings(s.get(field, [])), f"{where}: {field} must be a list of text.")
    for field in ("nextup", "advance"):
        _need(type(s.get(field, False)) is bool, f"{where}: {field} must be true or false.")
    when = s.get("when", "daily")
    _need(
        when in ("daily", "first") or _weekdays(when),
        f"{where}: when must be 'daily', 'first' or weekdays like [1, 3] (0 is Sunday).",
    )
    _need(by is None or by in _FILLED[kind], f"{where} ({kind}): filled_by must be one of {', '.join(_FILLED[kind])}.")
    _need(by != "rotating" or s.get("items"), f"{where}: a rotating slide needs items.")
    _need(not (s.get("nextup") and by not in (None, "done")), f"{where}: the nextup slide is filled_by 'done'.")
    _need(kind != "today" or s.get("section") in SECTIONS, f"{where}: section must be one of {', '.join(SECTIONS)}.")
    _need(
        kind != "board" or (isinstance(s.get("board"), str) and s["board"] in boards_map),
        f"{where}: board must be one of {', '.join(boards_map)} (name others in boards).",
    )
    for field, pattern in (("youtube", _YOUTUBE), ("tiktok", _TIKTOK), ("src", _PICTURE)):
        _need(not s.get(field) or pattern.fullmatch(s[field]), f"{where}: {field} is not an address the deck can show.")
    _need(
        len(s.get("pictures", [])) <= 4 and all(_PICTURE.fullmatch(p) for p in s.get("pictures", [])),
        f"{where}: at most 4 pictures, each an https address or a data:image.",
    )
    _need(kind != "picture" or by == "host" or s.get("src"), f"{where}: a picture done for the host needs src.")
    _need(
        kind != "video" or by in (None, "host") or s.get("youtube") or s.get("tiktok"),
        f"{where}: a video done for the host needs youtube or tiktok.",
    )


def _template(value, boards_map: dict) -> dict:
    """The template as the Store's owner record, checked."""
    keys = ("title", "schedule", "from", "slides")
    _need(isinstance(value, dict) and set(value) == set(keys), f"template needs exactly {', '.join(keys)}.")
    _need(isinstance(value["title"], str) and value["title"].strip(), "template.title must be text.")
    _need(_weekdays(value["schedule"]), "template.schedule must list weekdays, 0 (Sunday) to 6 (Saturday).")
    _need(_is_date(value["from"]), "template.from must be a YYYY-MM-DD date.")
    _need(isinstance(value["slides"], list) and value["slides"], "template.slides must list the slides.")
    for n, s in enumerate(value["slides"], 1):
        _slide(n, s, boards_map)
    return {"kind": "template", **value}


def _host(value) -> str:
    name = value.strip() if isinstance(value, str) else ""
    _need(0 < len(name) <= 60 and name.isprintable(), "A host is a name of 1 to 60 characters.")
    return name


def _hosts(value) -> list[str]:
    _need(isinstance(value, list) and 0 < len(value) <= MAX_HOSTS, f"hosts must list 1 to {MAX_HOSTS} names.")
    names = [_host(v) for v in value]
    _need(len({n.lower() for n in names}) == len(names), "Each host needs a different name.")
    return names


def _boards_map(value) -> dict:
    """Board keys to project names: the three usual ones, as `value` renames or adds to them."""
    _need(
        value is None
        or (
            isinstance(value, dict)
            and all(re.fullmatch(r"[a-z0-9_-]{1,40}", k) and isinstance(v, str) and v.strip() for k, v in value.items())
        ),
        "boards must map a key (lowercase letters, digits, - and _) to a project's name.",
    )
    return {k: v.strip() for k, v in (value or {}).items()}


# ── The pages ─────────────────────────────────────────────────────────────────


def _js(value) -> str:
    """JSON that is safe inside a <script>: nothing in it can close the element."""
    return json.dumps(value).replace("<", "\\u003c")


def _fill(text: str, **values) -> str:
    """A kit file with its "__NAME__" slots filled, in one pass, so a value that looks
    like a slot (a host called __FINISH_URL__) stays text."""
    return re.sub(r'"__([A-Z_]+)__"', lambda m: _js(values[m[1]]), text)


def _inline(name: str, *scripts: str) -> str:
    text = _KIT[name]
    for script in scripts:
        text = text.replace(f"/*{script.split('.')[0].upper()}_JS*/", _KIT[script])
    return text


class _Work:
    """One action on one meeting, inside the caller's transaction."""

    def __init__(self, conn, list_id: int, client, row=None, *, title: str = ""):
        self.conn, self.list_id, self.client = conn, list_id, client
        self.row = row
        self.state = json.loads(row["state"]) if row else {"builders": {}, "retired": [], "boards": {}, "title": title}

    def page(self, role: str, data: str = "off", host: str = "", content: str = _SETTING_UP) -> int:
        note = f"Morning meeting {self.state['title'][:200]!r}: {role}{' for ' + host if host else ''}"
        return sites._publish_in(
            self.conn, self.list_id, content, len(content), "html", role, "Morning meeting: " + role,
            note, "", data, "agent", self.client,
        )["id"]  # fmt: skip

    def exists(self, page_id) -> bool:
        sql = "SELECT 1 FROM sites WHERE id = ? AND list_id = ?"
        return page_id is not None and self.conn.execute(sql, (page_id, self.list_id)).fetchone() is not None

    def row_of(self, page_id):
        return sites._row(self.conn, self.list_id, page_id, "page")

    def record(self, page_id: int, data: dict) -> None:
        _, body, size, fields = sites._record(data)
        sites._add_record_in(self.conn, self.row_of(page_id), "owner", body, size, fields)

    def records(self, page_id: int) -> list[dict]:
        """The Store's owner records, oldest first."""
        rows = self.conn.execute(
            "SELECT body FROM site_data WHERE site_id = ? AND by = 'owner' ORDER BY id", (page_id,)
        )
        return [json.loads(r["body"]) for r in rows]

    def template(self, strict: bool = True) -> dict:
        """The Store's latest template. Setup saves what the owner types, so a slide may be bad:
        refused, or (a revoke, which must go through) left out."""
        found = [r for r in self.records(self.state["store"]) if r.get("kind") == "template"]
        _need(found and isinstance(found[-1].get("slides"), list), "The meeting has no template: send one.")
        good = [s for s in found[-1]["slides"] if isinstance(s, dict) and isinstance(s.get("board", ""), str)]
        _need(
            not strict or len(good) == len(found[-1]["slides"]),
            "The saved template has a slide that isn't valid: ask the owner to correct it on Setup, or refresh with "
            "a new template.",
        )
        return {**found[-1], "slides": good}

    # ── Is it working? ──

    def status(self, page_id, builder: bool = False) -> str:
        """'working', or why a page isn't. A page the owner took down stays down."""
        if not self.exists(page_id):
            return "missing"
        row = self.row_of(page_id)
        servable, params = sites._servable_sql()
        if not self.conn.execute(f"SELECT 1 FROM sites WHERE id = ? AND {servable}", (page_id, *params)).fetchone():
            return "unpublished" if row["status"] != "published" else "not being served"
        if builder and row["fills"] != self.state["meeting"]:
            return "unlinked from the meeting"
        if builder and not row["data"]:
            return "saving is off"
        return "working"

    def broken(self) -> bool:
        """A page the meeting can't do without is gone, or its owner key is: a restore, or a
        revoke cut short (_cut), turns it off. Only repair, with a roster the owner confirmed,
        puts that right."""
        s = self.state
        core = (s["meeting"], s["events"], s["setup"], s["store"])
        return not (all(map(self.exists, core)) and self.row_of(s["store"])["owner_key"])

    def down(self, roles=("meeting", "events", "setup", "store")) -> str:
        """The pages that are there but off, and what to do; empty when all are on."""
        off = [(r, self.state[r], self.status(self.state[r])) for r in roles if self.exists(self.state[r])]
        out = [f"The {r.capitalize()} page (id {i}) is {why}." for r, i, why in off if why != "working"]
        if (
            "meeting" in roles
            and self.exists(self.state["meeting"])
            and self.row_of(self.state["meeting"])["password_hash"]
        ):
            out.append(f"The Meeting page (id {self.state['meeting']}) has a password, so nothing can be published.")
        tail = "Ask the owner if that was meant; if not, they turn it back on (or unlock it) in Simple Sites."
        return " ".join([*out, tail]) if out else ""

    def problem(self) -> str:
        return REPAIR if self.broken() else self.down()

    def new_store(self) -> None:
        self.state["store"] = self.page("store", "owner", content=_EMPTY)
        sites.owner_key_in(self.conn, self.list_id, self.state["store"], "rotate")

    def move_store(self, records: list[dict], ops: list[dict]) -> None:
        """A fresh Store under a new key: the latest template, today and ideas, every Next Up op in order."""
        self.new_store()
        latest = {k: [r for r in records if r.get("kind") == k][-1:] for k in ("template", "today", "ideas")}
        nextup = [r for r in records if r.get("kind") == "nextup"]
        for r in [*latest["template"], *nextup, *ops, *latest["today"], *latest["ideas"]]:
            self.record(self.state["store"], r)

    def new_builder(self, host: str) -> None:
        self.state["builders"][host] = page_id = self.page("builder", "collect", host)
        sites.link_template_in(self.conn, self.list_id, page_id, self.state["meeting"])

    def take_down(self, page_id) -> None:
        if self.exists(page_id):
            sites._update_in(self.conn, self.list_id, page_id, status="unpublished")

    def board_urls(self, slides: list) -> dict:
        """The link of each board the slides use: the project by its id, else by name (a second
        meeting reuses it), else a new one; and its link, or a new one where it has none."""
        out = {}
        for key in dict.fromkeys(s.get("board") for s in slides if isinstance(s, dict) and s.get("type") == "board"):
            known = self.state["boards"].get(key) if isinstance(key, str) else None
            if not known:
                continue  # a key the owner typed on Setup: the slide says its link is off
            board = None
            for ref in (known.get("id"), known["name"]):
                try:
                    board = board or (projects._board(self.conn, self.list_id, ref) if ref else None)
                except NotFoundError:
                    pass
            if board and board["status"] != "active":
                raise ValidationError(
                    f'The project "{board["name"]}" is archived. Ask the person to restore it in Projects or name '
                    "another in boards. Nothing was changed."
                )
            known["id"] = (
                board["id"]
                if board
                else projects.create_board_in(
                    self.conn, self.list_id, known["name"], source="agent", client=self.client
                )
            )
            url = board_links.link_in(self.conn, self.list_id, known["id"], "get")["url"]
            out[key] = url or board_links.link_in(self.conn, self.list_id, known["id"], "rotate")["url"]
        return out

    def populate(self, strict: bool = True) -> None:
        """Every page from the current kit. Meeting knows only the Events address (Preview's copy not
        even that) and the board links; Builders and Setup get the Store's; only Setup gets the key."""
        conn, list_id, state = self.conn, self.list_id, self.state
        template = self.template(strict)
        urls = self.board_urls(template["slides"])
        view = lambda page_id: sites._view(self.row_of(page_id), False)  # noqa: E731
        put = lambda page_id, html: sites._update_in(conn, list_id, page_id, content=html)  # noqa: E731
        store, events = view(state["store"])["data_url"], view(state["events"])["data_url"]
        deck = _inline("meeting.html", "render.js")
        put(state["meeting"], _fill(deck, BOARDS=urls, EVENTS_URL=events))
        preview = _fill(deck, BOARDS=urls, EVENTS_URL="")
        builder = _inline("builder.html", "nextup.js", "rules.js")
        links = []
        for host, page_id in state["builders"].items():
            if not self.exists(page_id):
                continue
            page = view(page_id)
            if self.status(page_id, builder=True) == "working":
                links.append({"host": host, "url": page["address"]})
            slots = {"DECK_JSON": preview, "STORE_DATA": store, "EVENTS_DATA": events, "CATALOG_JSON": None}
            put(page_id, _fill(builder, FINISH_URL=page["finish_url"], HOST=host, **slots))
        key = self.row_of(state["store"])["owner_key"]
        setup = _inline("setup.html", "nextup.js")
        put(state["setup"], _fill(setup, STORE_DATA=store, EVENTS_DATA=events, OWNER_KEY=key, BUILDERS_JSON=links))

    def save(self, client_ref: str) -> None:
        self.conn.execute(
            "INSERT INTO meetings (list_id, client_ref, state) VALUES (?, ?, ?) "
            "ON CONFLICT(list_id, client_ref) DO UPDATE SET state = excluded.state",
            (self.list_id, client_ref, json.dumps(self.state)),
        )

    def answer(self, client_ref: str) -> dict:
        """Ids and the addresses to hand out. No key, token, data_url or finish_url."""
        state, out = self.state, {"client_ref": client_ref, "title": self.state["title"]}
        problem = self.problem()
        if problem:  # no address is handed out as working
            needs = {"needs": "repair"} if self.broken() else {}
            return {**out, "hosts": list(state["builders"]), "problem": problem, **needs}
        for role in ("meeting", "store", "events"):
            out[f"{role}_id"] = state[role]
        row = self.row_of(state["setup"])
        out["setup"] = {
            "id": row["id"],
            "address": sites.address(row),
            "for": "the owner only: this page holds the key",
        }
        out["builders"] = []
        for host, page_id in state["builders"].items():
            status = self.status(page_id, builder=True)
            where = {"address": sites.address(self.row_of(page_id))} if status == "working" else {"not_working": status}
            out["builders"].append({"host": host, "id": page_id, **where})
        rows = self.conn.execute(
            "SELECT o.out_date, s.* FROM template_outputs o JOIN sites s ON s.id = o.site_id "
            "WHERE o.template_id = ? ORDER BY o.out_date DESC LIMIT 60",
            (state["meeting"],),
        )
        out["published"] = [{"date": r["out_date"], "address": sites.address(r), "status": r["status"]} for r in rows]
        return out


# ── The actions ───────────────────────────────────────────────────────────────


def _create(work: _Work, template, hosts: list[str]) -> None:
    s = work.state
    s["events"] = work.page("events", "shared", content=_EMPTY)
    s["meeting"], s["setup"] = work.page("meeting"), work.page("setup")
    for host in hosts:
        work.new_builder(host)
    work.new_store()
    work.record(s["store"], template)
    work.record(s["store"], {"kind": "nextup", "op": "roster", "hosts": hosts, "from": template["from"]})


def _named(r: dict) -> list:
    return [*(r["hosts"] if isinstance(r.get("hosts"), list) else []), r.get("host")]


def _repair(work: _Work, template: dict | None, hosts: list[str]) -> None:
    """After a restore, which can delete pages made since the snapshot and bring retired ones back
    published: trust none. Copy the newest Store left, retire everything, start fresh Builders."""
    s = work.state
    s["retired"] += [["builder", i] for i in s["builders"].values()] + [["store", s["store"]]]
    stores = [i for role, i in s["retired"] if role == "store" and work.exists(i)]
    records = work.records(max(stores)) if stores else []
    if not any(r.get("kind") == "template" for r in records):
        _need(template, "None of the meeting's Stores is left: send the template too.")
    ops = []
    if not any(r.get("kind") == "nextup" and r.get("op") == "roster" for r in records):
        ops.append({"kind": "nextup", "op": "roster", "hosts": hosts, "from": common.now_iso()[:10]})
    else:  # the confirmed roster is the roster: anyone else the restored history names is out
        named = [h for r in records if r.get("kind") == "nextup" for h in _named(r)]
        gone = dict.fromkeys(h for h in named if isinstance(h, str) and h not in hosts)
        ops += [{"kind": "nextup", "op": "remove", "host": h} for h in gone]
        ops += [{"kind": "nextup", "op": "add", "host": h} for h in hosts]
    for _, page_id in s["retired"]:
        work.take_down(page_id)
    for role, mode in (("events", "shared"), ("meeting", "off"), ("setup", "off")):
        if not work.exists(s[role]):
            s[role] = work.page(role, mode, content=_EMPTY if role == "events" else _SETTING_UP)
    work.move_store(records + ([template] if template else []), ops)
    s["builders"] = {}
    for host in hosts:
        work.new_builder(host)


def _revoke(work: _Work, host: str) -> None:
    s = work.state
    old_builder, old_store = s["builders"].pop(host), s["store"]
    s["retired"] += [["builder", old_builder], ["store", old_store]]
    work.take_down(old_builder)
    work.move_store(work.records(old_store), [{"kind": "nextup", "op": "remove", "host": host}])
    work.take_down(old_store)  # every copy of its address, the host's included, stops answering


def _cut(list_id: int, ref: str, host: str, client, why: str) -> dict | None:
    """What a revoke that can't go through still does, with nothing that can be refused: the
    host's Builder and the Store go down and every Builder is unlinked, so nobody publishes
    until repair moves the Store. Nothing at all (None) when there is no such host."""
    with db.transaction() as conn:
        row = conn.execute("SELECT * FROM meetings WHERE list_id = ? AND client_ref = ?", (list_id, ref)).fetchone()
        work = _Work(conn, list_id, client, row)
        s = work.state
        if host not in s["builders"]:
            return None
        gone = s["builders"].pop(host)
        s["retired"].append(["builder", gone])
        s.setdefault("revoked", []).append(host)
        s.pop("repaired", None)
        for page_id in (gone, s["store"]):
            work.take_down(page_id)
        for page_id in (gone, *s["builders"].values()):
            if work.exists(page_id):
                sites.link_template_in(conn, list_id, page_id, None)
        if work.exists(s["store"]):
            sites.owner_key_in(conn, list_id, s["store"], "off")
        work.save(ref)
        return {
            "meeting": work.answer(ref),
            "cut_off": host,
            "paused": f"{host} is cut off, but the revoke did not finish, so Finish is paused for EVERY host until "
            f"'repair'. Tell the person. First put right what stopped it: {why} To free room under a limit, the person "
            "deletes pages or records they don't need in Simple Sites; old unpublished Builders of this meeting are "
            f"safe to delete, but never its Store (id {s['store']}), which holds the template.",
        }


def _add_host(work: _Work, host: str) -> None:
    builders = work.state["builders"]
    if host in builders:
        status = work.status(builders[host], builder=True)
        _need(
            status == "working",
            f"{host}'s Builder is {status}. The owner may have meant that: ask. They can turn it back on in Simple "
            "Sites, or ask you to revoke the host and then add them again.",
        )
    else:
        _need(host.lower() not in {h.lower() for h in builders}, "Each host needs a different name.")
        _need(len(builders) < MAX_HOSTS, f"A meeting has at most {MAX_HOSTS} hosts.")
        work.new_builder(host)
    work.record(work.state["store"], {"kind": "nextup", "op": "add", "host": host})


def get(list_id: int) -> dict:
    """Every meeting of the account, with its addresses and the dates it has decks for."""
    out = []
    with db.transaction() as conn:
        for row in conn.execute("SELECT * FROM meetings WHERE list_id = ? ORDER BY id", (list_id,)).fetchall():
            work = _Work(conn, list_id, None, row)
            out.append(work.answer(row["client_ref"]))
    return {"meetings": out}


def run(list_id: int, action, *, client_ref=None, template=None, hosts=None, host=None, boards=None, client=None):
    """One action (ACTIONS) on the meeting `client_ref` names. Everything is checked before
    anything is made, and all of it is one transaction: a refusal leaves nothing half done
    (but a revoke that fails still cuts the host off)."""
    try:  # JSON can carry an unpaired surrogate, which no encoding accepts
        json.dumps([action, client_ref, template, hosts, host, boards], ensure_ascii=False).encode()
    except (UnicodeError, RecursionError):
        _need(False, "A value has a character that is not valid text, or is nested too deep.")
    _need(action in ACTIONS, f"action must be one of {', '.join(ACTIONS)}.")
    if action == "get":
        return get(list_id)
    ref = client_ref.strip() if isinstance(client_ref, str) else ""
    _need(0 < len(ref) <= 100, "client_ref is required: a stable name for this meeting, up to 100 characters.")
    renamed = _boards_map(boards)
    takes = {"create": "template hosts boards", "refresh": "template boards", "add_host": "host", "revoke_host": "host",
             "repair": "template hosts boards"}[action].split()  # fmt: skip
    given = {"template": template, "hosts": hosts, "host": host, "boards": boards}
    extra = [k for k, v in given.items() if v is not None and k not in takes]
    _need(not extra, f"{action} does not take {', '.join(extra)}.")
    names = _hosts(hosts) if "hosts" in takes else []
    who = _host(host) if "host" in takes else ""
    asked = hashlib.sha256(json.dumps([template, names, renamed], sort_keys=True).encode()).hexdigest()
    try:
        return _act(list_id, action, ref, template, names, who, renamed, asked, client)
    except Exception as e:
        if action != "revoke_host":
            raise
        refused = isinstance(e, ValidationError)
        why = str(e) if refused else "an unexpected error."
        cut = _cut(list_id, ref, who, client, why.replace(" Nothing was changed.", ""))
        if cut is None:
            raise
        log.warning("meeting revoke cut short", exc_info=not refused)
        return cut


def _act(list_id, action, ref, template, names, who, renamed, asked, client) -> dict:
    with db.transaction() as conn:
        row = conn.execute("SELECT * FROM meetings WHERE list_id = ? AND client_ref = ?", (list_id, ref)).fetchone()
        _need(action == "create" or row is not None, f"No meeting {ref!r}: action 'get' lists them.")
        work = _Work(conn, list_id, client, row, title=template.get("title", "") if isinstance(template, dict) else "")
        s = work.state
        if action == "create" and row is not None:  # a retry: the meeting the first call made, unchanged
            _need(
                s.get("asked") == asked,
                f"client_ref {ref!r} is already another meeting, made with a different template, hosts or boards. Use "
                "another client_ref for a new meeting; to change that one, use its own actions.",
            )
            _need(not work.problem(), work.problem())
            return {"meeting": work.answer(ref), "already_existed": True}
        if action == "revoke_host" and who not in s["builders"]:
            _need(who in s.get("revoked", []), f"No Builder for {who!r}. Hosts: {', '.join(s['builders'])}.")
            return {"meeting": work.answer(ref), "already_revoked": True}  # a retry
        if action == "repair":
            if not work.broken() and s.get("repaired") == asked:  # a retry
                return {"meeting": work.answer(ref), "already_repaired": True}
            _need(
                work.broken(),
                "Nothing to repair. "
                + (work.down() or "The meeting is working: use add_host, revoke_host or refresh for a change."),
            )
        known = s["boards"]
        for key, name in {**({} if known else BOARDS), **renamed}.items():
            known[key] = {"name": name}
        record = _template(template, known) if template is not None or action == "create" else None
        owned = conn.execute("SELECT sites_own_host FROM lists WHERE id = ?", (list_id,)).fetchone()
        _need(
            owned["sites_own_host"] and settings.sites_content_domain(),
            "Meeting pages need their own addresses: call meeting_enable_own_address first.",
        )
        if action != "create":
            checked = {
                "repair": ("meeting", "events", "setup"),  # the Store is made afresh
                "revoke_host": ("store",),  # goes through with the others down: they are filled, and stay down
            }.get(action, ("meeting", "events", "setup", "store"))
            problem = REPAIR if action != "repair" and work.broken() else work.down(checked)
            _need(not problem, problem)
        if action == "create":
            _create(work, record, names)
            s["asked"] = asked
        elif action == "repair":
            _repair(work, record, names)
            s["repaired"] = asked
        elif action == "revoke_host":
            _revoke(work, who)
            s.setdefault("revoked", []).append(who)
        elif action == "add_host":
            _add_host(work, who)
        elif record:
            work.record(s["store"], record)
        if action != "repair":  # from here on, a repair is a new one and not a retry
            s.pop("repaired", None)
        if record:
            s["title"] = record["title"]
        strict = action != "revoke_host"
        slides = work.template(strict)["slides"]
        _need(
            "projects" in lists.apps_on(list_id) or not any(x.get("type") == "board" for x in slides),
            "Board slides need Projects GTD: ask the person to turn it on.",
        )
        work.populate(strict)
        work.save(ref)
        return {"meeting": work.answer(ref)}
