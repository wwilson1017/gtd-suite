"""Morning meetings, put together by the server from the vendored kit (meeting_kit/), so a
chat client sets one up, and changes it later, without handling page code.

A meeting is a set of Simple Sites pages (meeting_kit/guide.md) and one `meetings` row: the
caller's client_ref and a JSON state with the pages' ids (and those of Builders and Stores no
longer used, with whose they were), the hosts, the title, the boards' names and ids, and hashes of
the create and repair that made it, to know a retry. Never a key or a token: the owner key is in
`sites`, a board's in `board_links`, and neither is in any answer. The row is not content: a
restore leaves it (it is how repair finds every page) and turns every grant off. Until the Store
has a key again, every change but a revoke waits for repair (_Work.broken), which also takes down
what the restore brought back; an owner who makes a key in Sites first skips that.

Every action is one transaction: a failure anywhere leaves everything as it was, and the same
call can be sent again.
"""

import hashlib
import json
import re
from datetime import date
from pathlib import Path

from backend import board_links, boards as projects, common, db, lists, settings, sites
from backend.common import ValidationError

KIT_DIR = Path(__file__).with_name("meeting_kit")
_KIT = {p.name: p.read_text(encoding="utf-8") for p in (KIT_DIR / "kit").iterdir()}
_PAGE = '<!doctype html><meta name="robots" content="noindex"><title>{0}</title><p>{0}.</p>'
_SETTING_UP, _EMPTY = _PAGE.format("Setting up"), _PAGE.format("Nothing here")
BOARDS = {"safety": "Safety", "ofi": "OFI", "henkaten": "Henkaten"}
REPAIR = (
    "This meeting's pages or grants were removed (a restore does that). Confirm the current hosts with the owner in "
    "chat, then use action 'repair' with those hosts."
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

    def template(self) -> dict:
        """The Store's latest template. Setup saves what the owner types, so it may be bad."""
        found = [r for r in self.records(self.state["store"]) if r.get("kind") == "template"]
        _need(found, "The meeting has no saved template (its Store is gone or was cleared): send `template` too.")
        slides = found[-1].get("slides")
        _need(
            isinstance(slides, list)
            and all(isinstance(s, dict) and isinstance(s.get("board", ""), str) for s in slides),
            "The saved template has a slide that isn't valid: send a corrected `template` with refresh or repair, or "
            "ask the owner to correct it on Setup (Setup can't save while the meeting needs repair).",
        )
        return found[-1]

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
        """A page the meeting can't do without is gone, or its owner key is off (a restore does both)."""
        s = self.state
        core = (s["meeting"], s["events"], s["setup"], s["store"])
        return not (all(map(self.exists, core)) and self.row_of(s["store"])["owner_key"])

    def down(self) -> str:
        """The core pages that are there but off, and what to do; empty when all are on."""
        out = []
        for role, data in (("meeting", ""), ("events", "shared"), ("setup", ""), ("store", "owner")):
            page_id = self.state[role]
            if not self.exists(page_id):
                continue
            row, why = self.row_of(page_id), self.status(page_id)
            fix = "Ask the owner if that was meant; if not, they turn it back on in Simple Sites."
            if why == "working" and data and row["data"] != data:
                why, fix = f"set to data {row['data'] or 'off'}", f"It needs data {data}: ask the owner to set it back."
            elif why == "working" and role == "meeting" and row["password_hash"]:
                why, fix = "locked with a password", "Nothing can be published: ask the owner to unlock it."
            elif why == "not being served":
                fix = (
                    "It was suspended or has expired, and publishing it again doesn't lift that: ask the owner to "
                    "contact the site's operator (or confirm their email), or to delete the page and have you repair."
                )
            if why != "working":
                out.append(f"The {role.capitalize()} page (id {page_id}) is {why}. {fix}")
        return " ".join(out)

    def problem(self) -> str:
        return REPAIR if self.broken() else self.down()

    def new_store(self) -> None:
        self.state["store"] = self.page("store", "owner", content=_EMPTY)
        sites.owner_key_in(self.conn, self.list_id, self.state["store"], "rotate")

    def new_builder(self, host: str) -> None:
        self.state["builders"][host] = page_id = self.page("builder", "collect", host)
        sites.link_template_in(self.conn, self.list_id, page_id, self.state["meeting"])

    def retire(self, host: str) -> None:
        """Take a host's Builder down and remember whose it was: a restore can bring it back."""
        page_id = self.state["builders"].pop(host)
        self.state["retired"].append(["builder", page_id, host])
        self.take_down_of(host)

    def take_down_of(self, host: str) -> None:
        """Every Builder the host has had, but not one they have now."""
        for kind, page_id, *whose in self.state["retired"]:
            if kind == "builder" and whose == [host]:
                self.take_down(page_id)

    def take_down(self, page_id) -> None:
        """Off, and unlinked: publishing it again gives nobody Finish."""
        if self.exists(page_id):
            sites.link_template_in(self.conn, self.list_id, page_id, None)
            if self.row_of(page_id)["status"] == "published":
                sites._update_in(self.conn, self.list_id, page_id, status="unpublished")

    def board_urls(self, slides: list, asked: set | frozenset) -> dict:
        """The live link of each board the slides use, by the project id the meeting saved; a link
        that is off stays off. Only for a key this call sent (`asked`: in its template or boards,
        never the Store's) is a project without a saved id looked up by its name, or made, and
        only a project made in this call gets a new link (AGENTS.md: meeting_setup's link exception)."""
        out = {}
        for key in dict.fromkeys(s.get("board") for s in slides if isinstance(s, dict) and s.get("type") == "board"):
            known = self.state["boards"].get(key) if isinstance(key, str) else None
            if not known:
                continue  # a key the owner typed on Setup: the slide says its link is off
            sql = "SELECT * FROM boards WHERE list_id = ? AND "
            found = self.conn.execute(sql + "id = ?", (self.list_id, known.get("id"))).fetchall()
            if not found and key in asked:
                # By name only, as Projects keeps names unique (any case): a name that is a number is no id.
                found = self.conn.execute(sql + "lower(name) = lower(?)", (self.list_id, known["name"])).fetchall()
                if not found:
                    known["id"] = projects.create_board_in(
                        self.conn, self.list_id, known["name"], source="agent", client=self.client
                    )
                    out[key] = board_links.link_in(self.conn, self.list_id, known["id"], "rotate")["url"]
                    continue
            if not found:
                continue  # never made or approved here: the slide says its link is off
            _need(
                found[0]["status"] == "active",
                f'The project "{found[0]["name"]}" is archived. Ask the person to restore it in Projects or name '
                "another in boards.",
            )
            _need(
                found[0]["id"] == known.get("id")
                or board_links.link_in(self.conn, self.list_id, found[0]["id"], "get")["url"],
                f'The project "{found[0]["name"]}" has no board link turned on, and this tool turns on none for a '
                "project it didn't make. Ask the person whether to turn one on (board_link, action rotate) and send this "
                "again, or to take that board slide out of the template, or to name another project in boards.",
            )
            known["id"] = found[0]["id"]
            out[key] = board_links.link_in(self.conn, self.list_id, known["id"], "get")["url"]
        return out

    def populate(self, asked: set | frozenset = frozenset()) -> None:
        """Every page from the current kit. Meeting knows only the Events address (Preview's copy not
        even that) and the board links; Builders and Setup get the Store's; only Setup gets the key."""
        conn, list_id, state = self.conn, self.list_id, self.state
        template = self.template()
        urls = self.board_urls(template["slides"], asked)

        def view(page_id):
            return sites._view(self.row_of(page_id), False)

        def put(page_id, html):
            return sites._update_in(
                conn,
                list_id,
                page_id,
                content=html,
                fmt="html",
                by=sites.by_agent(self.client),
                keep=self.row_of(page_id)["body"] != _SETTING_UP,
            )

        store, events = view(state["store"])["data_url"], view(state["events"])["data_url"]
        deck = _inline("meeting.html", "render.js")
        put(state["meeting"], _fill(deck, BOARDS=urls, EVENTS_URL=events))
        preview = _fill(deck, BOARDS=urls, EVENTS_URL="")
        builder = _inline("builder.html", "nextup.js", "rules.js")
        for host, page_id in state["builders"].items():
            if self.exists(page_id):
                slots = {"DECK_JSON": preview, "STORE_DATA": store, "EVENTS_DATA": events, "CATALOG_JSON": None}
                put(page_id, _fill(builder, FINISH_URL=view(page_id)["finish_url"], HOST=host, **slots))
        self.populate_setup()

    def populate_setup(self) -> None:
        state, builders = self.state, self.state["builders"].items()

        def url(role):
            return sites._view(self.row_of(state[role]), False)["data_url"]

        html = _fill(
            _inline("setup.html", "nextup.js"),
            STORE_DATA=url("store"),
            EVENTS_DATA=url("events"),
            OWNER_KEY=self.row_of(state["store"])["owner_key"],
            BUILDERS_JSON=[
                {"host": host, "url": sites.address(self.row_of(i))}
                for host, i in builders
                if self.status(i, builder=True) == "working"
            ],
        )
        sites._update_in(
            self.conn,
            self.list_id,
            state["setup"],
            content=html,
            fmt="html",
            by=sites.by_agent(self.client),
            keep=self.row_of(state["setup"])["body"] != _SETTING_UP,
        )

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
    published: trust none. Keep the Store left, at a new address and under a new key, take
    everything else down, and start fresh Builders."""
    s = work.state
    dropped = [h for h, i in s["builders"].items() if h not in hosts and work.status(i, builder=True) == "working"]
    _need(  # a restore unlinks every Builder, so after one the owner's roster stands
        not dropped,
        f"{', '.join(dropped)} has a working Builder and isn't in hosts. Repair removes nobody: list every host, and "
        "use revoke_host for one the person asked to remove.",
    )
    s["retired"].append(["store", s["store"]])
    stores = [r[1] for r in s["retired"] if r[0] == "store" and work.exists(r[1])]
    if stores:
        s["store"] = stores[0]  # never two: a new one is made only when none is left
    s["retired"] = [r for r in s["retired"] if r != ["store", s["store"]] or not stores]
    _need(not work.down(), work.down())
    for role, mode in (("events", "shared"), ("meeting", "off"), ("setup", "off")):
        if not work.exists(s[role]):
            s[role] = work.page(role, mode, content=_EMPTY if role == "events" else _SETTING_UP)
    if stores:
        sites.new_address_in(work.conn, work.list_id, s["store"])
        sites.owner_key_in(work.conn, work.list_id, s["store"], "rotate")
    else:
        _need(template, "The meeting has no saved template (its Store is gone): send `template` too.")
        work.new_store()
    records = work.records(s["store"])
    ops = []
    if not any(r.get("kind") == "nextup" and r.get("op") == "roster" for r in records):
        ops.append({"kind": "nextup", "op": "roster", "hosts": hosts, "from": common.now_iso()[:10]})
    else:  # the confirmed roster is the roster: anyone else the restored history names is out
        named = [h for r in records if r.get("kind") == "nextup" for h in _named(r)]
        gone = dict.fromkeys(h for h in named if isinstance(h, str) and h not in hosts)
        ops += [{"kind": "nextup", "op": "remove", "host": h} for h in gone]
        ops += [{"kind": "nextup", "op": "add", "host": h} for h in hosts]
    for r in [*([template] if template else []), *ops]:
        work.record(s["store"], r)
    for host in list(s["builders"]):
        work.retire(host)
    for _, page_id, *_ in s["retired"]:
        work.take_down(page_id)
    for host in hosts:
        work.new_builder(host)


def _revoke(work: _Work, host: str) -> dict:
    """The host's Builder goes down and the Store moves to a new address, so their copy of the
    old one stops answering. Needs no template, project or board, and grants nothing: no key
    changes or is written, and a page that is down stays down."""
    s = work.state
    work.retire(host)
    if work.exists(s["store"]):

        def path():
            return "/{name}-{code}/data".format(**work.row_of(s["store"]))

        old = path()
        sites.new_address_in(work.conn, work.list_id, s["store"])
        for page_id in (*s["builders"].values(), s["setup"]):  # only the address: the rest of the page stays as it is
            work.conn.execute(
                "UPDATE sites SET body = replace(body, ?, ?), updated_at = ? WHERE id = ?",
                (old, path(), common.now_iso(), page_id),
            )
    return _off_next_up(work, host, always=True)


def _off_next_up(work: _Work, host: str, always: bool = False) -> dict:
    """Take the host out of Next Up (on a retry, only if it still lists them), and what the owner must know."""
    s, note = work.state, {}
    if work.exists(s["setup"]) and _js({"host": host})[:-1] in work.row_of(s["setup"])["body"]:
        note["setup"] = (
            f"Until the next refresh, Setup still lists {host}'s Builder link, which no longer opens, and offers {host} "
            "under Add host, which would put them back in Next Up. Tell the owner, and refresh if they agree."
        )
    if work.exists(s["store"]):
        listed = False
        for r in work.records(s["store"]):
            if r.get("kind") == "nextup" and r.get("op") == "roster" and isinstance(r.get("hosts"), list):
                listed = host in r["hosts"]
            elif r.get("kind") == "nextup" and r.get("host") == host and r.get("op") in ("add", "remove"):
                listed = r["op"] == "add"
        if not (listed or always):
            return note
        try:
            work.record(s["store"], {"kind": "nextup", "op": "remove", "host": host})
        except sites.DataFull:
            note["next_up"] = (
                f"{host} is removed, but Next Up still lists them, because page data is full. The owner frees space by "
                "clearing other pages they no longer need in Simple Sites, never the Store: Clear all on the page with "
                f"id {s['store']} destroys the meeting's template, hosts and history. Then they take {host} out of the "
                "rotation on Setup. If the Store itself is at its limit of records, clearing other pages doesn't help."
            )
    return note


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
    anything is made, and all of it is one transaction: a refusal leaves nothing half done."""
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
    # Taking a host's access away works on a full account too.
    with db.transaction(check_text=action != "revoke_host") as conn:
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
        if action == "revoke_host":
            if who not in s["builders"]:
                _need(
                    any(r[2:] == [who] for r in s["retired"]),
                    f"No Builder for {who!r}. Hosts: {', '.join(s['builders'])}.",
                )
                work.take_down_of(who)  # a retry, or one of their Builders was turned back on
                note = _off_next_up(work, who)  # the owner may have added them back on Setup
                return {"meeting": work.answer(ref), "already_revoked": True, **note}
            note = _revoke(work, who)
            s.pop("repaired", None)
            work.save(ref)
            return {"meeting": work.answer(ref), **note}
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
            same = key in known and known[key]["name"].lower() == name.lower()
            known[key] = {**known[key], "name": name} if same else {"name": name}  # a rename drops the saved id
        record = _template(template, known) if template is not None or action == "create" else None
        owned = conn.execute("SELECT sites_own_host FROM lists WHERE id = ?", (list_id,)).fetchone()
        _need(
            owned["sites_own_host"] and settings.sites_content_domain(),
            "Meeting pages need their own addresses: call meeting_enable_own_address first.",
        )
        if action not in ("create", "repair"):
            _need(not work.problem(), work.problem())
        if action == "create":
            _create(work, record, names)
            s["asked"] = asked
        elif action == "repair":
            _repair(work, record, names)
            s["repaired"] = asked
        elif action == "add_host":
            _add_host(work, who)
        elif record:
            work.record(s["store"], record)
        if action != "repair":  # from here on, a repair is a new one and not a retry
            s.pop("repaired", None)
        if record:
            s["title"] = record["title"]
        slides = work.template()["slides"]
        _need(
            "projects" in lists.apps_on(list_id) or not any(x.get("type") == "board" for x in slides),
            "Board slides need Projects GTD: ask the person to turn it on.",
        )
        sent = {x.get("board") for x in record["slides"]} if record else set()
        work.populate(sent | set(renamed))
        work.save(ref)
        return {"meeting": work.answer(ref)}
