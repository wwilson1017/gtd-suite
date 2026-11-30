// Next Up: who hosts the next meetings, as a pure fold of two record streams (no snapshot is ever stored).
//   1. The Store's owner edit ops, in id order (Setup writes them with the owner key):
//        {kind:'nextup', op:'roster', hosts:[...], from:'YYYY-MM-DD'}   starts a rotation; presentations before `from` don't count
//        {kind:'nextup', op:'add'|'remove'|'out'|'in', host}
//        {kind:'nextup', op:'move', host, to}                          to = new 0-based position
//        {kind:'nextup', op:'cross'|'uncross', host, date}              the owner's correction for one date
//   2. The Events page's visitor {kind:'presented', date, host} events, posted by Meeting pages.
// Records whose server-supplied `by` is wrong are ignored. For each date the first valid event (lowest id) wins,
// unless an owner uncross names that host and date. Owner ops and events are folded separately, so the answer
// doesn't depend on how the two pages' ids interleave.
// simplification: Out is judged by the final roster state, not as of each date; upgrade path: dated out/in ops.
(function (root) {
  const DAY = /^\d{4}-\d{2}-\d{2}$/;
  const isDate = d => typeof d === 'string' && DAY.test(d) && !isNaN(Date.parse(d + 'T00:00:00Z'));

  function fold(storeRecords, eventRecords) {
    let hosts = [], out = new Set(), from = '';
    const cross = new Map(), uncross = new Set();             // date -> host; 'host|date'
    for (const r of [...storeRecords].sort((a, b) => a.id - b.id)) {
      const d = r && r.by === 'owner' && r.data;
      if (!d || d.kind !== 'nextup' || typeof d.op !== 'string') continue;
      const h = typeof d.host === 'string' ? d.host : '';
      if (d.op === 'roster' && Array.isArray(d.hosts)) {
        hosts = [...new Set(d.hosts.filter(x => typeof x === 'string' && x))];
        out = new Set(); cross.clear(); uncross.clear(); from = isDate(d.from) ? d.from : '';
      } else if (d.op === 'add' && h && !hosts.includes(h)) hosts.push(h);
      else if (d.op === 'remove') { hosts = hosts.filter(x => x !== h); out.delete(h); }
      else if (d.op === 'out' && hosts.includes(h)) out.add(h);
      else if (d.op === 'in') out.delete(h);
      else if (d.op === 'move' && hosts.includes(h) && Number.isInteger(d.to)) {
        hosts = hosts.filter(x => x !== h); hosts.splice(Math.max(0, Math.min(hosts.length, d.to)), 0, h);
      } else if (d.op === 'cross' && hosts.includes(h) && isDate(d.date)) cross.set(d.date, h);
      else if (d.op === 'uncross' && isDate(d.date)) { uncross.add(h + '|' + d.date); if (cross.get(d.date) === h) cross.delete(d.date); }
    }
    // Events: first valid per date wins; an owner cross for a date beats an event for it.
    const byDate = new Map(cross);
    for (const r of [...eventRecords].sort((a, b) => a.id - b.id)) {
      const d = r && r.by === 'visitor' && r.data;
      if (!d || d.kind !== 'presented' || !isDate(d.date) || !hosts.includes(d.host)) continue;
      if (d.date < from || byDate.has(d.date) || uncross.has(d.host + '|' + d.date)) continue;
      byDate.set(d.date, d.host);
    }
    // Walk the counted dates in order: a host is crossed off once per round; a round ends when every active host has gone.
    const active = hosts.filter(h => !out.has(h));
    let crossed = new Set();
    const counted = [...byDate.entries()].filter(([date]) => date >= from).sort(([a], [b]) => a < b ? -1 : 1);
    for (const [, h] of counted) {
      crossed.add(h);
      if (active.length && active.every(x => crossed.has(x))) crossed = new Set();
    }
    return { hosts, out: [...out], crossed: [...crossed], next: active.filter(h => !crossed.has(h)), counted };
  }

  // The first meeting date of date's month, from the template's schedule (weekdays 0=Sun..6=Sat); history plays no part.
  function firstMeetingOfMonth(schedule, date) {
    const [y, m] = date.split('-').map(Number);
    for (let day = 1; day <= 7; day++) {
      const t = new Date(Date.UTC(y, m - 1, day));
      if (schedule.includes(t.getUTCDay())) return t.toISOString().slice(0, 10);
    }
    return null;
  }

  // Who comes after `host` presents: the rest of this round (a new round when host is its last), starting from the
  // host after them in roster order. Today's host is never in it. A host not on the roster leaves the list as it is.
  function after(state, host) {
    const at = state.hosts.indexOf(host);
    if (at < 0) return state.next;
    let rest = state.next.filter(h => h !== host);
    if (!rest.length) rest = state.hosts.filter(h => h !== host && !state.out.includes(h));
    const n = state.hosts.length, pos = h => (state.hosts.indexOf(h) - at + n) % n;
    return rest.sort((a, b) => pos(a) - pos(b));
  }

  const api = { fold, after, firstMeetingOfMonth, isDate };
  if (typeof module === 'object' && module.exports) module.exports = api; else root.NextUp = api;
})(this);
