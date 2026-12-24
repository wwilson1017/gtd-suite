// @vitest-environment jsdom
//
// Common Brain's editors save as you go (shared/autosave/useDraft): a page, a memory row and
// a brain's settings, against a small fake server that keeps versions and refuses stale ones.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../core/app', async (original) => ({
  ...(await original<typeof import('../../core/app')>()),
  APP: 'brain',
  APP_TITLE: 'Common Brain',
}));
import { flushDrafts, resetDrafts } from '../../shared/autosave/useDraft';
import { initializeBrains } from '../todo-gtd/brainSelection';
import { resetSession } from '../todo-gtd/session';
import { BrainApp } from './BrainApp';

const AT = '2026-12-20T12:00:00Z';
type Row = Record<string, unknown> & { id: number; version: number };
let brains: Record<string, unknown>[];
let memories: Row[];
let page: Row;
let apps: string[];
/** A test's own answer for a request, before the fake server's. */
let hook: (path: string, method: string, body: Record<string, unknown>) => Promise<Response> | Response | undefined;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const memory = (id: number, text: string): Row => ({
  id,
  text,
  locked: false,
  status: 'active',
  version: 1,
  created_by: 'you',
  updated_by: 'you',
  created_at: AT,
  updated_at: AT,
});
const overview = () => ({
  memories: memories.filter((m) => m.status === 'active'),
  pages: [{ ...page, body: undefined }],
  folders: [],
  ais: [],
  caps: { ais: 3, memories: 50, pages: 50 },
  nudge: false,
  custom_instruction: '',
});
/** A write the server takes when the version is current: secrets blanked, confidential asked. */
function write(row: Row, body: Record<string, unknown>) {
  if (body.version !== row.version) return json({ detail: 'It changed somewhere else.' }, 409);
  const { version: _v, allow_visible, ...fields } = body;
  void _v;
  if (
    String(row.body ?? '').includes('confidential: true') &&
    typeof fields.body === 'string' &&
    !fields.body.includes('confidential: true') &&
    !allow_visible
  )
    return json({ detail: { confidential_removed: true, message: 'Saving this shows the page to every key.' } }, 400);
  let removed: { kind: string; count: number }[] = [];
  if (typeof fields.body === 'string' && fields.body.includes('sk-')) {
    fields.body = fields.body.replace(/sk-\w+/g, '[removed]');
    removed = [{ kind: 'secret', count: 1 }];
  }
  Object.assign(row, fields, { version: row.version + 1, updated_by: 'you' });
  return json({ ...row, removed });
}
async function server(url: string, init: RequestInit = {}) {
  const path = url.split('?')[0];
  const method = init.method ?? 'GET';
  const body = init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
  const own = await hook(path, method, body);
  if (own) return own;
  if (path === '/api/app/session')
    return json({
      list_id: 7,
      state: 'active',
      email: null,
      verified: false,
      hosted: true,
      mail: false,
      apps,
      brains,
      caps: { brains: 10 },
    });
  if (path === '/api/config') return json({ app: 'brain', apps: {} });
  if (path === '/api/app/brains')
    return json({ brains, caps: { brains: 10, links: 3, raisable: false }, link_brains: [11] });
  if (path === '/api/app/brains/11' && method === 'PUT') return json(Object.assign(brains[0], body));
  if (path === '/api/app/brain') return json(overview());
  if (path === '/api/app/brain/pages/3') return method === 'PUT' ? write(page, body) : json(page);
  const m = /^\/api\/app\/brain\/memories\/(\d+)$/.exec(path);
  const row = m && memories.find((r) => r.id === Number(m[1]));
  if (row) return method === 'PUT' ? write(row, body) : json(row);
  if (path === '/api/app/brain/move') return json({ ok: true });
  return json({});
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetSession();
  resetDrafts();
  localStorage.clear();
  initializeBrains(0, []);
  brains = [11, 22].map((id) => ({
    id,
    name: id === 11 ? 'Personal' : 'Work',
    folder: id === 11 ? 'personal' : 'work',
    status: 'active',
    description: 'Mine',
    rules: id === 11 ? ['Rule A', 'Rule B'] : [],
    ai_access: 'write',
    settled_at: AT,
  }));
  memories = [memory(1, 'Short answers'), memory(2, 'Runs on Sundays')];
  page = { ...memory(3, ''), path: 'people/sam', title: 'Sam', body: 'Sam runs.', format: 'markdown', size: 9 };
  apps = ['brain'];
  hook = () => undefined;
  fetchMock = vi.fn(server);
  vi.stubGlobal('fetch', fetchMock);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function mount(at: string) {
  window.history.replaceState({}, '', at);
  await act(async () => root.render(<BrainApp />));
}
const q = <T extends Element = HTMLInputElement>(selector: string) => host.querySelector(selector) as T;
async function click(text: string, among = 'button,a') {
  const el = [...host.querySelectorAll(among)].find((e) => e.textContent?.trim() === text) as HTMLElement;
  expect(el, `Missing ${text}`).toBeTruthy();
  await act(async () => el.click());
}
async function type(selector: string, text: string) {
  const el = q<HTMLInputElement | HTMLTextAreaElement>(selector);
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function leave(selector: string) {
  await act(async () => q(selector).dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
}
async function key(selector: string, k: string) {
  await act(async () => q(selector).dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })));
}
/** Go to another screen, as a link or Back would. */
async function go(to: string) {
  await act(async () => {
    window.history.pushState({}, '', to);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
}
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 100 && !check(); i++)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  expect(check(), what).toBe(true);
}
const wait = (text: string) => until(() => host.textContent?.includes(text) ?? false, `Missing ${text}`);
const calls = (path: string, method = 'PUT') =>
  fetchMock.mock.calls.filter(
    ([url, init]) => String(url).split('?')[0] === path && (init?.method ?? 'GET') === method,
  );
const sent = (path: string, method = 'PUT') =>
  calls(path, method).map(([, init]) => JSON.parse(init.body as string) as Record<string, unknown>);
const PAGE = '/api/app/brain/pages/3';
const MEMORY = '/api/app/brain/memories/1';
const BRAIN = '/api/app/brains/11';

describe('a page', () => {
  it('saves a field when it is left, the path on Enter and the format at once; Close leaves the editor', async () => {
    await mount('/app/p/3?edit=1');
    await until(() => !!q('[aria-label="Title"]'), 'the editor');
    await type('[aria-label="Title"]', 'Sam L');
    expect(sent(PAGE)).toEqual([]);
    await leave('[aria-label="Title"]');
    await until(() => sent(PAGE).length === 1, 'the title saved');
    expect(sent(PAGE)[0]).toEqual({ title: 'Sam L', version: 1 });
    await type('[aria-label="Path"]', 'people/sam-l');
    await key('[aria-label="Path"]', 'Enter');
    await until(() => sent(PAGE).length === 2, 'the path saved');
    expect(sent(PAGE)[1]).toEqual({ path: 'people/sam-l', version: 2 });
    const select = q<HTMLSelectElement>('[aria-label="Format"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, 'html');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await until(() => sent(PAGE).length === 3, 'the format saved');
    expect(sent(PAGE)[2]).toEqual({ format: 'html', version: 3 });
    await click('Close');
    await until(() => !window.location.search.includes('edit'), 'edit=1 cleared');
    await wait('version 4');
    expect(q('h1').textContent).toBe('Sam L');
  });

  it('shows what the server kept when it blanks a secret, and says so', async () => {
    await mount('/app/p/3?edit=1');
    await until(() => !!q('[aria-label="The page"]'), 'the editor');
    await type('[aria-label="The page"]', 'Sam key sk-abc123');
    await leave('[aria-label="The page"]');
    await wait('We removed a secret');
    expect(q<HTMLTextAreaElement>('[aria-label="The page"]').value).toBe('Sam key [removed]');
  });

  it('asks before taking confidential: true off, and asks again when the confirmed save meets a newer page', async () => {
    page.body = '---\nconfidential: true\n---\nSecret plan';
    await mount('/app/p/3?edit=1');
    await until(() => !!q('[aria-label="The page"]'), 'the editor');
    await type('[aria-label="The page"]', 'Secret plan');
    await leave('[aria-label="The page"]');
    await wait('Saving this shows the page to every key.');
    // Someone renames the page meanwhile: the confirmed save meets a 409.
    Object.assign(page, { title: 'Sam (renamed)', version: 2 });
    await click('Save anyway');
    await until(() => sent(PAGE).length >= 3, 'the confirmed save, then a fresh try');
    expect(sent(PAGE).map((b) => [b.version, b.allow_visible])).toEqual([
      [1, undefined],
      [1, true],
      [2, undefined],
    ]);
    await wait('Save anyway');
    await click('Save anyway');
    await until(() => page.body === 'Secret plan', 'saved once confirmed again');
    expect(sent(PAGE).at(-1)).toEqual({ body: 'Secret plan', version: 2, allow_visible: true });
  });

  it('offers their copy or mine when the page changed elsewhere', async () => {
    await mount('/app/p/3?edit=1');
    await until(() => !!q('[aria-label="The page"]'), 'the editor');
    Object.assign(page, { body: 'Theirs', version: 2, updated_by: 'Claude' });
    await type('[aria-label="The page"]', 'Mine');
    await leave('[aria-label="The page"]');
    await wait('Changed by Claude while you were editing. Your text is still here.');
    expect(q<HTMLTextAreaElement>('[aria-label="The page"]').value).toBe('Mine');
    await click('Keep mine');
    await until(() => page.body === 'Mine', 'mine saved');
    expect(sent(PAGE).at(-1)).toEqual({ body: 'Mine', version: 2 });
  });

  it('sends an edit to the brain it was opened in, even after a switch', async () => {
    localStorage.setItem('brain:7', '22');
    await mount('/app/p/3?edit=1');
    await until(() => !!q('[aria-label="The page"]'), 'the editor');
    await type('[aria-label="The page"]', 'Work notes');
    await act(async () => q<HTMLButtonElement>('[aria-label="Switch brain"]').click());
    await click('Personal');
    await until(() => sent(PAGE).length === 1, 'the edit saved');
    expect(new Headers(calls(PAGE)[0][1].headers).get('X-Brain')).toBe('22');
    expect(page.body).toBe('Work notes');
  });

  it('never carries "Save anyway" past another failure onto a newer page', async () => {
    page.body = '---\nconfidential: true\n---\nSecret plan';
    await mount('/app/p/3?edit=1');
    await until(() => !!q('[aria-label="The page"]'), 'the editor');
    await type('[aria-label="The page"]', 'Secret plan');
    await leave('[aria-label="The page"]');
    await wait('Saving this shows the page to every key.');
    // Try again goes out offline: that failure is not the question, so nothing confirms it.
    hook = (path, method) => (path === PAGE && method === 'PUT' ? Promise.reject(new TypeError('offline')) : undefined);
    await click('Try again');
    await wait('Could not reach the server.');
    expect(host.textContent).not.toContain('Save anyway');
    // Renamed meanwhile; back online, Try again reads it back and the server asks afresh.
    Object.assign(page, { title: 'Sam (renamed)', version: 2 });
    hook = () => undefined;
    await click('Try again');
    await wait('Saving this shows the page to every key.');
    expect(sent(PAGE).filter((b) => b.allow_visible)).toEqual([]);
    await click('Save anyway');
    await until(() => page.body === 'Secret plan', 'saved once asked about this version');
    expect(sent(PAGE).at(-1)).toEqual({ body: 'Secret plan', version: 2, allow_visible: true });
  });

  it('shares to Sites only once the edit left by Back is saved, and shares what was saved', async () => {
    apps = ['brain', 'sites'];
    let land = () => {};
    let shared: unknown = null;
    hook = (path, method, body) => {
      if (path === PAGE && method === 'PUT') return new Promise<Response>((r) => (land = () => r(write(page, body))));
      if (path === `${PAGE}/share`) {
        shared = page.body;
        return json({ address: 'https://ss.page/sam' });
      }
    };
    await mount('/app/p/3');
    await wait('Sam runs.');
    await click('Edit');
    await type('[aria-label="The page"]', 'Sam walks.');
    await act(async () => window.history.back());
    await wait('Share to Sites');
    await click('Share to Sites');
    expect(calls(`${PAGE}/share`, 'POST')).toEqual([]);
    await act(async () => land());
    await wait('Shared on Simple Sites');
    expect(shared).toBe('Sam walks.');
  });

  it('keeps the saved page when a read started before the save answers after it', async () => {
    await mount('/app/p/3');
    await wait('version 1');
    let late = () => {};
    hook = (path, method) => {
      if (path !== PAGE || method !== 'GET') return undefined;
      hook = () => undefined;
      const old = json({ ...page });
      return new Promise<Response>((r) => (late = () => r(old)));
    };
    await click('Edit');
    await type('[aria-label="The page"]', 'Sam walks.');
    await click('Close');
    await wait('version 2');
    await act(async () => late());
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    expect(host.textContent).toContain('version 2');
    expect(host.textContent).toContain('Sam walks.');
  });

  it('closes only the brain switcher on Escape, not the editor under it', async () => {
    await mount('/app/p/3?edit=1');
    await until(() => !!q('[aria-label="The page"]'), 'the editor');
    const switcher = q<HTMLButtonElement>('[aria-label="Switch brain"]');
    const escape = () =>
      act(async () => {
        switcher.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
    await act(async () => switcher.click());
    expect(switcher.getAttribute('aria-expanded')).toBe('true');
    await escape();
    expect(switcher.getAttribute('aria-expanded')).toBe('false');
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    expect(window.location.search).toContain('edit=1');
    await escape();
    await until(() => !window.location.search.includes('edit'), 'the editor closed');
  });

  it('leaves nothing unsaved behind once a page whose save failed is forgotten', async () => {
    hook = (path, method) => (path === PAGE && method === 'PUT' ? json({ detail: 'Down' }, 500) : undefined);
    await mount('/app/p/3?edit=1');
    await until(() => !!q('[aria-label="The page"]'), 'the editor');
    await type('[aria-label="The page"]', 'Sam walks.');
    await click('Close');
    await wait('Down');
    await go('/app/forget/page/3');
    await click('Forget it for good');
    await until(() => calls(`${PAGE}/forget`, 'POST').length === 1, 'forgotten');
    await until(() => window.location.pathname === '/app', 'home');
    expect(await flushDrafts()).toBe(true);
  });

  it('moves a page to the path its edit left by Back saved, unless another one was typed', async () => {
    let land = () => {};
    hook = (path, method, body) =>
      path === PAGE && method === 'PUT' ? new Promise<Response>((r) => (land = () => r(write(page, body)))) : undefined;
    await mount('/app/p/3');
    await wait('version 1');
    await click('Edit');
    await type('[aria-label="Path"]', 'people/sam2');
    await act(async () => window.history.back());
    await wait('Move to brain…');
    await click('Move to brain…');
    await click('Move');
    expect(calls('/api/app/brain/move', 'POST')).toEqual([]);
    await act(async () => land());
    await until(() => calls('/api/app/brain/move', 'POST').length === 1, 'moved');
    expect(sent('/api/app/brain/move', 'POST')[0]).toMatchObject({ expected_version: 2, path: 'people/sam2' });
  });

  it('a Close that lands after a brain switch stays on the new brain', async () => {
    let land = () => {};
    hook = (path, method, body) =>
      path === PAGE && method === 'PUT' ? new Promise<Response>((r) => (land = () => r(write(page, body)))) : undefined;
    await mount('/app/p/3?edit=1');
    await until(() => !!q('[aria-label="The page"]'), 'the editor');
    await type('[aria-label="The page"]', 'Sam walks.');
    await click('Close');
    await act(async () => q<HTMLButtonElement>('[aria-label="Switch brain"]').click());
    await click('Work');
    await until(() => window.location.pathname === '/app', 'the new brain');
    const reads = calls(PAGE, 'GET').length;
    await act(async () => land());
    await act(async () => new Promise((r) => setTimeout(r, 30)));
    expect(page.body).toBe('Sam walks.');
    expect(window.location.pathname).toBe('/app');
    expect(calls(PAGE, 'GET').length).toBe(reads);
  });
});

describe('a memory', () => {
  const open = async (text: string) => {
    await mount('/app');
    await wait(text);
    await click(text);
  };

  it('saves an edit when you go elsewhere', async () => {
    await open('Short answers');
    await type('[aria-label="The memory"]', 'Short answers, please');
    await click('Files');
    await until(() => sent(MEMORY).length === 1, 'the memory saved');
    expect(sent(MEMORY)[0]).toEqual({ text: 'Short answers, please', version: 1 });
  });

  it('locks and archives with the version its save returned, whatever the list says', async () => {
    const listed = structuredClone(overview());
    hook = (path) => (path === '/api/app/brain' ? json(listed) : undefined);
    await open('Short answers');
    await type('[aria-label="The memory"]', 'Short answers, please');
    await click('Close');
    await until(() => memories[0].version === 2, 'the edit saved');
    await act(async () => q<HTMLButtonElement>('[aria-label="Lock: no AI can change it"]').click());
    await until(() => memories[0].locked === true, 'locked');
    expect(sent(MEMORY).at(-1)).toEqual({ locked: true, version: 2 });
    await click('Archive', 'li button');
    await until(() => memories[0].status === 'archived', 'archived');
    expect(sent(MEMORY).at(-1)).toEqual({ status: 'archived', version: 3 });
  });

  it('moves only after the open edit is saved, with the version that save returned', async () => {
    await open('Short answers');
    await type('[aria-label="The memory"]', 'Short answers, please');
    await click('Move to brain…');
    await click('Move');
    await until(() => calls('/api/app/brain/move', 'POST').length === 1, 'moved');
    expect(sent(MEMORY)).toEqual([{ text: 'Short answers, please', version: 1 }]);
    expect(sent('/api/app/brain/move', 'POST')[0]).toMatchObject({ kind: 'memory', id: 1, expected_version: 2 });
  });

  it('keeps a row being edited when a reload leaves it out, and its text when the reload changed it', async () => {
    await open('Short answers');
    await type('[aria-label="The memory"]', 'Short answers, please');
    // An AI archives memory 1; a lock on memory 2 reloads the list.
    Object.assign(memories[0], { status: 'archived', version: 2, text: 'Long answers', updated_by: 'Claude' });
    const reloads = calls('/api/app/brain', 'GET').length;
    await act(async () => q<HTMLButtonElement>('[aria-label="Lock: no AI can change it"]').click());
    await until(() => memories[1].locked === true, 'memory 2 locked');
    await until(() => calls('/api/app/brain', 'GET').length > reloads, 'the list reloaded');
    expect(q<HTMLInputElement>('[aria-label="The memory"]').value).toBe('Short answers, please');
  });

  it('keeps the saved text when the memory is cleared and closed', async () => {
    await open('Short answers');
    await type('[aria-label="The memory"]', '');
    await click('Close');
    await until(() => !q('[aria-label="The memory"]'), 'the editor closed');
    expect(sent(MEMORY)).toEqual([]);
    await wait('Short answers');
    await click('Short answers');
    expect(q<HTMLInputElement>('[aria-label="The memory"]').value).toBe('Short answers');
  });

  it('a memory closed single-spaced by the server still takes in a later copy from the list', async () => {
    await open('Short answers');
    await type('[aria-label="The memory"]', 'More  answers ');
    await click('Close');
    await until(() => memories[0].text === 'More answers', 'saved single-spaced');
    await until(() => !q('[aria-label="The memory"]'), 'the editor closed');
    // An AI rewrites and locks it; a lock on memory 2 reloads the list.
    Object.assign(memories[0], { text: 'Other answers', locked: true, version: 3, updated_by: 'Claude' });
    await act(async () => q<HTMLButtonElement>('li:nth-child(2) [aria-label="Lock: no AI can change it"]').click());
    await wait('Other answers');
    expect(q('[aria-label="Unlock: let AIs change it"]')).toBeTruthy();
  });

  it('leaves nothing unsaved behind once a memory whose save failed is forgotten', async () => {
    await open('Short answers');
    hook = (path, method) => (path === MEMORY && method === 'PUT' ? json({ detail: 'Down' }, 500) : undefined);
    await type('[aria-label="The memory"]', 'Short answers, please');
    await click('Close');
    await wait('Down');
    await click('Forget', 'li button');
    await click('Forget it for good');
    await until(() => calls(`${MEMORY}/forget`, 'POST').length === 1, 'forgotten');
    await until(() => window.location.pathname === '/app', 'home');
    expect(await flushDrafts()).toBe(true);
  });
});

describe("a brain's settings", () => {
  const open = async () => {
    await mount('/app/connect/brains');
    await until(() => !!q('[aria-label="Brain name"]'), 'the form');
  };

  it('sends only what changed, the name on leaving or Enter and not as it is typed', async () => {
    await open();
    await type('[aria-label="Brain name"]', 'Home');
    await type('textarea:not([aria-label])', 'Family things');
    expect(sent(BRAIN)).toEqual([]);
    await key('[aria-label="Brain name"]', 'Enter');
    await until(() => sent(BRAIN).length === 1, 'the name saved');
    expect(sent(BRAIN)[0]).toEqual({ name: 'Home' });
    await leave('textarea:not([aria-label])');
    await until(() => sent(BRAIN).length === 2, 'the description saved');
    expect(sent(BRAIN)[1]).toEqual({ description: 'Family things' });
    expect(host.textContent).not.toContain('Save settings');
  });

  it('never hands a removed rule’s open editor to the next rule', async () => {
    await open();
    await click('Rule A');
    await type('textarea[aria-label="Rule 1"]', 'Rule A, edited');
    await act(async () => q<HTMLButtonElement>('[aria-label="Remove rule 1"]').click());
    await until(() => sent(BRAIN).length >= 1, 'the removal saved');
    await act(async () => new Promise((r) => setTimeout(r, 30)));
    expect(sent(BRAIN).map((b) => b.rules)).toEqual([['Rule B']]);
    expect(brains[0].rules).toEqual(['Rule B']);
    expect(q('textarea[aria-label="Rule 1"]')).toBeNull();
    await wait('Rule B');
  });

  it('saves a rule still open when the page closes', async () => {
    await open();
    await click('Rule A');
    await type('textarea[aria-label="Rule 1"]', 'Rule A, edited');
    await click('Brain');
    await until(() => sent(BRAIN).length === 1, 'the rule saved');
    expect(sent(BRAIN)[0]).toEqual({ rules: ['Rule A, edited', 'Rule B'] });
  });

  it('shows the newest name when the reads after two saves answer out of order', async () => {
    await open();
    let first = () => {};
    let held = false;
    hook = (path, method) => {
      if (path !== '/api/app/brains' || method !== 'GET' || held) return undefined;
      held = true;
      const old = json({
        brains: structuredClone(brains),
        caps: { brains: 10, links: 3, raisable: false },
        link_brains: [11],
      });
      return new Promise<Response>((r) => (first = () => r(old)));
    };
    await type('[aria-label="Brain name"]', 'First');
    await key('[aria-label="Brain name"]', 'Enter');
    await until(() => sent(BRAIN).length === 1, 'the first name saved');
    await type('[aria-label="Brain name"]', 'Second');
    await key('[aria-label="Brain name"]', 'Enter');
    await until(() => sent(BRAIN).length === 2, 'the second name saved');
    await wait('Editing Second');
    await act(async () => first());
    await act(async () => new Promise((r) => setTimeout(r, 30)));
    expect(host.textContent).toContain('Editing Second');
    expect(q('[aria-label="Switch brain"]').textContent).toContain('Second');
  });

  it('keeps saving while the brains list it reloads after a save is slow', async () => {
    await open();
    hook = (path, method) =>
      path === '/api/app/brains' && method === 'GET' ? new Promise<Response>(() => {}) : undefined;
    await click('Work only');
    await until(() => sent(BRAIN).length === 1, 'the rule saved');
    const select = q<HTMLSelectElement>('select');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, 'read');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await until(() => sent(BRAIN).length === 2, 'the access saved');
    expect(sent(BRAIN)[1]).toEqual({ ai_access: 'read' });
  });
});
