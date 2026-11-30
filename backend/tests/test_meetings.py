"""Morning meetings assembled by the server (meetings.py), over the agent link."""

import copy
import json
import re
import threading
from urllib.parse import urlsplit

import pytest
from fastmcp.exceptions import ToolError

from backend import backup, board_links, boards, db, keys, meetings, sites
from backend.common import NotFoundError, ValidationError
from backend.tests.conftest import confirm_list, only, turn_on
from backend.tests.test_mcp import anyio_backend, app, call, connect, http  # noqa: F401 (fixtures)
from backend.tests.test_sites import acct, served  # noqa: F401 (fixtures)
from scripts import admin, restore_list

EVIL = '</script><script>alert("x")</script>'
TEMPLATE = {
    "title": "Morning " + EVIL,
    "schedule": [1, 2, 3, 4, 5],
    "from": "2026-12-01",
    "slides": [
        {"type": "text", "title": "Good morning", "filled_by": "host"},
        {"type": "board", "title": EVIL, "board": "safety", "filled_by": "board"},
        {"type": "text", "title": "Waste", "filled_by": "rotating", "items": ["Defects", "Waiting"]},
        {"type": "text", "title": "Thank you", "nextup": True, "filled_by": "done"},
    ],
}
ANA, ODD = "Ana", "__FINISH_URL__"


@pytest.fixture()
def lid(acct, monkeypatch):  # noqa: F811
    monkeypatch.setenv("SITES_CONTENT_DOMAIN", "content.example")
    monkeypatch.setattr(sites, "FILL_SECONDS", 0)
    confirm_list(acct["id"])
    turn_on(acct["id"], "projects")
    with db.transaction() as conn:
        conn.execute("UPDATE lists SET sites_own_host = 1 WHERE id = ?", (acct["id"],))
    return acct["id"]


def run(lid, action, **kw):
    return meetings.run(lid, action, client_ref="daily", **kw)["meeting"]


def create(lid, **kw):
    return run(lid, "create", **{"template": copy.deepcopy(TEMPLATE), "hosts": [ANA, ODD], **kw})


def state(lid):
    return json.loads(db.get_db().execute("SELECT state FROM meetings WHERE list_id = ?", (lid,)).fetchone()[0])


def html(lid, page_id):
    return sites.get_site(lid, page_id)["content"]


def row(page_id):
    return dict(db.get_db().execute("SELECT * FROM sites WHERE id = ?", (page_id,)).fetchone())


def records(lid, page_id):
    return [r["data"] for r in sites.read_data(lid, page_id)["records"]]


def tokens():
    return [r[0] for r in db.get_db().execute("SELECT token FROM board_links")]


def finish(page_id, record, **kw):
    name = row(page_id)
    path = f"{name['name']}-{name['code']}"
    return sites.finish(path, json.dumps(record).encode(), **kw)


def everything():
    """Every row an action could touch, to compare."""
    tables = ("sites", "site_data", "site_data_fields", "boards", "board_columns", "board_links", "meetings", "events")
    return {t: [tuple(r) for r in db.get_db().execute(f"SELECT * FROM {t} ORDER BY rowid")] for t in tables}


def broken(lid):
    """As a restore leaves it: the owner key and every grant off."""
    with db.transaction() as conn:
        conn.execute("UPDATE sites SET owner_key = NULL, fills = NULL WHERE list_id = ?", (lid,))


def check_pages(lid):
    """Every page filled, safe, and holding only what it may."""
    s = state(lid)
    key, (token, *_) = row(s["store"])["owner_key"], tokens()
    store, events = sites.get_site(lid, s["store"])["data_url"], sites.get_site(lid, s["events"])["data_url"]
    pages = {p: html(lid, p) for p in (s["meeting"], s["setup"], *s["builders"].values())}
    for page in pages.values():
        # ODD is a host's name that looks like a slot; FINISH below proves that slot was filled.
        assert not re.search(r'"__[A-Z_]+__"', page.replace(json.dumps(ODD), ""))
        assert "_JS*/" not in page and EVIL not in page and "Setting up" not in page
    assert key and key in pages[s["setup"]] and all(key not in h for p, h in pages.items() if p != s["setup"])
    assert store not in pages[s["meeting"]] and events in pages[s["meeting"]] and token in pages[s["meeting"]]
    assert pages[s["meeting"]].count(sites.RECORD_SLOT) == 1
    for host, p in s["builders"].items():
        assert row(p)["fills"] == s["meeting"] and store in pages[p] and token in pages[p]
        assert f"HOST = {meetings._js(host)};" in pages[p]
        assert f"FINISH = {json.dumps(sites.get_site(lid, p)['finish_url'])}" in pages[p]
        deck = json.loads(re.search(r'id="deck">(.*?)</script>', pages[p], re.S)[1])
        assert 'EVENTS = ""' in deck and key not in deck
    return s


def test_create_makes_filled_pages_and_a_finish_publishes(lid):
    made = create(lid, boards={"safety": "Shop " + EVIL}, hosts=[ANA, ODD, EVIL])
    s = check_pages(lid)
    assert [b["host"] for b in made["builders"]] == [ANA, ODD, EVIL]
    assert [r["kind"] for r in records(lid, s["store"])] == ["template", "nextup"]
    assert records(lid, s["store"])[1] == {
        "kind": "nextup",
        "op": "roster",
        "hosts": [ANA, ODD, EVIL],
        "from": "2026-12-01",
    }
    assert [row(s[p])["data"] for p in ("store", "events", "meeting", "setup")] == ["owner", "shared", "", ""]
    assert [b["name"] for b in boards.list_boards(lid)] == ["Shop " + EVIL]
    done = finish(s["builders"][ANA], {"date": "2026-12-01", "host": ANA, "slides": []})
    assert run(lid, "refresh")["published"] == [{"date": "2026-12-01", "address": done["url"], "status": "published"}]


def test_a_retry_makes_nothing_and_a_second_meeting_reuses_the_board(lid):
    first = create(lid)
    before = everything()
    assert create(lid) == first
    for kw in ({"hosts": ["Someone else"]}, {"template": {**TEMPLATE, "title": "x"}}, {"boards": {"ofi": "x"}}):
        with pytest.raises(ValidationError, match="already another meeting") as refused:
            create(lid, **kw)
        assert "http" not in str(refused.value) and everything() == before
    meetings.run(lid, "create", client_ref="other", template=TEMPLATE, hosts=["Cy"])
    assert len(tokens()) == 1 and len(meetings.run(lid, "get")["meetings"]) == 2


@pytest.mark.parametrize("action", ["create", "refresh", "add_host", "repair"])
def test_a_failure_anywhere_changes_nothing_and_the_retry_works(lid, monkeypatch, action):
    """Every write function fails on each of its calls in turn; each time, nothing at all is left."""
    kw = {"refresh": {"template": TEMPLATE}, "add_host": {"host": "Cy"},
          "repair": {"hosts": [ANA]}, "create": {"template": TEMPLATE, "hosts": [ANA]}}[action]  # fmt: skip
    if action != "create":
        create(lid)
    if action == "repair":
        broken(lid)
    before, failures = everything(), 0
    for module, name in ((sites, "_publish_in"), (sites, "_update_in"), (sites, "_add_record_in"),
                         (sites, "owner_key_in"), (sites, "link_template_in"), (board_links, "link_in")):  # fmt: skip
        real = getattr(module, name)
        for nth in range(1, 30):
            calls = []

            def failing(*a, _real=real, _calls=calls, _nth=nth, **k):
                _calls.append(1)
                if len(_calls) == _nth:
                    raise RuntimeError("stop here")
                return _real(*a, **k)

            with monkeypatch.context() as m:
                m.setattr(module, name, failing)
                if nth > 12:
                    break
                try:
                    run(lid, action, **kw)
                except RuntimeError:
                    failures += 1
                    assert everything() == before, (name, nth)
                    continue
            break  # fewer calls than nth: it went through, so this function is done
        with db.transaction() as conn:  # put the account back for the next function
            if everything() != before:
                _reset(conn, before)
    assert failures >= 3
    run(lid, action, **kw)
    check_pages(lid)


def _reset(conn, rows):
    for table in (
        "meetings",
        "board_links",
        "site_data_fields",
        "site_data",
        "events",
        "board_columns",
        "boards",
        "sites",
    ):
        conn.execute(f"DELETE FROM {table}")
    for table in (
        "sites",
        "boards",
        "board_columns",
        "board_links",
        "site_data",
        "site_data_fields",
        "events",
        "meetings",
    ):
        for r in rows[table]:
            conn.execute(f"INSERT INTO {table} VALUES ({', '.join('?' * len(r))})", r)


BAD = [
    ({"hosts": []}, "hosts must list"),
    ({"hosts": ["Ana", "ana "]}, "different name"),
    ({"hosts": ["A\nB"]}, "A host is a name"),
    ({"template": None}, "template needs"),
    ({"template": {**TEMPLATE, "from": "soon"}}, "template.from"),
    ({"template": {**TEMPLATE, "schedule": [7]}}, "schedule"),
    ({"template": {**TEMPLATE, "schedule": []}}, "schedule"),
    ({"boards": {"Safety!": "x"}}, "boards must map"),
    ({"host": "Ana"}, "does not take host"),
    *(
        ({"template": {**TEMPLATE, "slides": [s]}}, text)
        for s, text in (
            ("words", "type must be"),
            ({"type": "text", "body": "x"}, "unknown fields body"),
            ({"type": "text", "when": "weekly"}, "when must be"),
            ({"type": "text", "when": [9]}, "when must be"),
            ({"type": "text", "filled_by": "rotating"}, "needs items"),
            ({"type": "board", "board": "sales"}, "board must be"),
            ({"type": "board", "board": ["x"]}, "board must be"),
            ({"type": "text", "filled_by": ["host"]}, "filled_by must be"),
            ({"type": "today", "section": "mail"}, "section must be"),
            ({"type": "video", "filled_by": "video"}, "needs youtube"),
            ({"type": "video", "youtube": "https://evil.example/"}, "not an address"),
            ({"type": "picture", "src": "javascript:alert(1)"}, "not an address"),
            ({"type": "text", "pictures": ["x"]}, "at most 4 pictures"),
        )
    ),
]


@pytest.mark.parametrize("kw,text", BAD, ids=[t for _, t in BAD])
def test_bad_input_is_refused_before_anything_is_made(lid, kw, text):
    before = everything()
    with pytest.raises(ValidationError, match=re.escape(text)):
        create(lid, **kw)
    assert everything() == before


def test_the_account_must_be_ready(lid):
    before = everything()
    only(lid, "todo", "sites")
    with pytest.raises(ValidationError, match="Projects GTD"):
        create(lid)
    turn_on(lid, "projects")
    board = boards.create_board(lid, "Safety")["id"]
    boards.update_board(lid, board, {"status": "archived"})
    with pytest.raises(ValidationError, match="archived"):
        create(lid)
    with db.transaction() as conn:
        conn.execute("UPDATE lists SET sites_own_host = 0 WHERE id = ?", (lid,))
    with pytest.raises(ValidationError, match="meeting_enable_own_address"):
        create(lid)
    assert everything()["sites"] == before["sites"] and not everything()["meetings"]


def test_refresh_saves_a_template_and_mints_a_link_where_one_is_off(lid):
    create(lid)
    board = boards.list_boards(lid)[0]["id"]
    boards.update_board(lid, board, {"name": "Shop floor"})  # renamed: still the same board
    old = tokens()
    board_links.link(lid, board, "off")
    key = row(state(lid)["store"])["owner_key"]
    made = run(lid, "refresh", template={**TEMPLATE, "title": "New"})
    assert tokens() != old and len(boards.list_boards(lid)) == 1 and made["title"] == "New"
    s = check_pages(lid)
    assert row(s["store"])["owner_key"] == key
    assert [r["title"] for r in records(lid, s["store"]) if r["kind"] == "template"] == [TEMPLATE["title"], "New"]


def test_add_host_and_its_retry(lid):
    create(lid)
    made = run(lid, "add_host", host="Cy")
    assert [b["host"] for b in made["builders"]] == [ANA, ODD, "Cy"]
    assert run(lid, "add_host", host="Cy")["builders"] == made["builders"]
    s = check_pages(lid)
    assert records(lid, s["store"])[-1] == {"kind": "nextup", "op": "add", "host": "Cy"}
    with pytest.raises(ValidationError, match="different name"):
        run(lid, "add_host", host="cy")


def test_revoke_moves_the_store(lid):
    create(lid)
    old = state(lid)
    old_key = row(old["store"])["owner_key"]
    sites.add_record(old["store"], "owner", {"kind": "nextup", "op": "out", "host": ANA}, list_id=lid)
    for n in (1, 2):
        sites.add_record(old["store"], "owner", {"kind": "today", "n": n}, list_id=lid)
        sites.add_record(old["store"], "owner", {"kind": "ideas", "n": n}, list_id=lid)
    run(lid, "revoke_host", host=ODD)
    s = check_pages(lid)
    assert list(s["builders"]) == [ANA] and s["store"] != old["store"] and row(s["store"])["owner_key"] != old_key
    assert [row(old["store"])["status"], row(old["builders"][ODD])["status"]] == ["unpublished"] * 2
    with pytest.raises(NotFoundError):
        finish(old["builders"][ODD], {"date": "2026-12-01"})
    assert [(r["kind"], r.get("op") or r.get("n")) for r in records(lid, s["store"])] == [
        ("template", None), ("nextup", "roster"), ("nextup", "out"), ("nextup", "remove"), ("today", 2), ("ideas", 2),
    ]  # fmt: skip
    before = everything()
    again = meetings.run(lid, "revoke_host", client_ref="daily", host=ODD)  # a retry
    assert again["already_revoked"] is True and everything() == before
    with pytest.raises(ValidationError, match="No Builder"):
        run(lid, "revoke_host", host="Nobody")
    run(lid, "add_host", host=ODD)
    run(lid, "revoke_host", host=ODD)  # back, and revoked again: not taken for the retry
    assert list(check_pages(lid)["builders"]) == [ANA]


def test_a_restore_turns_every_grant_off_until_repair(lid, capsys):
    create(lid)
    snapshot = backup.snapshot()
    run(lid, "revoke_host", host=ODD)
    run(lid, "add_host", host="Cy")
    after = state(lid)
    restore_list.restore(snapshot, lid, db.db_path())
    assert tokens() == [] and not db.get_db().execute("SELECT 1 FROM sites WHERE fills OR owner_key").fetchone()
    before = everything()
    for action, kw in (("refresh", {}), ("add_host", {"host": "Di"}),
                       ("create", {"template": TEMPLATE, "hosts": [ANA, ODD]})):  # fmt: skip
        with pytest.raises(ValidationError, match="repair"):
            run(lid, action, **kw)
    assert everything() == before  # nothing was turned back on
    (listed,) = meetings.run(lid, "get")["meetings"]
    assert listed["needs"] == "repair" and "http" not in json.dumps(listed)
    made = run(lid, "repair", hosts=[ANA, "Cy"])
    s = check_pages(lid)
    assert [b["host"] for b in made["builders"]] == [ANA, "Cy"] and s["builders"][ANA] not in after["builders"].values()
    live = [r["id"] for r in sites.list_sites(lid) if r["status"] == "published"]
    assert sorted(live) == sorted([s["meeting"], s["events"], s["setup"], s["store"], *s["builders"].values()])
    ops = [(r["op"], r.get("host")) for r in records(lid, s["store"]) if r["kind"] == "nextup"]
    assert ops == [("roster", None), ("remove", ODD), ("add", ANA), ("add", "Cy")]
    finish(s["builders"]["Cy"], {"date": "2026-12-01"})


def test_repair_after_a_restore_from_before_the_meeting(lid, capsys):
    snapshot = backup.snapshot()
    create(lid)
    restore_list.restore(snapshot, lid, db.db_path())
    sites.publish(lid, "# Someone else's page")  # ids are never reused
    with pytest.raises(ValidationError, match="send the template"):
        run(lid, "repair", hosts=[ANA])
    run(lid, "repair", hosts=[ANA], template=TEMPLATE)
    s = check_pages(lid)
    assert [r["kind"] for r in records(lid, s["store"])] == ["template", "nextup"]


def test_the_row_goes_with_the_account(lid):
    create(lid)
    with db.transaction() as conn:
        for table in admin._LIST_TABLES:
            conn.execute(f"DELETE FROM {table} WHERE list_id = ?", (lid,))
        conn.execute("DELETE FROM lists WHERE id = ?", (lid,))
    assert not db.get_db().execute("SELECT 1 FROM meetings").fetchone()


@pytest.mark.anyio
async def test_over_mcp_and_commands_with_no_key_or_token_in_any_answer(connect, http, lid, acct):  # noqa: F811
    answers = []
    async with connect(f"http://testserver{acct['path']}") as c:
        kw = {"client_ref": "daily"}
        for args in (
            {"action": "create", "template": TEMPLATE, "hosts": [ANA, ODD], **kw},
            {"action": "refresh", **kw},
            {"action": "add_host", "host": "Cy", **kw},
            {"action": "revoke_host", "host": ODD, **kw},
            {"action": "repair", "hosts": [ANA, "Cy"], **kw},
            {"action": "repair", "hosts": [ANA, "Cy"], **kw},
            {"action": "get"},
        ):
            if len(answers) == 4:
                broken(lid)
            before = [r[0] for r in db.get_db().execute("SELECT owner_key FROM sites WHERE owner_key IS NOT NULL")]
            answers.append((json.dumps(await call(c, "meeting_setup", **args)), before))
            store_key = [r[0] for r in db.get_db().execute("SELECT owner_key FROM sites WHERE owner_key IS NOT NULL")]
            for secret in {*before, *store_key, *tokens()}:
                assert secret not in answers[-1][0], args["action"]
            assert "data_url" not in answers[-1][0] and "finish_url" not in answers[-1][0]
        with pytest.raises(ToolError, match="No meeting") as refused:
            await c.call_tool("meeting_setup", {"action": "refresh", "client_ref": "nope"})
        assert not any(t in str(refused.value) for t in tokens())
    res = await http.post(f"{acct['path']}?cmd=MEETING_SETUP", json={"action": "get"})
    assert res.status_code == 200 and not any(t in res.text for t in tokens())
    assert (await http.get(f"{acct['path']}?cmd=MEETING_SETUP")).status_code == 405
    res = await http.post(f"{acct['path']}?cmd=MEETING_SETUP", json={"action": "get", "client": "you"})
    assert res.status_code == 400
    page = urlsplit(json.loads(answers[0][0])["meeting"]["builders"][0]["address"])
    assert page.netloc.endswith(".content.example")


@pytest.mark.anyio
async def test_only_the_main_link(connect, http, lid, acct):  # noqa: F811
    create(lid)
    before = everything()
    key = keys.create(lid, "Helper", app="all", access="write")["key"]
    headers = {"Authorization": f"Bearer {key}"}
    for args in ({"action": "get"}, {"action": "refresh", "client_ref": "daily"}):
        async with connect("http://testserver/mcp", headers=headers) as c:
            assert "meeting_setup" not in {t.name for t in await c.list_tools()}
            with pytest.raises(ToolError, match="main agent link"):
                await c.call_tool("meeting_setup", args)
        res = await http.post("/api/v1/tools/meeting_setup", headers=headers, json=args)
        assert res.status_code == 403 and "main agent link" in res.json()["error"]
    # Commands run on the main link alone: a key there, as a bearer or in the path, reaches none of them.
    body = {"action": "refresh", "client_ref": "daily"}
    for path, h in (("/mcp?cmd=MEETING_SETUP", headers), (f"/link/{key}?cmd=MEETING_SETUP", {})):
        res = await http.post(path, headers=h, json=body)
        assert res.status_code >= 400 and "builders" not in res.text
    assert everything() == before


@pytest.mark.anyio
async def test_finish_and_fill_can_refuse_to_replace_a_deck(connect, http, lid, acct):  # noqa: F811
    s = (create(lid), state(lid))[1]
    page = urlsplit(sites.get_site(lid, s["builders"][ANA])["finish_url"])
    headers = {"Host": page.netloc, "Origin": "https://builder.content.example"}

    async def post(query, text):
        record = {"date": "2026-12-01", "slides": [{"type": "text", "text": text}]}
        return await http.post(page.path + query, headers=headers, content=json.dumps(record))

    first = await post("?new=1", "one")
    assert first.status_code == 200
    held = records(lid, s["builders"][ANA])
    refused = await post("?new=1", "two")
    assert refused.status_code == 409 and refused.json()["exists"] is True and "url" not in refused.json()
    assert refused.headers["access-control-allow-origin"] == "*" and records(lid, s["builders"][ANA]) == held
    out = db.get_db().execute("SELECT site_id FROM template_outputs").fetchone()[0]
    assert '"one"' in html(lid, out)
    assert (await post("", "three")).json()["url"] == first.json()["url"]  # an old Builder, or Replace it
    assert '"three"' in html(lid, out)
    async with connect(f"http://testserver{acct['path']}") as c:
        record = {"date": "2026-12-01", "host": ANA, "slides": []}
        with pytest.raises(ToolError, match="already has a deck"):
            await c.call_tool("site_fill", {"template": s["meeting"], "record": record, "new": True})
        assert '"three"' in html(lid, out)
        assert (await call(c, "site_fill", template=s["meeting"], record=record))["site_id"] == out
    link = f"{acct['path']}?cmd=SITE_FILL&id={s['meeting']}"
    res = await http.post(link, json={"record": record, "new": True})
    assert res.status_code == 400 and "already has a deck" in res.json()["error"]
    assert (await http.post(link, json={"record": record, "new": "yes"})).status_code == 400


# ── Pages the owner took down, hostile values, and what a revoke does regardless ──


def unpublish(lid, page_id):
    sites.update(lid, page_id, status="unpublished")


def test_repair_is_refused_while_the_meeting_works(lid):
    create(lid, hosts=[ANA, "Ben", "Cy"])
    before = everything()
    for hosts in ([ANA], [ANA, "Ben", "Cy"]):
        with pytest.raises(ValidationError, match="Nothing to repair"):
            run(lid, "repair", hosts=hosts)
    assert everything() == before
    broken(lid)
    run(lid, "repair", hosts=[ANA, "Ben"])
    before = everything()
    again = meetings.run(lid, "repair", client_ref="daily", hosts=[ANA, "Ben"])
    assert again["already_repaired"] is True and everything() == before
    with pytest.raises(ValidationError, match="Nothing to repair"):
        run(lid, "repair", hosts=[ANA])
    run(lid, "revoke_host", host="Ben")
    with pytest.raises(ValidationError, match="Nothing to repair"):  # no longer that repair's retry
        run(lid, "repair", hosts=[ANA, "Ben"])


@pytest.mark.parametrize("role", ["meeting", "events", "setup", "store"])
def test_repair_when_a_core_page_is_gone(lid, role):
    create(lid)
    sites.delete_site(lid, state(lid)[role])
    assert meetings.run(lid, "get")["meetings"][0]["needs"] == "repair"
    run(lid, "repair", hosts=[ANA, ODD], template=TEMPLATE)
    check_pages(lid)


@pytest.mark.parametrize("how", ["missing", "unpublished", "unlinked from the meeting", "saving is off"])
def test_one_builder_down_does_not_lock_the_meeting(lid, how):
    create(lid, hosts=[ANA, "Ben", "Cy"])
    ben = state(lid)["builders"]["Ben"]
    if how == "missing":
        sites.delete_site(lid, ben)
    elif how == "unpublished":
        unpublish(lid, ben)
    elif how == "saving is off":
        sites.update(lid, ben, data="off")
    else:
        sites.link_template(lid, ben, None)
    held = lambda: how != "missing" and [row(ben)[k] for k in ("status", "fills", "data")]  # noqa: E731
    before = held()
    for made in (run(lid, "refresh"), run(lid, "add_host", host="Di"), meetings.run(lid, "get")["meetings"][0]):
        shown = {b["host"]: b for b in made["builders"]}
        assert shown["Ben"] == {"host": "Ben", "id": ben, "not_working": how} and shown[ANA]["address"]
    assert held() == before  # never relinked or republished
    assert '"Ben"' not in re.search(r'id="cfg">(.*?)</script>', html(lid, state(lid)["setup"]))[1]
    with pytest.raises(ValidationError, match=how):
        run(lid, "add_host", host="Ben")
    made = run(lid, "revoke_host", host="Ben")
    assert [b["host"] for b in made["builders"]] == [ANA, "Cy", "Di"]
    assert run(lid, "add_host", host="Ben")["builders"][-1]["address"]


@pytest.mark.parametrize("role", ["meeting", "events", "setup", "store"])
def test_a_core_page_the_owner_took_down_refuses_and_is_named(lid, role):
    create(lid)
    page = state(lid)[role]
    unpublish(lid, page)
    before = everything()
    for action, kw in (("refresh", {}), ("add_host", {"host": "Di"}), ("repair", {"hosts": [ANA, ODD]}),
                       ("create", {"template": TEMPLATE, "hosts": [ANA, ODD]})):  # fmt: skip
        with pytest.raises(
            ValidationError, match=rf"The {role.capitalize()} page \(id {page}\) is unpublished.*Simple"
        ):
            run(lid, action, **kw)
    (listed,) = meetings.run(lid, "get")["meetings"]
    assert "unpublished" in listed["problem"] and "needs" not in listed and "http" not in json.dumps(listed)
    assert everything() == before
    answer = meetings.run(lid, "revoke_host", client_ref="daily", host=ODD)  # goes through all the same
    assert row(page)["status"] == "unpublished" and ("paused" in answer) == (role == "store")


def test_repair_leaves_a_core_page_the_owner_took_down(lid):
    create(lid)
    broken(lid)
    unpublish(lid, state(lid)["meeting"])
    before = everything()
    with pytest.raises(ValidationError, match="Meeting page .* is unpublished"):
        run(lid, "repair", hosts=[ANA])
    assert everything() == before


def test_a_locked_meeting_page_is_named(lid):
    create(lid)
    with db.transaction() as conn:
        conn.execute("UPDATE sites SET password_hash = 'x' WHERE id = ?", (state(lid)["meeting"],))
    with pytest.raises(ValidationError, match="has a password"):
        run(lid, "refresh")


CUTS = ["page cap", "data cap", "crash", "broken", "bad template", "own address off"]


@pytest.mark.parametrize("why", CUTS)
def test_a_revoke_that_cannot_finish_still_cuts_the_host_off(lid, monkeypatch, why):
    create(lid, hosts=[ANA, "Ben", ODD])
    s = state(lid)
    old_key, old_store = row(s["store"])["owner_key"], s["store"]
    with monkeypatch.context() as m:
        if why == "page cap":
            held = len(sites.list_sites(lid))
            m.setattr(sites.common, "site_caps_for", lambda *a: (held, 0))
        elif why == "data cap":
            m.setattr(sites.common, "site_data_caps_for", lambda *a: (1, 1000))
        elif why == "crash":
            m.setattr(meetings._Work, "populate", lambda *a: 1 / 0)
        elif why == "broken":
            broken(lid)
        elif why == "bad template":
            sites.add_record(s["store"], "owner", {"kind": "template", "slides": 5}, list_id=lid)
        else:
            sites_own(lid, 0)
        answer = meetings.run(lid, "revoke_host", client_ref="daily", host=ODD)
    assert answer["cut_off"] == ODD and "paused for EVERY host" in answer["paused"] and "http" not in str(answer)
    assert "repair" in answer["meeting"]["needs"] and "division" not in str(answer)
    expected = {"page cap": "pages, the limit", "data cap": "Page data is full", "crash": "unexpected error"}
    assert expected.get(why, "") in answer["paused"] and f"id {old_store}" in answer["paused"]
    assert [row(i)["status"] for i in (s["builders"][ODD], old_store)] == ["unpublished"] * 2
    assert row(old_store)["owner_key"] is None and old_key
    for host in s["builders"]:
        with pytest.raises((NotFoundError, ValidationError)):
            finish(s["builders"][host], {"date": "2026-12-01"})
    before = everything()
    again = meetings.run(lid, "revoke_host", client_ref="daily", host=ODD)  # a retry
    assert again["already_revoked"] and again["meeting"]["needs"] == "repair" and everything() == before
    sites_own(lid, 1)
    with pytest.raises(ValidationError, match="repair"):
        run(lid, "refresh")
    run(lid, "repair", hosts=[ANA, "Ben"], **({"template": TEMPLATE} if why == "bad template" else {}))
    now = check_pages(lid)
    assert list(now["builders"]) == [ANA, "Ben"] and now["store"] != old_store
    assert {"kind": "nextup", "op": "remove", "host": ODD} in records(lid, now["store"])
    finish(now["builders"]["Ben"], {"date": "2026-12-01"})


def sites_own(lid, on):
    with db.transaction() as conn:
        conn.execute("UPDATE lists SET sites_own_host = ? WHERE id = ?", (on, lid))


def test_a_refused_revoke_of_nobody_cuts_nothing(lid):
    create(lid)
    before = everything()
    for kw in ({"host": "Nobody"}, {"host": ANA, "client_ref": "nope"}, {"host": ANA, "template": TEMPLATE}):
        with pytest.raises(ValidationError):
            meetings.run(lid, "revoke_host", **{"client_ref": "daily", **kw})
    assert everything() == before


@pytest.mark.parametrize("bad", [{"type": "board", "board": ["x"]}, "words"])
def test_a_bad_saved_slide_is_refused_and_never_blocks_a_revoke(lid, bad):
    create(lid)
    template = {"kind": "template", **TEMPLATE, "slides": [*TEMPLATE["slides"], bad]}
    sites.add_record(state(lid)["store"], "owner", template, list_id=lid)
    for action, kw in (("refresh", {}), ("add_host", {"host": "Di"})):
        with pytest.raises(ValidationError, match="saved template"):
            run(lid, action, **kw)
    answer = meetings.run(lid, "revoke_host", client_ref="daily", host=ODD)
    assert "paused" not in answer and list(check_pages(lid)["builders"]) == [ANA]
    run(lid, "refresh", template=TEMPLATE)


@pytest.mark.parametrize("hosts", [5, "Ana", {"a": 1}, [["x"]]])
def test_a_bad_saved_roster_does_not_stop_a_repair(lid, hosts):
    create(lid)
    sites.add_record(state(lid)["store"], "owner", {"kind": "nextup", "op": "roster", "hosts": hosts}, list_id=lid)
    broken(lid)
    run(lid, "repair", hosts=[ANA])
    check_pages(lid)


@pytest.mark.parametrize(
    "kw",
    [{"client_ref": "x\ud800"}, {"boards": {"safety": "x\ud800"}}, {"hosts": ["x\ud800"]}, {"action": "\ud800"},
     {"template": {**TEMPLATE, "title": "\ud800"}},
     {"template": {**TEMPLATE, "slides": [{"type": ["x"]}]}}, {"template": {**TEMPLATE, "slides": [{"type": {}}]}},
     {"action": ["create"]}, {"client_ref": ["x"]}, {"hosts": {"a": 1}}, {"boards": ["x"]}, {"template": "x"}],
)  # fmt: skip
def test_a_hostile_value_is_a_plain_refusal(lid, kw):
    before = everything()
    args = {"action": "create", "client_ref": "daily", "template": TEMPLATE, "hosts": [ANA], **kw}
    with pytest.raises(ValidationError, match="Nothing was changed") as refused:
        meetings.run(lid, args.pop("action"), **args)
    str(refused.value).encode()
    assert everything() == before


def test_two_creates_at_once_make_one_meeting(lid):
    gate, answers = threading.Barrier(2), []

    def go():
        gate.wait()
        try:
            kw = {"client_ref": "daily", "template": copy.deepcopy(TEMPLATE), "hosts": [ANA, ODD]}
            answers.append(meetings.run(lid, "create", **kw))
        except Exception as e:  # noqa: BLE001  shown by the assert below
            answers.append(e)

    threads = [threading.Thread(target=go) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(30)
    assert all(isinstance(a, dict) for a in answers), answers
    assert answers[0]["meeting"] == answers[1]["meeting"]
    assert sorted("already_existed" in a for a in answers) == [False, True]
    assert len(everything()["meetings"]) == 1 and len(sites.list_sites(lid)) == 6
    check_pages(lid)


SLOTS = {
    "meeting.html": ["BOARDS", "EVENTS_URL"],
    "builder.html": ["DECK_JSON", "STORE_DATA", "EVENTS_DATA", "CATALOG_JSON", "FINISH_URL", "HOST"],
    "setup.html": ["STORE_DATA", "EVENTS_DATA", "OWNER_KEY", "BUILDERS_JSON"],
}


def test_each_slot_is_in_the_kit_exactly_once():
    for name, slots in SLOTS.items():
        text = meetings._KIT[name]
        assert [text.count(f'"__{slot}__"') for slot in slots] == [1] * len(slots), name
        assert sorted(re.findall(r'"__([A-Z_]+)__"', text)) == sorted(slots), name
        for script in ("RENDER", "NEXTUP", "RULES"):
            expected = {"meeting.html": ["RENDER"], "builder.html": ["NEXTUP", "RULES"], "setup.html": ["NEXTUP"]}
            assert text.count(f"/*{script}_JS*/") == (script in expected[name]), (name, script)


@pytest.mark.anyio
async def test_a_chat_client_goes_from_own_address_to_a_published_deck(connect, acct, monkeypatch):  # noqa: F811
    monkeypatch.setenv("SITES_CONTENT_DOMAIN", "content.example")
    confirm_list(acct["id"])
    turn_on(acct["id"], "projects")
    async with connect(f"http://testserver{acct['path']}") as c:
        kw = {"action": "create", "client_ref": "daily", "template": TEMPLATE, "hosts": [ANA, ODD]}
        with pytest.raises(ToolError, match="meeting_enable_own_address"):
            await c.call_tool("meeting_setup", kw)
        assert (await call(c, "meeting_enable_own_address"))["sites_own_host"] is True
        made = (await call(c, "meeting_setup", **kw))["meeting"]
        record = {"date": "2026-12-01", "host": ANA, "slides": []}
        out = await call(c, "site_fill", template=made["meeting_id"], record=record, new=True)
        listed = (await call(c, "meeting_setup", action="get"))["meetings"][0]
    assert listed["published"] == [{"date": "2026-12-01", "address": out["url"], "status": "published"}]
    check_pages(acct["id"])


def test_a_chat_revoke_of_a_meeting_made_another_way(lid):
    """The guide's way for a meeting meeting_setup doesn't know: take its Builder and Store down."""
    create(lid)
    s = state(lid)
    path = f"{row(s['store'])['name']}-{row(s['store'])['code']}"
    with db.transaction() as conn:
        conn.execute("DELETE FROM meetings")
    assert sites.page_data(path, [])["records"]
    for page in (s["builders"][ODD], s["store"]):
        assert "Morning meeting" in row(page)["note"]  # how the guide says to find them
        unpublish(lid, page)
    with pytest.raises(NotFoundError):
        finish(s["builders"][ODD], {"date": "2026-12-01"})
    with pytest.raises(NotFoundError):
        sites.page_data(path, [])
    create(lid, hosts=[ANA])
