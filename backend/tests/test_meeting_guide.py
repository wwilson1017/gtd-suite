"""meeting_guide (sites_agent.py, backend/meeting_kit/): what a chat client reads before it
sets up a morning meeting, and its import of an old deck."""

import hashlib
import json
import re
import subprocess
import sys
import urllib.request
import zipfile
from pathlib import Path
from urllib.parse import urlsplit

import pytest

from backend import sites
from backend.tests.conftest import confirm_list, turn_on
from backend.tests.test_mcp import call
from backend.tests.test_meetings import row, tokens

pytestmark = pytest.mark.anyio

KIT = Path(__file__).resolve().parents[1] / "meeting_kit"


async def test_the_guide_carries_no_page_code(connect, acct):
    """A chat client reads all of it: the server assembles the pages (test_meetings.py)."""
    async with connect(f"http://testserver{acct['path']}") as c:
        tool = {t.name: t for t in await c.list_tools()}["meeting_guide"]
        assert tool.annotations.read_only_hint is True and tool.input_schema["properties"] == {}
        answer = await call(c, "meeting_guide")
    assert set(answer) == {"guide", "files"} and set(answer["files"]) == {"lean.md"}
    assert len(json.dumps(answer)) < 30_000 and "<script>" not in answer["guide"]
    commit = (KIT / "SOURCE").read_text().strip()
    assert f"wwilson1017/skills/{commit}/skills/deck/tools/<file>" in answer["guide"]
    assert "meeting_setup" in answer["guide"] and "site_fill" in answer["guide"]


async def test_the_command_serves_the_same_answer(http, acct):
    res = await http.get(f"{acct['path']}?cmd=MEETING_GUIDE")
    assert res.status_code == 200 and res.headers["cache-control"] == "no-store"
    body = res.json()
    assert body["ok"] is True and set(body["files"]) == {"lean.md"}
    assert "meeting_enable_own_address" in body["guide"]


async def test_setup_runs_from_only_the_mcp_answer(connect, http, acct, monkeypatch):
    monkeypatch.setenv("SITES_CONTENT_DOMAIN", "content.example")
    monkeypatch.setattr(sites, "FILL_SECONDS", 0)
    lid = acct["id"]
    confirm_list(lid)
    turn_on(lid, "projects")
    async with connect(f"http://testserver{acct['path']}") as c:
        guide = (await call(c, "meeting_guide"))["guide"]
        assert "SKILLS_COMMIT" not in guide and "pptx2slides.py" in guide and "fillable.py" in guide
        assert (await call(c, "meeting_enable_own_address"))["sites_own_host"] is True
        hosts = ["Ana", "Ben </script>"]
        template = {
            "title": "Morning meeting",
            "schedule": [1, 2, 3, 4, 5],
            "from": "2026-12-01",
            "slides": [
                {"type": "text", "title": "Good morning", "text": "Safety first"},
                {"type": "board", "title": "Safety", "board": "safety"},
                {"type": "text", "title": "Thank you", "nextup": True},
            ],
        }
        created = await call(c, "meeting_setup", action="create", client_ref="daily", template=template, hosts=hosts)
        made = created["meeting"]
        assert [b["host"] for b in made["builders"]] == hosts
        assert made["published"] == []
        store = (await call(c, "site_get", id=made["store_id"]))["site"]
        stored = await call(c, "site_data", id=made["store_id"])
        roster = {"kind": "nextup", "op": "roster", "hosts": hosts, "from": template["from"]}
        assert [r["data"] for r in stored["records"]] == [{"kind": "template", **template}, roster]

        async def html(page_id):
            return (await call(c, "site_get", id=page_id))["site"]["content"]

        meeting = await html(made["meeting_id"])
        setup = await html(made["setup"]["id"])
        builders = {b["host"]: await html(b["id"]) for b in made["builders"]}
        for page in (meeting, setup, *builders.values()):
            assert '"__' not in page and "_JS*/" not in page
            assert '</script>"' not in page  # a host's name never closes a script
        key = row(made["store_id"])["owner_key"]
        (token,) = tokens()
        assert key and key in setup and token and token in meeting
        assert store["data_url"] not in meeting
        for builder in builders.values():
            assert store["data_url"] in builder and key not in builder
        assert key not in meeting

        # Use the Finish address embedded in Ana's Builder, just as her browser does.
        match = re.search(r'FINISH = "([^"]+)"', builders["Ana"])
        assert match
        finish = urlsplit(match[1])
        assert finish.scheme == "https" and finish.path.endswith("/finish")
        record = {
            "date": "2026-12-01",
            "title": "Morning meeting · 2026-12-01",
            "host": "Ana",
            "slides": template["slides"],
        }
        headers = {"Host": finish.netloc, "Origin": "https://builder.content.example"}
        done = await http.post(finish.path, headers=headers, content=json.dumps(record).encode())
        assert done.status_code == 200
        url = done.json()["url"]
        assert urlsplit(url).netloc.endswith(".content.example")
        listed = await call(c, "meeting_setup", action="get")
    for answer in (created, listed):
        text = json.dumps(answer)
        assert key not in text and token not in text
    assert listed["meetings"][0]["published"] == [{"date": record["date"], "address": url, "status": "published"}]


def test_the_kit_is_neutral():
    # lean.md is reading material that cites its public sources by name; the pages and scripts name no one.
    for path in [KIT / "guide.md", *(p for p in (KIT / "kit").iterdir() if p.name != "lean.md")]:
        text = path.read_text(encoding="utf-8").lower()
        for forbidden in ("tncheesecake", "tennessee", "/home/", "will wilson"):
            assert forbidden not in text, (path.name, forbidden)


# A one-slide PPTX with a picture, as the skills repo's tests/test_deck_fillable.py builds it.
PNG = bytes.fromhex(
    "89504e470d0a1a0a0000000d4948445200000001000000010806000000"
    "1f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082"
)
NS = (
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'
)
XFRM = '<a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm>'


def make_pptx(path: Path) -> None:
    slide = (
        f"<p:sld {NS}><p:cSld><p:spTree>"
        '<p:pic><p:nvPicPr><p:cNvPr id="2" name="pic" descr="photo"/></p:nvPicPr>'
        f'<p:blipFill><a:blip r:embed="rId2"/></p:blipFill><p:spPr>{XFRM}</p:spPr></p:pic>'
        f'<p:sp><p:nvSpPr><p:cNvPr id="3" name="t"/></p:nvSpPr><p:spPr>{XFRM}</p:spPr><p:txBody><a:bodyPr/>'
        '<a:p><a:r><a:rPr sz="2400"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>'
        '<a:latin typeface="Arial"/></a:rPr><a:t>Hello</a:t></a:r></a:p></p:txBody></p:sp>'
        "</p:spTree></p:cSld></p:sld>"
    )
    rels = (
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Target="../slideLayouts/slideLayout1.xml"/>'
        '<Relationship Id="rId2" Target="../media/image1.png"/></Relationships>'
    )
    with zipfile.ZipFile(path, "w") as z:
        z.writestr(
            "ppt/presentation.xml", f'<p:presentation {NS}><p:sldSz cx="12192000" cy="6858000"/></p:presentation>'
        )
        z.writestr("ppt/slides/slide1.xml", slide)
        z.writestr("ppt/slides/_rels/slide1.xml.rels", rels)
        z.writestr("ppt/slideLayouts/slideLayout1.xml", f"<p:sldLayout {NS}><p:cSld><p:spTree/></p:cSld></p:sldLayout>")
        z.writestr("ppt/media/image1.png", PNG)


async def test_a_chat_only_import_puts_a_pptx_picture_on_a_picture_slide(
    connect, http, acct, store, monkeypatch, tmp_path
):
    """Step 2 with a code tool and no skills checkout: the tools come from the guide's own
    pinned addresses, the picture goes up with site_sync, and its absolute URL is served."""
    monkeypatch.setenv("SITES_CONTENT_DOMAIN", "content.example")
    lid = acct["id"]
    confirm_list(lid)
    async with connect(f"http://testserver{acct['path']}") as c:
        guide = (await call(c, "meeting_guide"))["guide"]
        assert (await call(c, "meeting_enable_own_address"))["sites_own_host"] is True
        pattern = re.search(r"`(https://raw\.githubusercontent\.com/\S+)/<file>`", guide)
        assert pattern
        tools, work = tmp_path / "tools", tmp_path / "work"
        tools.mkdir()
        work.mkdir()
        for name in ("pptx2slides.py", "fillable.py"):
            try:
                with urllib.request.urlopen(f"{pattern.group(1)}/{name}", timeout=30) as r:
                    (tools / name).write_bytes(r.read())
            except OSError:
                pytest.skip("no network to fetch the pinned import tools")
        make_pptx(work / "in.pptx")
        with zipfile.ZipFile(work / "in.pptx") as z:
            z.extractall(work / "x")

        def run(*args):
            subprocess.run([sys.executable, "-I", *map(str, args)], cwd=work, check=True, capture_output=True)

        run(tools / "pptx2slides.py", work / "x", 1, 1, work / "slides.html")
        run(tools / "fillable.py", "extract", work / "slides.html", work / "out")
        deck = (work / "out" / "index.html").read_text()
        src = re.search(r'src="assets/([^"]+\.png)"', deck).group(1)  # the slide's picture
        assets = {
            p.relative_to(work / "out" / "assets").as_posix(): p.read_bytes()
            for p in (work / "out" / "assets").rglob("*")
            if p.is_file()
        }
        manifest = [{"path": k, "size": len(v), "sha256": hashlib.sha256(v).hexdigest()} for k, v in assets.items()]
        by_hash = {hashlib.sha256(v).hexdigest(): v for v in assets.values()}
        first = await call(c, "site_sync", manifest=manifest, client_ref="meeting-assets", name="meeting-assets")
        for missing in first["missing"]:
            assert store.put(missing["put"], by_hash[missing["sha256"]]) == 200
        site = (await call(c, "site_sync", manifest=manifest, client_ref="meeting-assets", name="meeting-assets"))[
            "site"
        ]
        picture = {"type": "picture", "src": site["address"] + src, "alt": "photo"}
    url = urlsplit(picture["src"])
    assert url.scheme == "https" and url.netloc.endswith(".content.example")
    served = await http.get(url.path, headers={"Host": url.netloc})
    assert served.status_code == 302 and served.headers["cache-control"] == "no-store"
    assert hashlib.sha256(PNG).hexdigest() in by_hash and PNG in store.objects.values()
