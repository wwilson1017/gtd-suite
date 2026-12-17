# Lean morning meeting: background

Background for drafting a company's morning-meeting template: what the meeting is for,
what goes in it, and how segments become slides. Sources are at the end.

## What the meeting is for

- A Lean morning meeting grows people. Reviewing production is a side effect.
- FastCap (Paul Akers' company) lists its purpose as two words: "Grow People".
- It is not a status meeting. A useful test from Tennessee Cheesecake (TNC):
  if the meeting could be replaced by an email, it is a status meeting.
- It teaches people to see waste. That cannot be done with a handout or a seminar;
  it has to happen daily. It is never skipped. FastCap: "We do not miss it."

## Length and timing

- FastCap's meeting "generally takes 30 minutes, but can take up to an hour".
- FastCap started with 5 to 10 minutes and recommends others start with 5.
  Make it sustainable first; it grows on its own (FastCap's grew to 30-45 minutes).
- FastCap: everyone arrives at 7:00. 7:00-8:00 is 3S time, not regular work.
  The meeting runs 8:00-8:30. TNC runs the same pattern: 3S at 7:00, meeting at 7:30.
- Paul Akers: "The first three months were hard work." ... "After one year, we were
  on fire." (*2 Second Lean*, Ch. 8.)

## The rotating host

- At first Paul Akers or his general manager always led. When they travelled,
  the meeting suffered. So FastCap made a new person the leader every day.
- Hosting is the development exercise. Shy people learn to stand up and run a room.
  Paul Akers: "We build leaders every day at FastCap." (Ch. 8.)
- TNC rotates leaders and production-floor staff alike, keeps a "next up" list,
  and shows the next two hosts on a closing slide. People who were out keep their place.
- Keep the logistics off the host. Protect the teaching half (quote, story, questions)
  as the host's own work. TNC's advice: "Automate the first. Protect the second."

## FastCap's agenda (2011 outline, about 30-45 min)

From FastCap's own Word document, shared so others can change it. Times approximate.

1. Good morning, and announce tomorrow's meeting leader.
2. Sales numbers: yesterday's results, one minute.
3. Mistakes and discussion: read yesterday's mistakes, ask how to prevent them.
4. Raving Fans: read customer emails and letters aloud to recognize the team.
5. Product review: one product a day, passed around, then crossed off the catalog.
6. Improvement: play the latest before/after video; call on 6 people at random
   for their current improvement; tick them off a checklist.
7. FastCap Principles: quiz one person on the principles, from a checklist.
8. History and enrichment: a short history video, or one page of a book
   (FastCap read *Good to Great*, *The Toyota Way*, *Raving Fans*).
9. Constitution: quiz one person (a US-specific FastCap item).
10. Stretching: the leader leads a 3-5 minute stretch.

The book's list (Ch. 8) is the same minus the Constitution, as "product training" and
"history lesson". FastCap also does a daily eight-wastes story (see below).

## TNC's public outline (about 30 min)

TNC's meeting comes from FastCap's. Its parts, in order:

1. Opening video: a few minutes on who the host is (hobby, song, sport).
2. Good morning (date, host) and a group stretch video.
3. "2 for Safety": two safety thoughts from the room; a safety video on Mondays.
4. CI video: yesterday's improvements cut into one short video.
5. Gratitude, then announcements (month calendar, birthdays, events).
6. Quote and questions: a real quote, who said it, two or three questions.
7. Grow Together: how the host has grown since they last hosted.
8. Weekday slide: Mon product, Tue customer review, Wed/Thu core value, Fri fun video.
9. Food Safety Hero: first meeting of the month only.
10. Waste Story: the host names something overproduced; the room tells the rest
    through the other seven wastes.
11. Lean learning video (optional), not repeated within 180 days.
12. Yokoten (hand-off to second shift), Henkaten (changes today: people, method,
    material, machine), Standards (new or changed), OFI (open problems), wins.
13. Precept of the day: Taiichi Ohno's precepts or W. Edwards Deming's 14 points, by date.
14. Tomorrow's pre-op and the next hosts, from rotating lists; the closing cheer.

## The 8 wastes

Paul Akers' order, a chain reaction that starts with over-production (Ch. 14):

1. Over-production: making more, or sooner, than needed. The "mama muda".
2. Transportation: moving the product.
3. Excess inventory: the pile that results.
4. Defects: doing it wrong and redoing it.
5. Over-processing: unnecessary work done correctly.
6. Wasted motion: moving the person.
7. Waiting.
8. Wasted potential (also "unused employee genius"). Paul calls it the greatest offender.

The common mnemonic DOWNTIME (Defects, Overproduction, Waiting, Non-utilized talent,
Transportation, Inventory, Motion, Extra-processing) is the same eight. Daily ritual (TNC's
account of FastCap): one person holds up eight fingers and tells a story covering all eight.

## 3S, 2 second improvements, video

- 3S: Sort, Sweep, Standardize. Sort removes what the job doesn't need. Sweep cleans
  and inspects. Standardize makes the best way the obvious way. Paul Akers learned
  the 3-step version from Hoks, a Japanese company, so 100% of people can do it. The book
  says "sweep, sort and standardize"; order matters less than doing them. Write "3S", not "5S".
- Paul Akers: "By committing that first hour to the 3Ss, every person is given the
  opportunity to find a 2 second improvement." (Ch. 9.)
- One small improvement each, every day. Paul Akers: "Just give me a single 2 second
  improvement a day." (Ch. 9.) The bar is set so low everyone can clear it.
- Paul Akers: "Lean is simply fixing what bugs you." (He credits Karl Wadensten of VIBCO.)
- Make it stick (Harry Kenworthy, quoted in Ch. 9): set the expectation, inspect it
  (the morning improvement walk), reinforce it (show improvements in the meeting).
- Before/after videos: Paul Akers calls them the third pillar of Lean (Ch. 14).
  Phone, no editing software, about a minute: who, before, name the waste, after, so what.
- Mistakes: share them, never punish them. Paul Akers says people learn most
  by making mistakes, so keep improvements, and mistakes, small (Ch. 9).

## Mapping to template slides

In the template JSON: `when` is "daily", weekdays like `[1]`, or "first"; `filled_by` is "host", "done", "rotating", "video" or "board"; calendar and priorities come from a `today` slide.

| Segment | when | filled_by |
| --- | --- | --- |
| Welcome, then stretch | every day | done for you (date, host); fixed video |
| Safety ("2 for Safety") | every day; safety video Mondays | board: Safety |
| Yesterday's numbers | every day | done for you, or host |
| Mistakes / OFI | every day | board: OFI |
| Changes today | every day | board: Henkaten |
| Improvement video (before/after) | every day | fixed video, or host link |
| Quote and questions | every day | host |
| Host growth story | every day | host |
| Eight-wastes story | every day | host; or rotating list, one waste per meeting |
| Principle / precept of the day | every day | rotating list |
| Customer letter (Raving Fans) | certain weekdays | rotating list, each used once |
| Product review | certain weekdays | rotating list (catalog) |
| Core value | certain weekdays | rotating list |
| History, book page or learning video | certain weekdays | host |
| Recognition award | first meeting of the month | host |
| Announcements / calendar | every day | done for you, plus host |
| Next hosts, closing cheer | every day | rotating list; done for you |

Rules of thumb:

- Keep the teaching slides (quote, story, questions) as `host`. Never auto-fill them.
- Anything that cycles (wastes, principles, precepts, products, values) is a rotating list.
- Live lists of open items (Safety, OFI, Henkaten) are boards that carry over daily.
- A new company should start with 4-5 segments and about 5-10 minutes, then grow.

## Sources

- Paul A. Akers, *2 Second Lean*, 3rd ed., Ch. 8 and 9 (free ebook): https://paulakers.net/wp-content/uploads/dlm_uploads/2015/12/2SL-3rd-ebook-20160929.epub
- FastCap morning meeting outline (Word, 2011): https://paulakers.net/wp-content/uploads/2011/11/MorningMeeting-20111107.doc
- TNC, The Morning Meeting: https://tncheesecake.com/teach/two-second-lean/the-morning-meeting.html
- TNC, The Morning Meeting, Built in Software: https://tncheesecake.com/teach/cake-os/morning-meeting.html
- TNC lessons (8 wastes, 3S, fix what bugs you, video), all under
  https://tncheesecake.com/teach/two-second-lean/ (index: https://tncheesecake.com/teach/llms.txt)
