"""meeting_guide: an MCP client with no skills checkout sets up a morning meeting from
the guide and kit files in that one answer (sites_agent.py, backend/meeting_kit/)."""

import json
from pathlib import Path
from urllib.parse import urlsplit

import pytest

from backend import sites
from backend.tests.conftest import confirm_list, turn_on
from backend.tests.test_mcp import anyio_backend, app, call, connect, http  # noqa: F401 (fixtures)
from backend.tests.test_sites import acct, served  # noqa: F401 (fixtures)

pytestmark = pytest.mark.anyio

KIT = Path(__file__).resolve().parents[1] / "meeting_kit"
PLACEHOLDER = '<!doctype html><meta name="robots" content="noindex"><title>Setting up</title><p>Setting up.</p>'
EMPTY = '<!doctype html><meta name="robots" content="noindex"><title>Nothing here</title><p>Nothing here.</p>'


def js(value) -> str:
    """The guide's slot value: JSON with every < written \\u003c."""
    return json.dumps(value).replace("<", "\\u003c")


def fill(text: str, **values) -> str:
    for key, value in values.items():
        assert text.count(f'"__{key}__"') == 1, key
        text = text.replace(f'"__{key}__"', js(value))
    return text


async def test_setup_runs_from_only_the_mcp_answer(connect, http, acct, monkeypatch):  # noqa: F811
    monkeypatch.setenv("SITES_CONTENT_DOMAIN", "content.example")
    monkeypatch.setattr(sites, "FILL_SECONDS", 0)
    lid = acct["id"]
    confirm_list(lid)
    turn_on(lid, "projects")
    async with connect(f"http://testserver{acct['path']}") as c:
        tool = {t.name: t for t in await c.list_tools()}["meeting_guide"]
        assert tool.annotations.read_only_hint is True and tool.input_schema["properties"] == {}
        answer = await call(c, "meeting_guide")
        guide, files = answer["guide"], answer["files"]
        commit = (KIT / "SOURCE").read_text().strip()
        assert set(answer) == {"guide", "files"} and "SKILLS_COMMIT" not in guide
        for tool_file in ("pptx2slides.py", "fillable.py"):
            assert f"wwilson1017/skills/{commit}/skills/deck/tools/<file>" in guide and tool_file in guide
        assert set(files) == {p.name for p in (KIT / "kit").iterdir()} >= {"rules.js", "lean.md", "meeting.html"}

        # Step 1, then steps 3 to 9 of the guide, with the starter template's own shape.
        assert (await call(c, "meeting_enable_own_address"))["sites_own_host"] is True
        cfg = {
            "title": "Morning meeting",
            "schedule": [1, 2, 3, 4, 5],
            "hosts": ["Ana", "Ben </script>"],
            "from": "2026-12-01",
            "slides": [
                {"type": "text", "title": "Good morning", "text": "Safety first"},
                {"type": "board", "title": "Safety", "board": "safety"},
                {"type": "text", "title": "Thank you", "nextup": True},
            ],
        }

        async def publish(name, data=None):
            args = {"content": PLACEHOLDER, "format": "html", "name": name, **({"data": data} if data else {})}
            return (await call(c, "site_publish", **args))["page"]

        events, meeting, setup = await publish("events", "shared"), await publish("meeting"), await publish("setup")
        store = await publish("store", "owner")
        builders = {host: await publish("builder", "collect") for host in cfg["hosts"]}
        for page in (events, store):
            await call(c, "site_publish", content=EMPTY, id=page["id"])
        for page in builders.values():
            await call(c, "site_template", builder=page["id"], template=meeting["id"])
        key = (await call(c, "site_owner_key", page=store["id"], action="rotate"))["owner_key"]
        listed = await call(c, "board_list", include_archived=True)
        assert not listed["archived"]
        board = (await call(c, "board_create", name="Safety"))["project"]["id"]
        boards = {
            "safety": (await call(c, "board_link", project=str(board), action="get"))["url"]
            or (await call(c, "board_link", project=str(board), action="rotate"))["url"]
        }
        template = {k: cfg[k] for k in ("title", "schedule", "from", "slides")} | {"kind": "template"}
        await call(c, "site_data_add", id=store["id"], data=template)
        roster = {"kind": "nextup", "op": "roster", "hosts": cfg["hosts"], "from": cfg["from"]}
        await call(c, "site_data_add", id=store["id"], data=roster)

        deck = fill(files["meeting.html"].replace("/*RENDER_JS*/", files["render.js"]), BOARDS=boards)
        await call(c, "site_publish", content=fill(deck, EVENTS_URL=events["data_url"]), id=meeting["id"])
        for host, page in builders.items():
            html = fill(
                files["builder.html"]
                .replace("/*NEXTUP_JS*/", files["nextup.js"])
                .replace("/*RULES_JS*/", files["rules.js"]),
                DECK_JSON=fill(deck, EVENTS_URL=""),
                STORE_DATA=store["data_url"],
                EVENTS_DATA=events["data_url"],
                FINISH_URL=page["finish_url"],
                HOST=host,
                CATALOG_JSON=None,  # step 7 skipped: the video step links out
            )
            await call(c, "site_publish", content=html, id=page["id"])
        html = fill(
            files["setup.html"].replace("/*NEXTUP_JS*/", files["nextup.js"]),
            STORE_DATA=store["data_url"],
            OWNER_KEY=key,
            EVENTS_DATA=events["data_url"],
            BUILDERS_JSON=[{"host": h, "url": p["address"]} for h, p in builders.items()],
        )
        await call(c, "site_publish", content=html, id=setup["id"])
        pages = {p["id"]: await call(c, "site_get", id=p["id"]) for p in (meeting, setup, *builders.values())}
        stored = await call(c, "site_data", id=store["id"])
    assert [r["data"] for r in stored["records"]] == [template, roster]

    for page in pages.values():
        content = page["site"]["content"]
        assert '"__' not in content and "/*RENDER_JS*/" not in content and "/*NEXTUP_JS*/" not in content
        assert "/*RULES_JS*/" not in content
        assert '</script>"' not in content  # a host's name never closes a script
    assert key in pages[setup["id"]]["site"]["content"]
    assert key not in pages[meeting["id"]]["site"]["content"] + pages[builders["Ana"]["id"]]["site"]["content"]
    assert store["data_url"] not in pages[meeting["id"]]["site"]["content"]

    # A host's Finish, posted as the Builder posts it, publishes that date's deck from Meeting.
    finish = urlsplit(builders["Ana"]["finish_url"])
    assert finish.scheme == "https" and finish.path.endswith("/finish")
    record = {"date": "2026-12-01", "title": "Morning meeting · 2026-12-01", "host": "Ana", "slides": cfg["slides"]}
    headers = {"Host": finish.netloc, "Origin": "https://builder.content.example"}
    done = await http.post(finish.path, headers=headers, content=json.dumps(record).encode())
    assert done.status_code == 200 and urlsplit(done.json()["url"]).netloc.endswith(".content.example")


async def test_the_command_serves_the_same_answer(http, acct):  # noqa: F811
    res = await http.get(f"{acct['path']}?cmd=MEETING_GUIDE")
    assert res.status_code == 200 and res.headers["cache-control"] == "no-store"
    body = res.json()
    assert body["ok"] is True and set(body["files"]) == {p.name for p in (KIT / "kit").iterdir()}
    assert "meeting_enable_own_address" in body["guide"]


def test_the_kit_is_neutral():
    # lean.md is reading material that cites its public sources by name; the pages and scripts name no one.
    for path in [KIT / "guide.md", *(p for p in (KIT / "kit").iterdir() if p.name != "lean.md")]:
        text = path.read_text(encoding="utf-8").lower()
        for forbidden in ("tncheesecake", "tennessee", "/home/", "will wilson"):
            assert forbidden not in text, (path.name, forbidden)
