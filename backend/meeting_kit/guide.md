# Morning meeting: setup over MCP

A morning meeting is a set of Simple Sites pages, no app. Each day one host opens their Builder page, fills in the
day's slides and presses Finish, which publishes that date's deck from the Meeting template. Next Up tracks whose
turn it is. Everything below uses only this server's tools and the `files` that came with this guide.

| Page | `data` | Who gets the link | Holds |
|---|---|---|---|
| Setup | off | the owner only, never linked from any page | the Store's owner key, every Builder link |
| Store | `owner` | Builders (read) | owner records: the template, Next Up edit ops, the today record |
| Events | `shared` | Builders, and every published deck | `presented` events only |
| Builder (one per host) | `collect` | that host | its own `finish_url`; nothing secret |
| Meeting (the template) | off | nobody: only filled copies are seen | the deck engine, `render.js`, the Events URL |

## Filling a kit file

`files` maps a file name to its text: `meeting.html`, `builder.html`, `setup.html`, `render.js`, `nextup.js`.

- A **slot** is the quoted string `"__NAME__"`, quotes included. Replace the whole thing with a JSON value: a URL,
  key or name as a JSON string (`"https://…"`), a list or object as JSON. In every value, write each `<` as
  `<`, so nothing can close the page's `<script>`.
- `/*RENDER_JS*/` in `meeting.html` is replaced by the text of `render.js`; `/*NEXTUP_JS*/` in `builder.html` and
  `setup.html` by the text of `nextup.js`.
- Each slot appears once. Fill every one: a page with a `"__NAME__"` left in it is not finished.

## Setup

1. **Account.** The person needs a confirmed email (pages save data only then), and Simple Sites and Projects turned
   on; ask them to turn on whatever is missing. Call `meeting_enable_own_address`: kit pages need their own address.
   If it is refused, tell the person what it says.
2. **The old deck.** Ask for it. Import needs code:
   - **With a code tool:** download `pptx2slides.py` and `fillable.py` from
     `https://raw.githubusercontent.com/wwilson1017/skills/SKILLS_COMMIT/skills/deck/tools/<file>`. Unzip the PPTX
     and run `python3 pptx2slides.py unzipped/ 1 <last slide> import/slides.html`, then
     `python3 fillable.py extract import/slides.html import/out`. Publish `import/out/assets` (it has its own
     `index.html`) as a folder site with `site_sync`: send the manifest of every file's path, size and sha256, PUT
     each missing file to its url with its headers, then call again with the same manifest. A picture's absolute
     URL is the site's address followed by its path inside `assets`.
   - **Without one:** start from the starter template in step 3 (text, video and board slides), built from what
     the person tells you. A PDF's pages can become picture slides once they are pictures at an absolute https
     address: ask the person for those addresses.
3. **Draft the template** with the person:
   ```json
   {"title": "Morning meeting", "schedule": [1,2,3,4,5], "hosts": ["Ana", "Ben"], "from": "2026-12-01",
    "slides": [{"type": "text", "title": "Good morning", "text": "Safety first\nThree things today"},
               {"type": "picture", "src": "https://…/abc.png", "alt": "Shop floor"},
               {"type": "video", "youtube": "https://www.youtube.com/watch?v=…"},
               {"type": "board", "title": "Safety", "board": "safety"},
               {"type": "text", "title": "Thank you", "nextup": true}]}
   ```
   `schedule` holds the meeting weekdays, 0 = Sunday to 6 = Saturday. The last slide is the closing slide; `nextup: true` fills it with who is
   next. A board slide names a board by key: `safety` (Safety), `ofi` (OFI) or `henkaten` (Henkaten).
4. **Create the pages** with placeholder content, to learn their ids and addresses. Placeholder:
   `<!doctype html><meta name="robots" content="noindex"><title>Setting up</title><p>Setting up.</p>`, with
   `format: "html"`. Publish, keeping each answer's `page`:
   - `events` with `data: "shared"`, `meeting`, `setup`, and `store` with `data: "owner"`;
   - one `builder` per host with `data: "collect"`;
   - Events and Store again (`id`) with `<!doctype html><meta name="robots" content="noindex"><title>Nothing
     here</title><p>Nothing here.</p>`: they only hold data.

   Then `site_template` each Builder to Meeting, and `site_owner_key` the Store with `rotate`: that answer's
   `owner_key` is a secret, which goes only on Setup.
5. **Boards**, only those the slides use: `board_list` with `include_archived`. A board of that name that is
   archived stops setup: ask the person to restore or rename it. Otherwise use the one there (a second meeting
   reuses it) or `board_create` it, then `board_link` with `get`, or `rotate` when that is null. `boards` is
   `{"safety": "<url>", …}`, `{}` when there are none.
6. **Store records**, with `site_data_add` on the Store, in this order:
   `{"kind": "template", "title": …, "schedule": …, "slides": …}`, then
   `{"kind": "nextup", "op": "roster", "hosts": […], "from": "YYYY-MM-DD"}`.
7. **Populate**, with `site_publish` and each page's `id`:
   - `deck` is `meeting.html` with `render.js` inlined and `BOARDS` = `boards`.
   - **Meeting:** `deck` with `EVENTS_URL` = the Events `data_url`. Never the Store's.
   - **Each Builder:** `builder.html` with `nextup.js` inlined, `DECK_JSON` = the text of `deck` with
     `EVENTS_URL` = `""`, as one JSON string (Preview's copy, which sends no events); `STORE_DATA` and
     `EVENTS_DATA` = those pages' `data_url`; `FINISH_URL` = this Builder's own absolute `finish_url`; `HOST` =
     the host's name.
   - **Setup:** `setup.html` with `nextup.js` inlined, `STORE_DATA`, `EVENTS_DATA`, `OWNER_KEY` = the owner key,
     and `BUILDERS_JSON` = `[{"host": "Ana", "url": "<that Builder's address>"}, …]`.
8. **Hand out the links.** The owner gets Setup's address; never put it on another page. Each host gets their
   Builder's address. Keep the owner key out of every other page and message.

## Every day

The host opens their Builder, fills in the slides, checks Preview, and presses Finish; the same date again updates
the same page. Optionally write `{"kind": "today", …}` to the Store with `site_data_add`: Builders show its age.

## Later changes

A board link turned off or rotated: repeat steps 5 and 7. Revoking a host, and repair after a restore (a restore
turns every grant off), are scripted in `skills/morning-meeting/tools/setup.py` at the same commit, which runs with
the agent link: `--revoke <host>` and `--repair`. Confirm the current hosts with the owner in chat, never from a
restored Setup page.
