# Morning meeting: setup over MCP

A morning meeting is a set of Simple Sites pages, no app. Setup happens in chat; after that, each meeting day one
host fills in their Builder page and presses Finish, with no account and no AI, which publishes that date's deck from
the Meeting template. Next Up tracks whose turn it is. Everything below uses only this server's tools and the
`files` that came with this guide. Read `files["lean.md"]` before drafting a template: it has the Lean background
and how agenda segments map to slides.

| Page | `data` | Who gets the link | Holds |
|---|---|---|---|
| Setup | off | the owner only, never linked from any page | the Store's owner key, every Builder link |
| Store | `owner` (visitor posts refused) | Builders (read) | owner records: the template, Next Up ops, the today record, quote ideas |
| Events | `shared` | Builders, and every published deck | `presented` events only |
| Builder (one per host) | `collect` | that host | its own `finish_url`; nothing secret |
| Meeting (the template) | off | nobody: only filled copies are seen | the deck engine, `render.js`, the Events URL |

## Filling a kit file

`files` maps a file name to its text: `meeting.html`, `builder.html`, `setup.html`, `render.js`, `rules.js`,
`nextup.js` and `lean.md`.

- A **slot** is the quoted string `"__NAME__"`, quotes included. Replace the whole thing with a JSON value: a URL,
  key or name as a JSON string (`"https://…"`), a list or object as JSON, or `null`. In every value, write each `<`
  as `\u003c`, so nothing can close the page's `<script>`.
- `/*RENDER_JS*/` in `meeting.html` is replaced by the text of `render.js`; `/*NEXTUP_JS*/` in `builder.html` and
  `setup.html` by the text of `nextup.js`; `/*RULES_JS*/` in `builder.html` by the text of `rules.js`.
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
     each missing file to its url with its headers, then call again with the same manifest.
     `import/out/index.html` is the imported deck: one `<section>` per old slide, its words as they were, and each
     picture as a reference `assets/<name>` that names its file. A picture's absolute URL is the assets site's
     address followed by that `<name>`; use it as a picture slide's `src`.
   - **Without one:** start from the starter template in step 3, built from what the person tells you. A PDF's
     pages can become picture slides once they are pictures at an absolute https address: ask the person for those
     addresses.
3. **Draft the template** with the person, from their old deck and `lean.md` (see Slide rules):
   ```json
   {"title": "Morning meeting", "schedule": [1,2,3,4,5], "hosts": ["Ana", "Ben"], "from": "2026-12-01",
    "slides": [{"type": "text", "title": "Good morning", "text": "Safety first\nThree things today", "filled_by": "host"},
               {"type": "video", "title": "Opening video", "filled_by": "host"},
               {"type": "video", "title": "Safety video", "youtube": "https://www.youtube.com/watch?v=…", "when": [1], "filled_by": "video", "advance": true},
               {"type": "board", "title": "Safety", "board": "safety", "filled_by": "board"},
               {"type": "quote", "title": "Quote of the day", "filled_by": "host"},
               {"type": "today", "title": "Today's priorities", "section": "starred", "filled_by": "done"},
               {"type": "text", "title": "Waste of the day", "filled_by": "rotating", "items": ["Defects", "Overproduction", "…"]},
               {"type": "picture", "src": "https://…/abc.png", "alt": "Hero wheel", "when": "first", "filled_by": "done"},
               {"type": "text", "title": "Thank you", "nextup": true, "filled_by": "done"}]}
   ```
   `schedule` holds the meeting weekdays, 0 = Sunday to 6 = Saturday. The last slide is the closing slide;
   `nextup: true` fills it with who is next. A board slide names a board by key: `safety`, `ofi` or `henkaten`,
   which are the Projects boards Safety, OFI and Henkaten unless the person names them otherwise (keep that as
   `"boards": {"safety": "Safety", …}`, key to board name, for step 5).
4. **Create the pages** with placeholder content, to learn their ids and addresses. Placeholder:
   `<!doctype html><meta name="robots" content="noindex"><title>Setting up</title><p>Setting up.</p>`, with
   `format: "html"`. Publish, keeping each answer's `page`:
   - `events` with `data: "shared"`, `meeting`, `setup`, and `store` with `data: "owner"` (only owner writes:
     `site_data_add`, or Setup's owner key; a visitor's post gets 403);
   - one `builder` per host with `data: "collect"`;
   - Events and Store again (`id`) with `<!doctype html><meta name="robots" content="noindex"><title>Nothing
     here</title><p>Nothing here.</p>`: they only hold data.

   Then `site_template` each Builder to Meeting, and `site_owner_key` the Store with `rotate`: that answer's
   `owner_key` is a secret, which goes only on Setup.
5. **Boards**, only those the slides use: `board_list` with `include_archived`. A board of that name that is
   archived stops setup: ask the person to restore it in Projects or rename it. Otherwise use the one there (a
   second meeting reuses it) or `board_create` it, then `board_link` with `get`, or `rotate` when that is null.
   `boards` is `{"safety": "<url>", …}` by key, `{}` when there are none.
6. **Store records**, with `site_data_add` on the Store, in this order:
   `{"kind": "template", "title": …, "schedule": …, "from": …, "slides": …}`, then
   `{"kind": "nextup", "op": "roster", "hosts": […], "from": "YYYY-MM-DD"}`.
7. **The video library** (optional). Thomas Riner keeps a finder of about 11,000 Lean videos at
   https://thomasriner.com/lean-farming-innovation/, and he OK'd fetching it. With a way to fetch pages, get it
   with `Accept: text/html`; the library is the JSON in its `<script type="application/json" id="tr-catalog">`.
   Trim it to `{"credit": "Thomas Riner's Lean video library", "source": "<that address>", "categories":
   [[name], …], "videos": [[id, title, [main category numbers]], …]}`, keeping only rows whose id is an 11-character
   YouTube id (`trim_catalog` in `skills/morning-meeting/tools/setup.py` at the same commit does exactly this).
   Embed it only when the whole Builder with it fits the account's page limit (`page_bytes`) and one 4 MiB MCP
   request; otherwise, or when the fetch fails, use `null`, and the video step links out to his finder, credited.
   Never store the library anywhere else.
8. **Populate**, with `site_publish` and each page's `id`:
   - `deck` is `meeting.html` with `render.js` inlined and `BOARDS` = `boards`.
   - **Meeting:** `deck` with `EVENTS_URL` = the Events `data_url`. Never the Store's.
   - **Each Builder:** `builder.html` with `nextup.js` and `rules.js` inlined, `DECK_JSON` = the text of `deck`
     with `EVENTS_URL` = `""`, as one JSON string (Preview's copy, which sends no events); `STORE_DATA` and
     `EVENTS_DATA` = those pages' `data_url`; `FINISH_URL` = this Builder's own absolute `finish_url` (a relative
     path on an own address goes to the content host, which refuses posts); `HOST` = the host's name;
     `CATALOG_JSON` = the library from step 7, or `null`.
   - **Setup:** `setup.html` with `nextup.js` inlined, `STORE_DATA`, `EVENTS_DATA`, `OWNER_KEY` = the owner key,
     and `BUILDERS_JSON` = `[{"host": "Ana", "url": "<that Builder's address>"}, …]`.
9. **Hand out the links.** The owner gets Setup's address; never put it on another page. Each host gets their
   Builder's address. Keep the owner key out of every other page and message.

## Slide rules

Each template slide has a `when` and a `filled_by`. A date whose weekday isn't in the template's `schedule` has
no meeting: the Builder says so and won't publish. On a meeting day it shows only the slides due.

| `when` | Due |
|---|---|
| `"daily"` (or left out) | every meeting |
| `[1, 3]` | those weekdays (0 is Sunday) |
| `"first"` | the first meeting of the month: the first day of the month on a `schedule` weekday |

| `filled_by` | The host… |
|---|---|
| `"host"` | fills it in: `text` (title, words, up to 4 photos), `picture` (one photo), `video` (a YouTube or TikTok link, or one from the library), `quote` (quote, who said it, questions, or one of the ideas) |
| `"done"` | sees "Done for you": fixed words or a picture, a `today` slide (a `section` of the today record), or the closing `nextup` slide |
| `"rotating"` | sees "Done for you": one of `items`, moving on one each meeting the slide is due, counted from the template's `from` |
| `"video"` | sees "Done for you": a fixed `youtube` link; `"advance": true` moves on when it ends |
| `"board"` | sees "Done for you": a live board |

A slide without `filled_by` counts pictures, boards and the closing slide as done for you and the rest as the
host's. Hosts can add their own slides after any step. Finish sends the resolved slides, so a later template edit
never changes a published deck. The owner edits the template as JSON on Setup.

## The today record

One Store owner record, for the meeting date, that hosts build slides from. Hosts see it; deck holders see only
what a host puts on a slide. Build it with this server's tools:

| `sections` key | From |
|---|---|
| `starred` | `todo_list` starred next actions |
| `calendar` | `calendar_list` for today: time and title |
| `waiting` | `todo_list` status `waiting_for`: who, what, since when |
| `wins` | `todo_changes` since yesterday: to-dos done yesterday |
| `checkins` | `activity_list`: today's check-in questions and answers |

```json
{"kind": "today", "date": "2026-12-01", "sections": {"starred": ["Ship the holiday order"], "calendar": ["9:00 Supplier call"],
 "waiting": ["Lid quote from the supplier (since Nov 24)"], "wins": ["3S of dry storage done"], "checkins": ["…"]}}
```

Write it with `site_data_add` on the Store. Always set `date` to the meeting day: the Builder uses the record only
on that date, and shows any other (or one without a date) as stale with its slides empty, so old data is never
published. Each item is one short line; leave out anything private the room shouldn't see. If the AI can run on a
schedule, offer to refresh it shortly before each meeting.

## Quote ideas

When asked, suggest 3–5 quotes with 2–3 discussion questions each, from **real people only**, each with a source a
host can open (a book page, an interview, Wikiquote). Never invent or paraphrase a quote; drop any you can't source.
Write `{"kind": "ideas", "date": "…", "quotes": [{"text": "…", "by": "…", "source": "https://…", "questions":
["…"]}]}` with `site_data_add` on the Store. The host picks one on the quote step, edits it, or writes their own.

## Later changes

Keep a note in chat of every page id setup made; without one, find this meeting's pages with `site_list` (their
addresses start `store-`, `builder-`, `events-`, `meeting-`, `setup-`) and ask the owner which are this meeting's.

**A board link turned off or rotated:** repeat steps 5 and 8, then re-Finish today's deck.

**Moving the Store** (both flows below): read the old Store's records with `site_data` (oldest first; page on with
`since` = `next` while `more`), keeping only records whose `by` is `owner`. Publish a fresh `store` with
`data: "owner"`, republish it with the "Nothing here" page, and `site_owner_key` it with `rotate`. Write to it with
`site_data_add`, in this order: the latest `template` record, every `nextup` record in its original order (plus
the `remove` op below, last), the latest `today` record, the latest `ideas` record. Leave out a kind that has none.

**Adding a host:** publish a fresh `builder` for them (`data: "collect"`), `site_template` it to Meeting, and
populate it as in step 8, with the same deck, Store, Events and library as the other Builders and its own
`finish_url` and name. Write `{"kind": "nextup", "op": "add", "host": "<name>"}` to the Store with
`site_data_add` (or the owner key). Republish Setup as in step 8 with every Builder's link, theirs included, and
give the new host their Builder link. Setup's own Add host only offers people who already have a Builder (someone
taken out of the rotation), so a brand-new name always comes through you, and nobody comes up next without a page
to build from.

**Revoking a host:** `site_unpublish` their Builder. Move the Store, adding
`{"kind": "nextup", "op": "remove", "host": "<host>"}` after the copied ops. Republish Setup and every other
Builder as in step 8 with the new Store's `data_url` and owner key (the deck and the other slots are unchanged).
Then `site_unpublish` the old Store, so the host's saved copy of its address stops answering. The owner keeps the
same Setup link and the other hosts their Builder links.

**After a restore** (it turns every grant off: Builders stop publishing and the owner key is dead; it can also
delete pages made after the snapshot and bring retired ones back published, so trust no page id):
1. Confirm the current hosts with the owner in chat, never from the restored Setup page.
2. Of every Store this meeting has had, take the newest one that still exists and move the Store from it (no
   `remove` op). If none exists, write step 6's records afresh.
3. `site_unpublish` every old Store and Builder still listed, retired ones included.
4. Publish a fresh `builder` (`data: "collect"`) per confirmed host and `site_template` each to Meeting.
5. Repeat steps 5 and 8: Meeting, every new Builder and Setup, with the new Store and owner key. Hand each host
   their new Builder link; the owner keeps Setup's.
