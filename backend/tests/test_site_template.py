"""Templates others fill in (sites.finish, sites.fill_template), owner-keyed writes to a
data address, and the since-id cursor, against the real app and a real SQLite file."""

import json
import threading
from html.parser import HTMLParser
from types import SimpleNamespace
from urllib.parse import urlsplit

import pytest
from fastmcp.exceptions import ToolError

from backend import backup, db, keys, lists, sites
from backend.common import NotFoundError, ValidationError
from backend.tests.conftest import confirm_list, turn_on
from backend.tests import test_mcp, test_sites

anyio_backend, app, http = test_mcp.anyio_backend, test_mcp.app, test_mcp.http
call, connect = test_mcp.call, test_mcp.connect
acct, served = test_sites.acct, test_sites.served

ON_SITES = {"Host": "sites.example"}
TEMPLATE = (
    "<!doctype html><html><head><title>Meeting</title></head><body><main id='stage'></main>"
    f"{sites.RECORD_SLOT}<script>/* engine */</script></body></html>"
)


@pytest.fixture()
def kit(acct, monkeypatch):
    """A template and a builder linked to it, with the once-a-minute limit off."""
    confirm_list(acct["id"])
    monkeypatch.setattr(sites, "FILL_SECONDS", 0)
    lid = acct["id"]
    template = sites.publish(lid, TEMPLATE, "html")
    builder = sites.publish(lid, "<p>Builder</p>", "html", data="collect")
    sites.link_template(lid, builder["id"], template["id"])
    return SimpleNamespace(lid=lid, template=template, builder=builder)


def name(page) -> str:
    return urlsplit(page["address"]).path.strip("/")


def finish(page, record) -> dict:
    return sites.finish(name(page), json.dumps(record).encode())


def content(lid, url) -> str:
    out = next(s for s in sites.list_sites(lid) if s["address"] == url)
    return sites.get_site(lid, out["id"])["content"]


def outputs() -> list:
    return [tuple(r) for r in db.get_db().execute("SELECT template_id, out_date, site_id FROM template_outputs")]


class _Slot(HTMLParser):
    """The text of <script id="record">, as a browser's parser splits it."""

    def __init__(self):
        super().__init__()
        self.inside, self.text, self.scripts = False, "", 0

    def handle_starttag(self, tag, attrs):
        if tag == "script":
            self.scripts += 1
            self.inside = dict(attrs).get("id") == "record"

    def handle_endtag(self, tag):
        self.inside = False

    def handle_data(self, data):
        if self.inside:
            self.text += data


# ── Filling ───────────────────────────────────────────────────────────────────


def test_the_record_is_embedded_escaped_and_parses_back(kit):
    record = {"date": "2026-11-30", "title": "Monday", "note": "</script><script>alert(1)</script> & <!--"}
    done = finish(kit.builder, record)
    assert done["ok"] and done["url"] != kit.template["address"]
    html = content(kit.lid, done["url"])
    assert "\\u003c/script>" in html and "</script><script>alert" not in html
    slot = _Slot()
    slot.feed(html)
    assert slot.scripts == 2  # the slot and the engine: the record closed nothing
    assert json.loads(slot.text) == record
    out = next(s for s in sites.list_sites(kit.lid) if s["address"] == done["url"])
    assert (out["title"], out["format"], out["data"], out["status"]) == ("Monday", "html", "off", "published")
    stored = sites.read_data(kit.lid, kit.builder["id"])["records"]
    assert [(r["id"], r["by"], r["data"]) for r in stored] == [(done["record_id"], "visitor", record)]


def test_builder_record_updates_leave_the_fill_alone(kit):
    lid, sid = kit.lid, kit.builder["id"]
    record = {"date": "2026-11-30", "title": "Monday"}
    done = finish(kit.builder, record)
    key = sites.owner_key(lid, sid, "rotate")["owner_key"]
    owner = sites.add_record_owner_keyed(name(kit.builder), key, record)
    conn = db.get_db()

    def fill_state():
        return (
            outputs(),
            sites.get_site(lid, outputs()[0][2]),
            conn.execute("SELECT last_fill_at FROM sites WHERE id = ?", (kit.template["id"],)).fetchone()[0],
        )

    before = fill_state()
    assert before[2]
    with pytest.raises(ValidationError, match="visitor record"):
        sites.update_record(lid, sid, done["record_id"], {"title": "Changed"}, replace=True)
    sites.update_record(lid, sid, owner["id"], {"title": "Changed"})
    sent, changed = sites.read_data(lid, sid)["records"]
    assert sent["data"] == record and sent["updated"] is None
    assert changed["data"]["title"] == "Changed"
    assert fill_state() == before
    assert sites.get_site(lid, sid)["fills"] == kit.template["id"]
    assert sites.owner_key(lid, sid, "get")["owner_key"] == key


@pytest.mark.anyio
@pytest.mark.parametrize(("host", "status"), [("sites.example", 405), ("ss.example", 404)])
async def test_public_addresses_refuse_updates_and_removals(http, kit, monkeypatch, host, status):
    monkeypatch.setenv("SITES_SHORT_URL", "https://ss.example")
    lid, sid = kit.lid, kit.builder["id"]
    record = {"date": "2026-11-30", "title": "Monday"}
    done = finish(kit.builder, record)
    key = sites.owner_key(lid, sid, "rotate")["owner_key"]
    owner = sites.add_record_owner_keyed(name(kit.builder), key, record)
    before = sites.read_data(lid, sid)
    html = content(lid, done["url"])
    body = {"record": owner["id"], "data": {"title": "Changed"}}
    for endpoint in ("data", "finish"):
        url = f"/{name(kit.builder)}/{endpoint}"
        for headers in ({"Host": host}, {"Host": host, "X-Owner-Key": key}):
            for method in ("PUT", "DELETE"):
                res = await http.request(method, url, headers=headers, json=body)
                assert res.status_code == status
    assert sites.read_data(lid, sid) == before
    assert content(lid, done["url"]) == html


def test_one_page_per_date_taken_down_refuses_deleted_makes_new(kit):
    first = finish(kit.builder, {"date": "2026-11-30", "v": 1})
    again = finish(kit.builder, {"date": "2026-11-30", "v": 2})
    assert again["url"] == first["url"] and '"v": 2' in content(kit.lid, first["url"])
    history = sites.history(kit.lid, outputs()[0][2])
    assert [(v["version"], v["by"]) for v in history] == [(2, "builder"), (1, "builder")]
    other = finish(kit.builder, {"date": "2026-12-01"})
    assert other["url"] != first["url"]
    (out_id,) = [s["id"] for s in sites.list_sites(kit.lid) if s["address"] == first["url"]]
    sites.update(kit.lid, out_id, status="unpublished")
    with pytest.raises(sites.FillConflict, match="took this meeting down"):
        finish(kit.builder, {"date": "2026-11-30"})
    sites.delete_site(kit.lid, out_id)
    assert (kit.template["id"], "2026-11-30", out_id) not in outputs()
    fresh = finish(kit.builder, {"date": "2026-11-30"})
    assert fresh["url"] not in (first["url"], other["url"])


def test_filling_over_markdown_restores_html_and_credits_the_agent(kit):
    record = {"date": "2026-11-30"}
    finish(kit.builder, record)
    sid = outputs()[0][2]
    sites.update(kit.lid, sid, content="Notes", fmt="markdown")
    sites.fill_template(kit.lid, kit.template["id"], record, source_client="Writer")
    current, prior, first = sites.history(kit.lid, sid)
    assert current["format"] == "html" and current["by"] == "Writer"
    assert prior["format"] == "markdown" and first["by"] == "builder"


def test_refilling_a_page_switched_to_markdown_makes_it_html_again(kit):
    first = finish(kit.builder, {"date": "2026-10-13"})
    page_id = outputs()[0][2]
    sites.update(kit.lid, page_id, content="# Notes", fmt="markdown")
    again = finish(kit.builder, {"date": "2026-10-13", "title": "Refilled"})
    assert again["url"] == first["url"]
    assert sites.get_site(kit.lid, page_id)["format"] == "html"


def test_a_failure_after_the_insert_rolls_everything_back(kit):
    lid = kit.lid
    limit = sites.caps(lid)["page_bytes"]
    big = TEMPLATE.replace("<main", "<!--" + "x" * (limit - len(TEMPLATE) - 500) + "--><main")
    sites.publish(lid, big, site_id=kit.template["id"])
    first = finish(kit.builder, {"date": "2026-11-30"})
    before = (
        sites.get_site(lid, kit.builder["id"])["records"],
        db.get_db().execute("SELECT data_bytes FROM sites WHERE id = ?", (kit.builder["id"],)).fetchone()[0],
        db.get_db().execute("SELECT last_fill_at FROM sites WHERE id = ?", (kit.template["id"],)).fetchone()[0],
        outputs(),
        content(lid, first["url"]),
        len(sites.list_sites(lid)),
    )
    for record in ({"date": "2026-11-30", "pad": "y" * 1000}, {"date": "2026-12-01", "pad": "y" * 1000}):
        with pytest.raises(ValidationError, match="at most"):
            finish(kit.builder, record)
    after = (
        sites.get_site(lid, kit.builder["id"])["records"],
        db.get_db().execute("SELECT data_bytes FROM sites WHERE id = ?", (kit.builder["id"],)).fetchone()[0],
        db.get_db().execute("SELECT last_fill_at FROM sites WHERE id = ?", (kit.template["id"],)).fetchone()[0],
        outputs(),
        content(lid, first["url"]),
        len(sites.list_sites(lid)),
    )
    assert after == before


def test_builder_and_template_refusals(kit):
    lid, bid, tid = kit.lid, kit.builder["id"], kit.template["id"]
    other = lists.create_list("UTC")["list_id"]
    turn_on(other, "sites")
    foreign = sites.publish(other, TEMPLATE, "html")
    with pytest.raises(NotFoundError):
        sites.link_template(lid, bid, foreign["id"])
    with db.transaction() as conn:  # however it got there, another account's template is not found
        conn.execute("UPDATE sites SET fills = ? WHERE id = ?", (foreign["id"], bid))
    with pytest.raises(NotFoundError):
        finish(kit.builder, {"date": "2026-11-30"})
    sites.link_template(lid, bid, None)
    with pytest.raises(sites.FillConflict, match="isn't linked"):
        finish(kit.builder, {"date": "2026-11-30"})
    sites.link_template(lid, bid, tid)
    for change in ("password_hash = 'x'", "layout = 'files'", "status = 'unpublished'"):
        with db.transaction() as conn:
            conn.execute(f"UPDATE sites SET {change} WHERE id = ?", (tid,))
        with pytest.raises(ValidationError, match="template must be"):
            finish(kit.builder, {"date": "2026-11-30"})
        with db.transaction() as conn:
            conn.execute(
                "UPDATE sites SET password_hash = '', layout = 'body', status = 'published' WHERE id = ?", (tid,)
            )
    sites.publish(lid, TEMPLATE + sites.RECORD_SLOT, site_id=tid)
    with pytest.raises(ValidationError, match="exactly one"):
        finish(kit.builder, {"date": "2026-11-30"})
    sites.publish(lid, TEMPLATE, site_id=tid)
    for bad in ({}, {"date": "30/11/2026"}, {"date": "2026-02-30"}, {"date": 20261130}):
        with pytest.raises(ValidationError, match="YYYY-MM-DD"):
            finish(kit.builder, bad)
    sites.update(lid, bid, status="unpublished")  # unpublishing a builder revokes its host
    with pytest.raises(NotFoundError):
        finish(kit.builder, {"date": "2026-11-30"})
    assert outputs() == [] and sites.read_data(lid, bid)["records"] == []


def test_the_minute_counts_successes_only(kit, monkeypatch):
    monkeypatch.setattr(sites, "FILL_SECONDS", 60)
    with pytest.raises(ValidationError):
        finish(kit.builder, {"date": "bad"})
    first = finish(kit.builder, {"date": "2026-11-30"})  # a failure never blocks the retry
    with pytest.raises(sites.FillTooSoon):
        finish(kit.builder, {"date": "2026-12-01"})
    with pytest.raises(sites.FillTooSoon):
        sites.fill_template(kit.lid, kit.template["id"], {"date": "2026-12-01"})
    (out_id,) = [s["id"] for s in sites.list_sites(kit.lid) if s["address"] == first["url"]]
    sites.delete_site(kit.lid, out_id)
    with pytest.raises(sites.FillTooSoon):  # deleting the last output waits out the minute too
        finish(kit.builder, {"date": "2026-11-30"})
    assert len(sites.read_data(kit.lid, kit.builder["id"])["records"]) == 1


def test_two_fills_at_once_one_wins_one_waits(kit, monkeypatch):
    monkeypatch.setattr(sites, "FILL_SECONDS", 60)
    results = []

    def run(day):
        try:
            results.append(finish(kit.builder, {"date": f"2026-12-0{day}"})["ok"])
        except sites.FillTooSoon:
            results.append("429")

    threads = [threading.Thread(target=run, args=(day,)) for day in (1, 2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(10)
    assert sorted(map(str, results)) == ["429", "True"]


# ── The routes ────────────────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_finish_over_http_on_distinct_hosts(http, kit, monkeypatch):
    monkeypatch.setenv("SITES_SHORT_URL", "https://ss.example")
    monkeypatch.setenv("SITES_CONTENT_DOMAIN", "content.example")
    with db.transaction() as conn:
        conn.execute("UPDATE lists SET sites_own_host = 1 WHERE id = ?", (kit.lid,))
    builder = sites.get_site(kit.lid, kit.builder["id"])
    assert builder["fills"] == kit.template["id"] and "owner_key" not in builder
    finish_url = urlsplit(builder["finish_url"])
    assert finish_url.netloc == "ss.example" and finish_url.path.endswith("/finish")
    headers = {"Host": "ss.example", "Origin": "https://builder.content.example"}
    pre = await http.options(finish_url.path, headers=headers)
    assert pre.status_code == 204 and pre.headers["access-control-allow-methods"] == "POST"
    res = await http.post(finish_url.path, headers=headers, content=json.dumps({"date": "2026-11-30"}))
    assert res.status_code == 200 and res.headers["access-control-allow-origin"] == "*"
    url = res.json()["url"]
    assert urlsplit(url).netloc.endswith(".content.example")
    again = await http.post(finish_url.path, headers=headers, content=b'{"date": "2026-11-30"}')
    assert again.json()["url"] == url
    big = await http.post(finish_url.path, headers=headers, content=b"x" * (sites.DATA_MAX_BYTES + 1))
    assert big.status_code == 413
    monkeypatch.setattr(sites, "FILL_SECONDS", 60)
    soon = await http.post(finish_url.path, headers=headers, content=b'{"date": "2026-12-01"}')
    assert soon.status_code == 429 and soon.headers["retry-after"] == "60"
    sites.link_template(kit.lid, kit.builder["id"], None)
    records = sites.get_site(kit.lid, kit.builder["id"])["records"]
    unlinked = await http.post(finish_url.path, headers=headers, content=b'{"date": "2026-12-02"}')
    assert unlinked.status_code == 409 and "isn't linked" in unlinked.json()["error"]
    assert sites.get_site(kit.lid, kit.builder["id"])["records"] == records


@pytest.mark.anyio
async def test_a_plain_visitor_post_is_unchanged(http, kit):
    path = f"/{name(kit.builder)}/data"
    res = await http.post(path, headers=ON_SITES, content=b'{"date": "2026-11-30", "publish": true}')
    assert res.status_code == 200 and set(res.json()) == {"ok", "id", "at"}
    assert outputs() == []
    assert sites.read_data(kit.lid, kit.builder["id"])["records"][0]["by"] == "visitor"


# ── Owner keys ────────────────────────────────────────────────────────────────


@pytest.fixture()
def store(acct):
    confirm_list(acct["id"])
    page = sites.publish(acct["id"], "<p>Store</p>", "html", data="shared")
    return SimpleNamespace(lid=acct["id"], page=page, path=f"/{name(page)}/data")


@pytest.mark.anyio
async def test_owner_key_writes_are_owner_and_wrong_keys_are_403(http, store):
    lid, sid = store.lid, store.page["id"]
    assert sites.owner_key(lid, sid, "get") == {"owner_key": None}
    pre = await http.options(store.path, headers=ON_SITES)
    assert pre.headers["access-control-allow-headers"] == "Content-Type, X-Owner-Key"
    for key in ("", "nope"):  # no key set: every keyed write is refused
        res = await http.post(store.path, headers={**ON_SITES, "X-Owner-Key": key}, content=b"{}")
        assert res.status_code == 403
    old = sites.owner_key(lid, sid, "rotate")["owner_key"]
    assert sites.owner_key(lid, sid, "get")["owner_key"] == old and len(old) >= 40
    res = await http.post(store.path, headers={**ON_SITES, "X-Owner-Key": old}, content=b'{"op": "edit"}')
    assert res.status_code == 200 and res.headers["access-control-allow-origin"] == "*"
    new = sites.owner_key(lid, sid, "rotate")["owner_key"]
    for key in (old, new + "x"):
        res = await http.post(store.path, headers={**ON_SITES, "X-Owner-Key": key}, content=b'{"op": "edit"}')
        assert res.status_code == 403 and res.json()["ok"] is False
    sites.owner_key(lid, sid, "off")
    res = await http.post(store.path, headers={**ON_SITES, "X-Owner-Key": new}, content=b"{}")
    assert res.status_code == 403
    records = sites.read_data(lid, sid)["records"]
    assert [(r["by"], r["data"]) for r in records] == [("owner", {"op": "edit"})]
    other = sites.publish(lid, "<p>Other</p>", "html", data="shared")  # the key is bound to its own page
    key = sites.owner_key(lid, sid, "rotate")["owner_key"]
    res = await http.post(f"/{name(other)}/data", headers={**ON_SITES, "X-Owner-Key": key}, content=b"{}")
    assert res.status_code == 403
    with pytest.raises(ValidationError):
        sites.owner_key(lid, sid, "show")


def test_rotating_during_a_keyed_write_waits_for_it(store, monkeypatch):
    lid, sid = store.lid, store.page["id"]
    key = sites.owner_key(lid, sid, "rotate")["owner_key"]
    real, rotation = sites._add_record_in, []

    def slow(*args):
        t = threading.Thread(target=lambda: rotation.append(sites.owner_key(lid, sid, "rotate")))
        t.start()
        t.join(0.3)
        assert t.is_alive()  # waiting for the write lock this write holds
        return real(*args)

    monkeypatch.setattr(sites, "_add_record_in", slow)
    sites.add_record_owner_keyed(name(store.page), key, b'{"op": 1}')
    monkeypatch.undo()
    for _ in range(50):
        if rotation:
            break
        threading.Event().wait(0.1)
    assert rotation and rotation[0]["owner_key"] != key
    with pytest.raises(sites.OwnerKeyRefused):
        sites.add_record_owner_keyed(name(store.page), key, b"{}")
    assert [r["by"] for r in sites.read_data(lid, sid)["records"]] == ["owner"]


# ── The cursor ────────────────────────────────────────────────────────────────


def test_since_id_reads_forward_in_batches(store):
    sent = [sites.add_record(name(store.page), "visitor", {"n": n})["id"] for n in range(25)]
    got, cursor, more = [], 0, True
    while more:
        answer = sites.page_data(name(store.page), [("since-id", str(cursor)), ("last", "20")])
        got += [r["id"] for r in answer["records"]]
        cursor, more = answer["next"], answer["more"]
    assert got == sent and cursor == sent[-1]
    assert sites.page_data(name(store.page), [("since-id", str(cursor))]) == {
        "records": [],
        "next": cursor,
        "more": False,
        "owner_seen": None,
    }


def test_since_id_resumes_after_the_byte_cap_and_after_stays_a_filter(store):
    pad = "z" * 290_000
    sent = [sites.add_record(name(store.page), "visitor", {"n": n, "pad": pad})["id"] for n in range(4)]
    first = sites.page_data(name(store.page), [("since-id", "0"), ("last", "20")])
    assert [r["id"] for r in first["records"]] == sent[:3] and first["more"] and first["next"] == sent[2]
    rest = sites.page_data(name(store.page), [("since-id", str(first["next"])), ("last", "20")])
    assert [r["id"] for r in rest["records"]] == sent[3:] and not rest["more"]
    x = sites.add_record(name(store.page), "visitor", {"after": "x"})["id"]
    sites.add_record(name(store.page), "visitor", {"after": "y"})
    legacy = sites.page_data(name(store.page), [("after", "x"), ("last", "20")])
    assert [r["id"] for r in legacy["records"]] == [x] and "next" not in legacy
    with pytest.raises(ValidationError, match="since-id"):
        sites.page_data(name(store.page), [("since-id", "-1")])


# ── The agent link ────────────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_the_tools_and_commands_and_main_link_only(connect, http, kit):
    tid, bid = kit.template["id"], kit.builder["id"]
    async with connect(f"http://testserver/link/{lists.get_list(kit.lid)['agent_token']}") as c:
        answer = await call(c, "site_fill", template=tid, record={"date": "2026-11-30", "title": "Chat"})
        assert set(answer) == {"url", "site_id"}
        assert (await call(c, "site_template", builder=bid, template=None))["site"]["fills"] is None
        assert (await call(c, "site_owner_key", page=bid, action="rotate"))["owner_key"]
    assert sites.read_data(kit.lid, bid)["records"] == []  # the chat path stores no record
    link = f"/link/{lists.get_list(kit.lid)['agent_token']}"
    res = await http.post(f"{link}?cmd=SITE_TEMPLATE&builder={bid}", json={"template": tid})
    assert res.status_code == 200 and res.json()["site"]["fills"] == tid
    res = await http.post(f"{link}?cmd=SITE_FILL&id={tid}", json={"record": {"date": "2026-11-30"}})
    assert res.status_code == 200 and res.json()["url"] == answer["url"]
    res = await http.post(f"{link}?cmd=SITE_OWNER_KEY&id={bid}", json={"action": "off"})
    assert res.json() == {"ok": True, "owner_key": None}
    made = keys.create(kit.lid, "Helper", app="all", access="write")
    headers = {"Authorization": f"Bearer {made['key']}"}
    for tool, body in (
        ("site_template", {"builder": bid, "template": None}),
        ("site_owner_key", {"page": bid, "action": "get"}),
    ):
        res = await http.post(f"/api/v1/tools/{tool}", headers=headers, json=body)
        assert res.status_code == 403 and "main agent link" in res.json()["error"]
    body = {"template": tid, "record": {"date": "2026-12-01"}}
    assert (await http.post("/api/v1/tools/site_fill", headers=headers, json=body)).status_code == 200
    async with connect("http://testserver/mcp", headers=headers) as c:
        names = {t.name for t in await c.list_tools()}
        assert "site_fill" in names and not {"site_template", "site_owner_key"} & names
        with pytest.raises(ToolError, match="main agent link"):
            await c.call_tool("site_owner_key", {"page": bid, "action": "get"})
    assert sites.get_site(kit.lid, bid)["fills"] == tid


# ── Restore ───────────────────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_restore_keeps_revocation_and_repair_works(http, kit, store, capsys):
    from scripts import restore_list

    lid, tid = kit.lid, kit.template["id"]
    key = sites.owner_key(lid, store.page["id"], "rotate")["owner_key"]
    first = finish(kit.builder, {"date": "2026-11-30"})
    snapshot = backup.snapshot()
    sites.update(lid, kit.builder["id"], status="unpublished")  # revoke the builder
    with pytest.raises(NotFoundError):
        finish(kit.builder, {"date": "2026-11-30"})
    restore_list.restore(snapshot, lid, db.db_path())
    assert sites.get_site(lid, kit.builder["id"])["status"] == "published"  # as in the snapshot
    with pytest.raises(sites.FillConflict):  # but its grant did not come back
        finish(kit.builder, {"date": "2026-11-30"})
    res = await http.post(store.path, headers={**ON_SITES, "X-Owner-Key": key}, content=b"{}")
    assert res.status_code == 403  # nor did the old key
    assert outputs() == [
        (tid, "2026-11-30", next(s["id"] for s in sites.list_sites(lid) if s["address"] == first["url"]))
    ]
    # Repair: the old builder down, a fresh one for the confirmed roster, a new key.
    sites.update(lid, kit.builder["id"], status="unpublished")
    fresh = sites.publish(lid, "<p>Builder</p>", "html", data="collect")
    sites.link_template(lid, fresh["id"], tid)
    key = sites.owner_key(lid, store.page["id"], "rotate")["owner_key"]
    with pytest.raises(NotFoundError):
        finish(kit.builder, {"date": "2026-11-30"})
    assert finish(fresh, {"date": "2026-11-30"})["url"] == first["url"]
    res = await http.post(store.path, headers={**ON_SITES, "X-Owner-Key": key}, content=b'{"op": "edit"}')
    assert res.status_code == 200


# ── Owner-only data ───────────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_owner_mode_refuses_visitors_and_keeps_owner_writes(http, store):
    lid, sid = store.lid, store.page["id"]
    sent = sites.add_record(name(store.page), "visitor", {"from": "visitor"})["id"]  # while shared
    assert sites.update(lid, sid, data="owner")["data"] == "owner"
    held = db.get_db().execute("SELECT data_bytes, data_records FROM sites WHERE id = ?", (sid,)).fetchone()
    res = await http.post(store.path, headers=ON_SITES, content=b'{"from": "visitor"}')
    assert res.status_code == 403 and res.json()["error"].startswith("This page only takes the owner's writes")
    assert res.headers["access-control-allow-origin"] == "*"
    after = db.get_db().execute("SELECT data_bytes, data_records FROM sites WHERE id = ?", (sid,)).fetchone()
    assert tuple(after) == tuple(held)
    key = sites.owner_key(lid, sid, "rotate")["owner_key"]
    keyed = await http.post(store.path, headers={**ON_SITES, "X-Owner-Key": key}, content=b'{"op": "edit"}')
    assert keyed.status_code == 200
    added = sites.add_record(sid, "owner", {"op": "ack"}, list_id=lid)["id"]
    for query in ("?last=20", "?last=20&by=visitor", "?since-id=0&last=20"):
        answer = (await http.get(store.path + query, headers=ON_SITES)).json()
        assert [r["id"] for r in answer["records"]] == [keyed.json()["id"], added], query
    sites.update(lid, sid, data="shared")  # switching modes keeps every record
    answer = (await http.get(store.path + "?last=20", headers=ON_SITES)).json()
    assert [r["id"] for r in answer["records"]] == [sent, keyed.json()["id"], added]
    assert len(sites.read_data(lid, sid)["records"]) == 3
