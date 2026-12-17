// Slide rules: which template slides are due on a date, and which item a rotating list shows. Pure, no page access.
// A template slide has:
//   when:      "daily" (or absent) | "first" (the first meeting of the month) | [weekdays, 0=Sun..6=Sat]
//   filled_by: "host" | "done" (done for you) | "rotating" (items: [...], one per meeting it is due) | "video" | "board"
// The schedule is the template's meeting weekdays; a date off the schedule has no slides at all. History plays no part, so a Builder preparing next week's deck
// gets the same answer as on the day.
(function (root) {
  const DAY = /^\d{4}-\d{2}-\d{2}$/;
  const isDate = d => typeof d === 'string' && DAY.test(d) && !isNaN(Date.parse(d + 'T00:00:00Z'));
  const weekday = date => new Date(date + 'T00:00:00Z').getUTCDay();
  const addDays = (date, n) => new Date(Date.parse(date + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);

  // The first meeting date of date's month: the first day of the month that falls on a scheduled weekday.
  function firstMeetingOfMonth(schedule, date) {
    for (let k = 0; k < 7; k++) {
      const d = date.slice(0, 8) + String(k + 1).padStart(2, '0');
      if (schedule.includes(weekday(d))) return d;
    }
    return null;
  }

  // Nothing is due on a day the meeting doesn't run (a weekday not in the schedule).
  function due(slide, date, schedule) {
    if (!schedule.includes(weekday(date))) return false;
    const w = slide.when;
    if (w == null || w === 'daily') return true;
    if (w === 'first') return firstMeetingOfMonth(schedule, date) === date;
    return Array.isArray(w) && w.includes(weekday(date));
  }

  // A rotating list moves on one item each meeting the slide is due, counted from `from` (the template's start).
  // simplification: counts day by day (fine for years); upgrade path: count whole weeks first.
  function rotation(slide, date, schedule, from) {
    const items = Array.isArray(slide.items) ? slide.items : [];
    if (!items.length) return '';
    let n = 0;
    for (let d = isDate(from) && from < date ? from : date; d < date; d = addDays(d, 1))
      if (schedule.includes(weekday(d)) && due(slide, d, schedule)) n++;
    return items[n % items.length];
  }

  // The size meter: the exact UTF-8 bytes of the request body Finish sends, against the server's record limit.
  const LIMIT = 300000;
  const bodyBytes = body => new TextEncoder().encode(body).length;
  const fits = body => bodyBytes(body) <= LIMIT;

  // Video links: a YouTube id, or a TikTok video id from a full link (short vm.tiktok.com links can't be read here).
  const youtubeId = v => (String(v || '').match(/^(?:https?:\/\/)?(?:www\.|m\.)?(?:youtube(?:-nocookie)?\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([\w-]{11})(?:[?&#/]|$)/) || [])[1];
  const tiktokId = v => (String(v || '').match(/^(?:https?:\/\/)?(?:www\.)?tiktok\.com\/(?:@[\w.-]+\/video|embed(?:\/v2)?)\/(\d{6,25})(?:[?&#/]|$)/) || [])[1];

  const api = { due, rotation, firstMeetingOfMonth, isDate, weekday, LIMIT, bodyBytes, fits, youtubeId, tiktokId };
  if (typeof module === 'object' && module.exports) module.exports = api; else root.MeetingRules = api;
})(this);
