// deckRender(record): the meeting's slides from a frozen record. Inlined into meeting.html (and so into Builder's Preview).
// record = {date:'YYYY-MM-DD', title, host, slides:[{type:'text', title, text} | {type:'picture', src, alt} | {type:'video', youtube}
//           | {type:'board', title, board:'safety'}]}
// Text goes in with textContent only. In Preview (window.DECK_PREVIEW) a video is its thumbnail and a link, never a player.
// A board slide reads its board link (window.DECK_BOARDS[board], set by the page) live: open cards with their owner,
// "+ Add" and "Done". In Preview it only reads: both buttons are disabled and nothing is written.
window.deckRender = record => {
  const stage = document.getElementById('stage');
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const ytId = v => (String(v || '').match(/(?:youtu\.be\/|[?&]v=|\/embed\/|\/shorts\/|^)([\w-]{11})(?:[?&#/]|$)/) || [])[1];
  const https = u => { try { return new URL(u).protocol === 'https:' ? u : ''; } catch { return ''; } };
  function board(sec, s, url) {
    const list = el('ul'), status = el('p', 'muted', 'Loading…'), form = el('form');
    const title = el('input'), owner = el('input'), add = el('button', '', '+ Add');
    title.placeholder = 'New item'; title.required = true; title.maxLength = 500; title.setAttribute('aria-label', 'New item');
    owner.placeholder = 'Owner (optional)'; owner.maxLength = 60; owner.setAttribute('aria-label', 'Owner');
    form.append(title, owner, add);
    sec.append(el('h2', '', s.title || 'Board'), list, status, form);
    const ro = !!window.DECK_PREVIEW;
    for (const i of [title, owner, add]) i.disabled = ro;
    const call = async (path, body) => {
      const r = await fetch(url + path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { cache: 'no-store' });
      const j = await r.json().catch(() => ({}));
      if (r.status === 404 && !path) throw new Error('Link turned off');
      if (!r.ok) throw new Error(j.error || 'The board answered ' + r.status);
      return j;
    };
    const load = async () => {
      try {
        if (!/^https?:\/\//.test(url || '')) throw new Error('Link turned off');
        const b = await call('');
        const done = new Set(b.columns.filter(c => c.done).map(c => c.id));
        const open = b.cards.filter(c => !done.has(c.column_id));
        list.replaceChildren(...open.map(c => {
          const li = el('li', '', c.title), btn = el('button', '', 'Done');
          if (c.owner) li.append(el('span', 'muted', ' · ' + c.owner));
          btn.disabled = ro;
          btn.onclick = () => { btn.disabled = true; act(() => call(`/cards/${c.id}/done`, {})); };
          li.append(btn);
          return li;
        }));
        status.textContent = open.length ? '' : 'Nothing open.';
        form.hidden = false;
      } catch (e) { list.replaceChildren(); status.textContent = e.message; form.hidden = e.message === 'Link turned off'; }
    };
    // A write, then a fresh read; a refusal stays on screen after the read.
    const act = async write => {
      let error = '';
      try { await write(); } catch (e) { error = e.message; }
      await load();
      if (error) status.textContent = error;
    };
    form.onsubmit = e => {
      e.preventDefault();
      if (ro || !title.value.trim()) return;
      add.disabled = true;
      act(async () => { await call('/cards', { title: title.value.trim(), owner: owner.value.trim() }); title.value = owner.value = ''; })
        .finally(() => add.disabled = false);
    };
    load();
  }
  stage.replaceChildren();
  for (const s of record.slides || []) {
    let sec = el('section');
    if (s.type === 'picture' && https(s.src)) {
      sec.className = 'photo fit';
      const img = el('img'); img.src = https(s.src); img.alt = s.alt || ''; sec.append(img);
    } else if (s.type === 'video' && ytId(s.youtube)) {
      const id = ytId(s.youtube);
      if (window.DECK_PREVIEW) {
        sec.className = 'photo fit';
        const img = el('img'); img.src = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`; img.alt = 'Video thumbnail';
        const label = el('h2', 'label'), span = el('span'), a = el('a', '', 'Open on YouTube');
        a.href = 'https://www.youtube.com/watch?v=' + id; a.target = '_blank'; a.rel = 'noreferrer noopener';
        span.append(a); label.append(span); sec.append(img, label);
      } else {
        sec.className = 'photo';
        const f = el('iframe'); f.title = s.title || 'Video';
        f.dataset.src = `https://www.youtube-nocookie.com/embed/${id}?rel=0&playsinline=1`;
        f.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
        if (s.advance) f.dataset.advance = '';
        sec.append(f);
      }
    } else if (s.type === 'board') {
      sec.className = 'board';
      board(sec, s, (window.DECK_BOARDS || {})[s.board]);
    } else {
      sec.className = 'center';
      sec.append(el('h1', '', s.title || ''));
      for (const line of String(s.text || '').split('\n').filter(Boolean)) sec.append(el('p', 'muted', line));
    }
    stage.append(sec);
  }
};
