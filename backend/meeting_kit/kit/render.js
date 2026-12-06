// deckRender(record): the meeting's slides from a frozen record. Inlined into meeting.html (and so into Builder's Preview).
// record = {date:'YYYY-MM-DD', title, host, slides:[...]}, each slide one of
//   {type:'text', title, text, pictures:[src]}  lays itself out: words only (centred, or a list when long), words and
//                                               pictures side by side, or pictures only (one fills, 2-4 a collage)
//   {type:'picture', src, alt} | {type:'video', youtube | tiktok, advance} | {type:'quote', text, cite, questions:[]}
//   {type:'board', title, board:'safety'}
// Text goes in with textContent only; a picture is https or a data:image (a host's shrunk photo).
// In Preview (window.DECK_PREVIEW) a video is its thumbnail and a link, never a player.
// A board slide reads its board link (window.DECK_BOARDS[board], set by the page) live: open cards with their owner,
// "+ Add" and "Done". In Preview it only reads: both buttons are disabled and nothing is written.
window.deckRender = record => {
  const stage = document.getElementById('stage');
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const ytId = v => (String(v || '').match(/(?:youtu\.be\/|[?&]v=|\/embed\/|\/shorts\/|\/live\/|^)([\w-]{11})(?:[?&#/]|$)/) || [])[1];
  const ttId = v => (String(v || '').match(/tiktok\.com\/(?:@[\w.-]+\/video|embed(?:\/v2)?)\/(\d{6,25})/) || [])[1];
  const https = u => { try { return new URL(u).protocol === 'https:' ? u : ''; } catch { return ''; } };
  const pic = u => /^data:image\/(webp|png|jpeg);base64,[\w+/=]+$/.test(u || '') ? u : https(u);
  const img = (src, alt) => { const i = el('img'); i.src = pic(src); i.alt = alt || ''; return i; };
  const lines = s => String(s || '').split('\n').map(x => x.trim()).filter(Boolean);
  // Preview's stand-in for a player: a picture (or a dark slide) and an "Open on ..." link in a new tab.
  function stand(sec, thumb, href, label) {
    sec.className = thumb ? 'photo fit' : 'center';
    const box = el('h2', 'label'), span = el('span'), a = el('a', '', label);
    a.href = href; a.target = '_blank'; a.rel = 'noreferrer noopener';
    span.append(a); box.append(span);
    if (thumb) sec.append(img(thumb, 'Video thumbnail'));
    sec.append(box);
  }
  function words(sec, s) {
    const pics = (Array.isArray(s.pictures) ? s.pictures : []).filter(pic).slice(0, 4), ls = lines(s.text);
    const collage = () => { const c = el('div', 'collage' + (pics.length === 4 ? ' two-rows' : '')); c.append(...pics.map(u => img(u))); return c; };
    if (pics.length && !ls.length) {                       // pictures only: they fill the slide, the title on a label
      sec.className = 'photo fit';
      sec.append(pics.length === 1 ? img(pics[0], s.title) : collage());
      if (s.title) { const l = el('h2', 'label'); l.append(el('span', '', s.title)); sec.append(l); }
      return;
    }
    const text = pics.length ? el('div') : sec;
    const dense = ls.length > 5 || ls.join(' ').length > 260;
    if (s.title) text.append(el(pics.length || ls.length > 3 ? 'h2' : 'h1', '', s.title));
    if (ls.length > 3) { const ul = el('ul', 'lines'); ul.append(...ls.map(x => el('li', '', x))); text.append(ul); }
    else for (const x of ls) text.append(el('p', 'muted', x));
    if (pics.length) {                                     // words beside the pictures
      sec.className = 'split' + (dense ? ' dense' : '');
      const right = pics.length === 1 ? img(pics[0]) : collage();
      if (pics.length > 1) right.classList.add('pics');
      sec.append(text, right);
    } else sec.className = (ls.length > 3 ? 'list' : 'center') + (dense ? ' dense' : '');
  }
  function board(sec, s, url) {
    const list = el('ul'), status = el('p', 'muted', 'Loading…'), form = el('form');
    const title = el('input'), owner = el('input'), add = el('button', '', '+ Add');
    title.placeholder = 'New item'; title.required = true; title.maxLength = 500; title.setAttribute('aria-label', 'New item');
    owner.placeholder = 'Owner (optional)'; owner.maxLength = 60; owner.setAttribute('aria-label', 'Owner');
    form.append(title, owner, add);
    sec.append(el('h2', '', s.title || 'Board'), list, status, form);
    const ro = !!window.DECK_PREVIEW;
    for (const i of [title, owner, add]) i.disabled = ro;
    // Preview re-renders on every keystroke: it reads each board once per page, so it never hits the board's limits.
    const cache = ro ? (window.deckBoardReads = window.deckBoardReads || {}) : null;
    const call = async (path, body) => {
      if (cache && !path && !body) return cache[url] = cache[url] || get(path).catch(e => { delete cache[url]; throw e; });
      return get(path, body);
    };
    const get = async (path, body) => {
      const r = await fetch(url + path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { cache: 'no-store' });
      const j = await r.json().catch(() => ({}));
      if (r.status === 404 && !path) throw new Error('Link turned off');
      if (!r.ok) throw new Error(j.error || 'The board answered ' + r.status);
      return j;
    };
    // Overlapping Add/Done clicks each reload; only the latest load started may draw, so a stale read never wins.
    let loads = 0, revoked = false;
    const load = async () => {
      const mine = ++loads;
      try {
        if (!/^https?:\/\//.test(url || '')) throw new Error('Link turned off');
        const b = await call('');
        if (mine !== loads) return false;
        revoked = false;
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
      } catch (e) {
        if (mine !== loads) return false;
        revoked = e.message === 'Link turned off';
        list.replaceChildren(); status.textContent = e.message; form.hidden = revoked;
      }
      return true;
    };
    // A write, then a fresh read; a refusal stays on screen after the read, unless the read found the link turned
    // off (that says more than the write's error) or a newer read has drawn since.
    const act = async write => {
      let error = '';
      try { await write(); } catch (e) { error = e.message; }
      if ((await load()) && error && !revoked) status.textContent = error;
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
    const sec = el('section');
    if (s.type === 'picture' && pic(s.src)) {
      sec.className = 'photo fit'; sec.append(img(s.src, s.alt));
    } else if (s.type === 'video' && ytId(s.youtube)) {
      const id = ytId(s.youtube);
      if (window.DECK_PREVIEW) stand(sec, `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, 'https://www.youtube.com/watch?v=' + id, 'Open on YouTube');
      else {
        sec.className = 'photo';
        const f = el('iframe'); f.title = s.title || 'Video';
        f.dataset.src = `https://www.youtube-nocookie.com/embed/${id}?rel=0&playsinline=1`;
        f.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
        if (s.advance) f.dataset.advance = '';
        sec.append(f);
      }
    } else if (s.type === 'video' && ttId(s.tiktok)) {    // TikTok: its own player, advanced by hand
      const id = ttId(s.tiktok);
      if (window.DECK_PREVIEW) stand(sec, '', `https://www.tiktok.com/embed/v2/${id}`, 'Open on TikTok');
      else {
        sec.className = 'photo tiktok';
        const f = el('iframe'); f.title = s.title || 'Video';
        f.dataset.src = `https://www.tiktok.com/embed/v2/${id}`;
        f.allow = 'autoplay; encrypted-media; fullscreen';
        sec.append(f);
      }
    } else if (s.type === 'quote') {
      sec.className = 'quote';
      sec.append(el('blockquote', '', s.text || ''));
      if (s.cite) sec.append(el('cite', '', '— ' + s.cite));
      const qs = (Array.isArray(s.questions) ? s.questions : []).filter(Boolean).slice(0, 3);
      if (qs.length) { const ul = el('ul', 'lines'); ul.append(...qs.map(q => el('li', '', q))); sec.append(ul); }
    } else if (s.type === 'board') {
      sec.className = 'board';
      board(sec, s, (window.DECK_BOARDS || {})[s.board]);
    } else words(sec, s);
    stage.append(sec);
  }
};
