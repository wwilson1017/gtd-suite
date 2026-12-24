// @vitest-environment jsdom
//
// The shared draft store: one small form with every kind of key (text, a held status, a
// required title, a new project name, tags, a refusable repeat) against a fake server that
// keeps a version, refuses stale writes with 409 and can be slowed or made to fail.
import { act, StrictMode, useEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../core/api/client';
import { toast } from '../toast/toast';
import { SaveStatus } from './SaveStatus';
import { flushBeforeSignOut, flushDrafts, inTurn, takeDraft, useDraft, type Draft } from './useDraft';

interface Rec {
  id: number;
  version?: number;
  title: string;
  notes: string;
  status: string;
  tags: string[];
  project: string;
  repeat: string;
  updated_at: string;
}
interface Form {
  title: string;
  notes: string;
  status: string;
  tags: string;
  project: string;
  repeat: string;
}

const START: Rec = {
  id: 1,
  version: 1,
  title: 'Trip',
  notes: 'Pack',
  status: 'inbox',
  tags: ['red'],
  project: 'Home',
  repeat: '',
  updated_at: '2026-12-01T00:00:00Z',
};

interface Gate {
  promise: Promise<void>;
  resolve: () => void;
}
function gate(): Gate {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

let server: Rec;
let sent: Record<string, unknown>[];
/** The next write waits for this before it does anything. */
let before: Gate | null;
/** The next write is applied, then waits for this before it answers. */
let hold: Gate | null;
/** The next write fails with this (after `hold`, if set). */
let failNext: unknown;
/** Answer with the record as the write left it, not as the server holds it when answering. */
let asApplied: boolean;
let reloadHold: Gate | null;
/** The test's own handles on the gates above, which a write clears once it takes one. */
let held: Gate;
let waiting: Gate;
let reloading: Gate;
let clock: number;

function someone(patch: Partial<Rec>) {
  server = { ...server, ...patch, version: (server.version ?? 0) + 1, updated_at: `t${++clock}` };
}

const write = vi.fn(async (fields: Record<string, unknown>, latest: Rec): Promise<Rec> => {
  sent.push({ ...fields });
  const first = before;
  before = null;
  if (first) await first.promise;
  const wait = hold;
  hold = null;
  const fail = failNext;
  failNext = null;
  if (fail) {
    if (wait) await wait.promise;
    throw fail;
  }
  if (fields.repeat === 'every:0') throw new ApiError(400, 'Every must be at least 1', 'API error 400');
  if (latest.version !== server.version) throw new ApiError(409, 'changed', 'API error 409: changed');
  const title = typeof fields.title === 'string' ? fields.title.replace(/sk-\w+/, '***') : server.title;
  server = { ...server, ...fields, title, version: (server.version ?? 0) + 1, updated_at: `t${++clock}` } as Rec;
  const applied = { ...server };
  if (wait) await wait.promise;
  return asApplied ? applied : { ...server };
});

const reload = vi.fn(async (): Promise<Rec> => {
  const wait = reloadHold;
  reloadHold = null;
  if (wait) await wait.promise;
  return { ...server };
});

/** An action (`run`): writes `patch` over the version it is given. */
const action = vi.fn(async (latest: Rec, patch: Partial<Rec>): Promise<Rec> => {
  if (latest.version !== server.version) throw new ApiError(409, 'changed', 'API error 409: changed');
  someone(patch);
  return { ...server };
});

const open = (r: Rec): Form => ({
  title: r.title,
  notes: r.notes,
  status: r.status,
  tags: r.tags.join(', '),
  project: r.project,
  repeat: r.repeat,
});
const payload = (f: Form) => ({
  title: f.title.trim() || undefined,
  notes: f.notes,
  status: f.status,
  tags: f.tags
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean),
  project: f.project.trim() || undefined,
  repeat: f.repeat,
});

let h: Draft<Rec, Form>;

function Editor({
  id = 'rec:1',
  record = START,
  versioned = true,
  group,
  onSaved,
}: {
  id?: string | null;
  record?: Rec;
  versioned?: boolean;
  group?: string;
  onSaved?: (r: Rec) => void;
}) {
  const d = useDraft(id, {
    record,
    open,
    payload,
    write: (fields, latest) => write(fields, latest),
    reload: versioned ? () => reload() : undefined,
    text: () => ['title', 'notes'],
    held: ['status'],
    settle: (next, sent) => ('title' in sent && next.title !== sent.title ? ['title'] : []),
    group,
    onSaved,
  });
  useEffect(() => {
    h = d;
  });
  return (
    <>
      <input
        aria-label="title"
        value={d.draft.title}
        onChange={(e) => d.edit({ title: e.target.value })}
        onBlur={(e) => d.leave(e, 'title')}
      />
      <textarea
        aria-label="notes"
        value={d.draft.notes}
        onChange={(e) => d.edit({ notes: e.target.value })}
        onBlur={(e) => d.leave(e, 'notes')}
      />
    </>
  );
}

let roots: Root[] = [];

async function mount(el: ReactNode) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(el));
  return {
    host,
    unmount: async () => {
      roots = roots.filter((r) => r !== root);
      await act(async () => root.unmount());
      await tick();
    },
  };
}

/** Let every queued promise run. */
const tick = () =>
  act(async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  });

async function step(fn: () => unknown) {
  await act(async () => {
    fn();
  });
  await tick();
}

async function typeIn(el: HTMLInputElement | HTMLTextAreaElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  server = { ...START };
  sent = [];
  before = hold = reloadHold = null;
  failNext = null;
  asApplied = false;
  clock = 0;
  write.mockClear();
  reload.mockClear();
  action.mockClear();
});

afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots = [];
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, 'hidden');
});

describe('opening (rule 1)', () => {
  it('reopening from an old list row while the first write takes 10 seconds shows what was typed, then what was saved', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    held = hold = gate();
    const first = await mount(<Editor />);
    await step(() => h.edit({ notes: 'Pack light' }));
    await first.unmount();
    expect(sent).toEqual([{ notes: 'Pack light' }]);

    // The list still holds the row from before the save.
    await vi.advanceTimersByTimeAsync(5000);
    const second = await mount(<Editor record={START} />);
    expect(h.draft.notes).toBe('Pack light');
    expect(h.status).toBe('saving');

    await vi.advanceTimersByTimeAsync(5000);
    await step(() => held.resolve());
    expect(h.status).toBe('saved');
    await second.unmount();

    // Within 30 seconds of the save, an old row does not bring old text back.
    await mount(<Editor record={START} />);
    expect(h.draft.notes).toBe('Pack light');
    expect(h.latest.version).toBe(2);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('a fresh read with an unchanged timestamp is trusted again after 30 seconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    // A record without a version whose saves leave updated_at alone (a site's note).
    const row: Rec = { ...START, version: undefined };
    write.mockImplementationOnce(async (fields) => ({ ...row, ...fields }) as Rec);
    const first = await mount(<Editor record={row} versioned={false} />);
    await step(() => h.edit({ notes: 'Mine' }));
    await first.unmount();
    expect(sent).toEqual([]); // the mock above does not record
    expect(write).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_000);
    const second = await mount(<Editor record={row} versioned={false} />);
    expect(h.draft.notes).toBe('Mine');
    await second.unmount();

    await vi.advanceTimersByTimeAsync(21_000);
    await mount(<Editor record={{ ...row, notes: 'Changed by an AI' }} versioned={false} />);
    expect(h.draft.notes).toBe('Changed by an AI');
  });
});

describe('leaving the screen (rule 2)', () => {
  it('unmounting saves at once, and StrictMode double mounting sends nothing extra', async () => {
    const editor = await mount(
      <StrictMode>
        <Editor />
      </StrictMode>,
    );
    expect(write).not.toHaveBeenCalled();
    await step(() => h.edit({ notes: 'Pack light' }));
    await editor.unmount();
    expect(sent).toEqual([{ notes: 'Pack light' }]);
  });

  it('Back during a failed save keeps the draft and says so; reopening shows it with its error', async () => {
    const said = vi.spyOn(toast, 'error');
    failNext = new ApiError(500, 'boom', 'API error 500: boom');
    const first = await mount(<Editor />);
    await step(() => h.edit({ notes: 'Pack light' }));
    await first.unmount();
    expect(said).toHaveBeenCalledWith('“Trip” wasn’t saved. Open it again to finish.');

    await mount(<Editor />);
    expect(h.draft.notes).toBe('Pack light');
    expect(h.status).toBe('error');
    expect(h.error).toBe('boom');
  });

  it('Back during a failed save of a draft without a key drops it and says so; sign-out is not held up', async () => {
    const said = vi.spyOn(toast, 'error');
    failNext = new ApiError(500, 'boom', 'API error 500: boom');
    const first = await mount(<Editor id={null} />);
    await step(() => h.edit({ notes: 'Pack light' }));
    await first.unmount();
    expect(said).toHaveBeenCalledWith('“Trip” wasn’t saved.');
    expect(await flushDrafts()).toBe(true);
  });

  it('Back during an open conflict, then reopen, shows the conflict', async () => {
    someone({ notes: 'Theirs' });
    const first = await mount(<Editor />);
    await step(() => h.edit({ notes: 'Mine' }));
    await first.unmount();
    expect(reload).toHaveBeenCalledTimes(1);

    await mount(<Editor />);
    expect(h.status).toBe('conflict');
    expect(h.draft.notes).toBe('Mine');
    expect(h.conflict?.notes).toBe('Theirs');
  });

  it('a failed draft left behind is never sent by sign-out, pagehide or a hidden tab', async () => {
    failNext = new ApiError(500, 'boom', 'API error 500: boom');
    const first = await mount(<Editor />);
    await step(() => h.edit({ notes: 'Pack light' }));
    await first.unmount();
    someone({ notes: 'Newer, elsewhere' });

    expect(await flushDrafts()).toBe(false);
    await step(() => window.dispatchEvent(new Event('pagehide')));
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    await step(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(write).toHaveBeenCalledTimes(1);
    expect(server.notes).toBe('Newer, elsewhere');
  });

  it('two editors on one key share the draft and save once the last one closes, in either order', async () => {
    for (const order of [
      [0, 1],
      [1, 0],
    ]) {
      write.mockClear();
      sent = [];
      server = { ...START };
      const id = `rec:${order.join('')}`;
      const editors = [await mount(<Editor id={id} />), await mount(<Editor id={id} />)];
      await typeIn(editors[0].host.querySelector('textarea')!, `Pack ${order}`);
      expect(editors[1].host.querySelector('textarea')!.value).toBe(`Pack ${order}`);
      await editors[order[0]].unmount();
      expect(write).not.toHaveBeenCalled();
      await editors[order[1]].unmount();
      expect(sent).toEqual([{ notes: `Pack ${order}` }]);
    }
  });

  it('two editors on one key: a save that lands after the newer one closed refreshes the one still open', async () => {
    const first = vi.fn();
    const second = vi.fn();
    await mount(<Editor onSaved={first} />);
    const newer = await mount(<Editor onSaved={second} />);
    held = hold = gate();
    await step(() => {
      h.edit({ notes: 'N' });
      void h.save('notes');
    });
    await newer.unmount();
    await step(() => held.resolve());
    expect(first).toHaveBeenCalledWith(expect.objectContaining({ notes: 'N' }));
    expect(second).not.toHaveBeenCalled();
  });

  it('typing while Close waits, then leaving: a failed close leaves it, and no timer sends it later', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    held = hold = gate();
    failNext = new ApiError(500, 'boom', 'API error 500: boom');
    const editor = await mount(<Editor />);
    await step(() => h.edit({ notes: 'B' }));
    await step(() => void h.close());
    await step(() => h.edit({ notes: 'C' }));
    await editor.unmount();
    await step(() => held.resolve());
    await act(() => vi.advanceTimersByTimeAsync(5000));
    await tick();
    expect(sent).toEqual([{ notes: 'B' }]);
  });
});

describe('what is sent (rules 3 to 6)', () => {
  it('a blank title is neither sent nor waited for, and on close the saved one stays', async () => {
    const first = await mount(<Editor />);
    await step(() => h.edit({ title: '   ' }));
    expect(h.status).toBe('saved');
    let closed: Rec | null = null;
    await step(async () => {
      closed = await h.close();
    });
    expect(closed).toMatchObject({ title: 'Trip' });
    expect(write).not.toHaveBeenCalled();
    await first.unmount();
    await mount(<Editor />);
    expect(h.draft.title).toBe('Trip');
  });

  it('the pause sends only the text keys, and a hidden tab sends them at once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await mount(<Editor />);
    await step(() => h.edit({ notes: 'Pack light', status: 'done', tags: 'red, blue' }));
    await act(() => vi.advanceTimersByTimeAsync(1499));
    expect(write).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    await tick();
    expect(sent).toEqual([{ notes: 'Pack light' }]);

    await step(() => h.edit({ title: 'Trip!' }));
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    await step(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(sent).toEqual([{ notes: 'Pack light' }, { title: 'Trip!' }]);
    expect(h.status).toBe('dirty');
  });

  it('leaving a field sends that field only, and switching windows is not leaving', async () => {
    const { host } = await mount(<Editor />);
    const title = host.querySelector('input')!;
    await act(async () => title.focus());
    await typeIn(title, 'Trip to Rome');
    await step(() => h.edit({ notes: 'Pack light' }));
    // The window loses focus: the field is still the active element.
    await step(() => title.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(write).not.toHaveBeenCalled();
    await step(() => title.blur());
    expect(sent).toEqual([{ title: 'Trip to Rome' }]);
  });

  it('pagehide does what close does, held keys included', async () => {
    await mount(<Editor />);
    await step(() => h.edit({ status: 'done', notes: 'Pack light' }));
    expect(h.status).toBe('dirty');
    await step(() => window.dispatchEvent(new Event('pagehide')));
    expect(sent).toEqual([{ status: 'done', notes: 'Pack light' }]);
  });

  it('says a held status changes on close', async () => {
    await mount(<Editor />);
    await step(() => h.edit({ status: 'done' }));
    expect(h.status).toBe('held');
    await step(() => void h.save());
    expect(write).not.toHaveBeenCalled();
  });

  it('a queued blur, then typing in a second field: each request holds what it was made with', async () => {
    held = hold = gate();
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'N1' });
      void h.save('notes');
    });
    await step(() => {
      h.edit({ title: 'T1' });
      void h.save('title');
    });
    await step(() => h.edit({ notes: 'N2' }));
    await step(() => held.resolve());
    expect(sent).toEqual([{ notes: 'N1' }, { title: 'T1' }]);
    expect(write.mock.calls[1][1].version).toBe(2);
    expect(h.status).toBe('dirty');
  });

  it('Close sends what was typed while it waits, and pressing twice is one promise', async () => {
    held = hold = gate();
    await mount(<Editor />);
    await step(() => h.edit({ notes: 'A' }));
    let closed!: Promise<Rec | null>;
    await step(() => {
      closed = h.close();
      expect(h.close()).toBe(closed);
    });
    await step(() => h.edit({ notes: 'AB' }));
    await step(() => held.resolve());
    expect(await closed).toMatchObject({ notes: 'AB', version: 3 });
    expect(sent).toEqual([{ notes: 'A' }, { notes: 'AB' }]);
  });

  it('Close fails with a write that was out and failed, without sending it again', async () => {
    held = hold = gate();
    failNext = new ApiError(500, 'boom', 'API error 500: boom');
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'B' });
      void h.save('notes');
    });
    let closed!: Promise<Rec | null>;
    await step(() => {
      closed = h.close();
    });
    await step(() => held.resolve());
    expect(await closed).toBeNull();
    expect(write).toHaveBeenCalledTimes(1);
    expect(h.status).toBe('error');
  });
});

describe('actions (rule 7)', () => {
  it('run takes its turn with the latest version and is sent once', async () => {
    held = hold = gate();
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'N' });
      void h.save('notes');
    });
    let pinned!: Promise<boolean>;
    await step(() => {
      pinned = h.run((latest) => action(latest, { status: 'next' }));
    });
    expect(action).not.toHaveBeenCalled();
    await step(() => held.resolve());
    expect(await pinned).toBe(true);
    expect(action).toHaveBeenCalledTimes(1);
    expect(action.mock.calls[0][0].version).toBe(2);
    expect(h.draft.status).toBe('next');
  });

  it('run is dropped when a write ahead of it fails', async () => {
    held = hold = gate();
    failNext = new ApiError(500, 'boom', 'API error 500: boom');
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'N' });
      void h.save('notes');
    });
    let pinned!: Promise<boolean>;
    await step(() => {
      pinned = h.run((latest) => action(latest, { status: 'next' }));
    });
    await step(() => held.resolve());
    expect(await pinned).toBe(false);
    expect(action).not.toHaveBeenCalled();
  });

  it('run on a 409 reloads the record and says it changed', async () => {
    await mount(<Editor />);
    someone({ title: 'Their trip' });
    let pinned!: Promise<boolean>;
    await step(() => {
      pinned = h.run((latest) => action(latest, { status: 'next' }));
    });
    expect(await pinned).toBe(false);
    expect(action).toHaveBeenCalledTimes(1);
    expect(h.draft.title).toBe('Their trip');
    expect(h.error).toMatch(/changed/);
  });
});

describe("taking in the server's copy (rules 8 to 10)", () => {
  it('A, B, back to A during the save, then Close: A is sent', async () => {
    held = hold = gate();
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'B' });
      void h.save('notes');
    });
    await step(() => h.edit({ notes: 'Pack' }));
    let closed!: Promise<Rec | null>;
    await step(() => {
      closed = h.close();
    });
    await step(() => held.resolve());
    expect(await closed).toMatchObject({ notes: 'Pack', version: 3 });
    expect(sent).toEqual([{ notes: 'B' }, { notes: 'Pack' }]);
  });

  it('A, B, back to A during the save, without Close: A is sent', async () => {
    held = hold = gate();
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'B' });
      void h.save('notes');
    });
    await step(() => {
      h.edit({ notes: 'Pack' });
      void h.save('notes');
    });
    await step(() => held.resolve());
    expect(sent).toEqual([{ notes: 'B' }, { notes: 'Pack' }]);
    expect(server.notes).toBe('Pack');
    expect(h.status).toBe('saved');
  });

  it('after a pause save, a newer copy from elsewhere is taken in, not a conflict', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await mount(<Editor />);
    await step(() => h.edit({ notes: 'B' }));
    await act(() => vi.advanceTimersByTimeAsync(1500));
    await tick();
    expect(sent).toEqual([{ notes: 'B' }]);
    someone({ notes: 'C' });
    await step(() => takeDraft('rec:1', { ...server }));
    expect(h.status).toBe('saved');
    expect(h.draft.notes).toBe('C');
  });

  it('a newer copy during a conflict is ignored: the person picks, and Use theirs takes the conflict whole', async () => {
    await mount(<Editor />);
    someone({ notes: 'C' });
    await step(() => {
      h.edit({ notes: 'B' });
      void h.save('notes');
    });
    expect(h.conflict?.version).toBe(2);
    someone({ notes: 'B' });
    await step(() => takeDraft('rec:1', { ...server }));
    expect(h.conflict?.version).toBe(2);
    await step(() => h.useTheirs());
    expect(h.latest.version).toBe(2);
    expect(h.draft.notes).toBe('C');
    await step(() => takeDraft('rec:1', { ...server }));
    expect(h.latest.version).toBe(3);
    expect(h.draft.notes).toBe('B');
  });

  it('a space just typed at the end of the title keeps a newer copy out', async () => {
    await mount(<Editor />);
    await step(() => h.edit({ title: 'Trip ' }));
    someone({ notes: 'Theirs' });
    await step(() => takeDraft('rec:1', { ...server }));
    expect(h.draft.title).toBe('Trip ');
  });

  it('typed away and back before the pause: a newer copy from elsewhere is taken in, not a conflict', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await mount(<Editor />);
    await step(() => h.edit({ notes: 'B' }));
    await step(() => h.edit({ notes: 'Pack' }));
    await act(() => vi.advanceTimersByTimeAsync(1500));
    await tick();
    someone({ notes: 'C' });
    await step(() => takeDraft('rec:1', { ...server }));
    expect(h.status).toBe('saved');
    expect(h.draft.notes).toBe('C');
  });

  it('a copy that waited for a write is not taken over a newer conflict', async () => {
    await mount(<Editor />);
    someone({ notes: 'C' });
    const v2 = { ...server };
    waiting = before = gate();
    await step(() => {
      h.edit({ notes: 'B' });
      void h.save('notes');
    });
    await step(() => takeDraft('rec:1', v2));
    someone({ notes: 'D' });
    await step(() => waiting.resolve());
    expect(h.conflict?.version).toBe(3);
    await step(() => h.useTheirs());
    expect(h.draft.notes).toBe('D');
  });

  it("a good answer that carries someone's later edit shows it", async () => {
    held = hold = gate();
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'N' });
      void h.save('notes');
    });
    someone({ title: 'Their trip' });
    await step(() => held.resolve());
    expect(h.draft).toMatchObject({ title: 'Their trip', notes: 'N' });
    expect(h.latest.version).toBe(3);
    expect(h.conflict).toBeNull();
  });

  it('a later edit of the sent field shows theirs, unless typed in since', async () => {
    held = hold = gate();
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'N' });
      void h.save('notes');
    });
    someone({ notes: 'Theirs' });
    await step(() => held.resolve());
    expect(h.draft.notes).toBe('Theirs');
    expect(h.status).toBe('saved');

    held = hold = gate();
    await step(() => {
      h.edit({ notes: 'Mine' });
      void h.save('notes');
    });
    someone({ notes: 'Theirs again' });
    await step(() => h.edit({ notes: 'Mine!' }));
    await step(() => held.resolve());
    expect(h.status).toBe('conflict');
    expect(h.draft.notes).toBe('Mine!');
  });

  it('an answer named by settle replaces what was sent, and is not sent again', async () => {
    await mount(<Editor />);
    await step(() => {
      h.edit({ title: 'Key sk-abc123' });
      void h.save('title');
    });
    expect(h.draft.title).toBe('Key ***');
    expect(h.status).toBe('saved');
    await step(() => void h.close());
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('an unsaved field outside the current write, changed by someone else, is a conflict', async () => {
    await mount(<Editor />);
    await step(() => h.edit({ title: 'Mine' }));
    someone({ title: 'Theirs' });
    await step(() => {
      h.edit({ notes: 'N' });
      void h.save('notes');
    });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(h.status).toBe('conflict');
    expect(h.conflict?.title).toBe('Theirs');
    expect(sent).toEqual([{ notes: 'N' }]);

    await step(() => h.keepMine());
    expect(sent[1]).toEqual({ title: 'Mine', notes: 'N' });
    expect(write.mock.calls[1][1].version).toBe(2);
    expect(server).toMatchObject({ title: 'Mine', notes: 'N' });
  });

  it('clearing the title, starting a new project name and "red, " in the tags survive a notes save', async () => {
    held = hold = gate();
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'N' });
      void h.save('notes');
    });
    await step(() => h.edit({ title: '', project: '', tags: 'red, ' }));
    someone({ repeat: 'daily' });
    await step(() => held.resolve());
    expect(h.draft).toMatchObject({ title: '', project: '', tags: 'red, ', repeat: 'daily', notes: 'N' });
    expect(h.status).toBe('saved');
    expect(sent).toEqual([{ notes: 'N' }]);
  });

  it('without a version the draft wins', async () => {
    await mount(<Editor record={{ ...START, version: undefined }} versioned={false} />);
    await step(() => h.edit({ title: 'Mine' }));
    await step(() => takeDraft('rec:1', { ...START, version: undefined, title: 'Theirs', updated_at: 't9' }));
    expect(h.status).toBe('dirty');
    expect(h.draft.title).toBe('Mine');
    await step(() => void h.save('title'));
    expect(sent).toEqual([{ title: 'Mine' }]);
  });

  it('a poll answer during a save is ignored; once saved, a newer one is taken and an older one is not', async () => {
    asApplied = true;
    held = hold = gate();
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'N' });
      void h.save('notes');
    });
    someone({ title: 'Polled' });
    takeDraft('rec:1', { ...server });
    await tick();
    expect(h.draft.title).toBe('Trip');
    await step(() => held.resolve());
    expect(h.draft).toMatchObject({ title: 'Trip', notes: 'N' });
    takeDraft('rec:1', { ...server });
    await tick();
    expect(h.draft).toMatchObject({ title: 'Polled', notes: 'N' });
    expect(h.latest.version).toBe(3);
    takeDraft('rec:1', { ...START });
    await tick();
    expect(h.draft.title).toBe('Polled');
  });

  it('inTurn: an outside write during a slow save waits its turn and is taken in', async () => {
    held = hold = gate();
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'N' });
      void h.save('notes');
    });
    const order: string[] = [];
    let undone!: Promise<Rec>;
    await step(() => {
      undone = inTurn('rec:1', async () => {
        order.push(`undo over v${server.version}`);
        someone({ status: 'next' });
        return { ...server };
      });
    });
    expect(order).toEqual([]);
    await step(() => held.resolve());
    expect(await undone).toMatchObject({ status: 'next', version: 3 });
    expect(order).toEqual(['undo over v2']);
    expect(h.draft.status).toBe('next');
    expect(h.status).toBe('saved');
    expect(await inTurn('rec:none', async () => 7)).toBe(7);
  });
});

describe('when it goes wrong (rules 11 to 13)', () => {
  it('a refused repeat: any edit ends the refusal, and Close sends the repeat again with the rest', async () => {
    await mount(<Editor />);
    await step(() => {
      h.edit({ repeat: 'every:0' });
      void h.save('repeat');
    });
    expect(h.status).toBe('error');
    expect(h.error).toBe('Every must be at least 1');
    await step(() => h.edit({ notes: 'N' }));
    expect(h.error).toBeNull();
    expect(h.status).toBe('dirty');
    let closed: Rec | null = START;
    await step(async () => {
      closed = await h.close();
    });
    expect(closed).toBeNull();
    expect(sent.at(-1)).toMatchObject({ notes: 'N', repeat: 'every:0' });
    expect(h.error).toBe('Every must be at least 1');
    expect(h.draft.repeat).toBe('every:0');
  });

  it('a refusal that arrives after the value was changed back leaves no error', async () => {
    waiting = before = gate();
    await mount(<Editor />);
    await step(() => {
      h.edit({ repeat: 'every:0' });
      void h.save('repeat');
    });
    await step(() => h.edit({ repeat: '' }));
    await step(() => waiting.resolve());
    expect(h.error).toBeNull();
    expect(h.status).toBe('saved');
    let closed: Rec | null = null;
    await step(async () => {
      closed = await h.close();
    });
    expect(closed).not.toBeNull();
  });

  it('a refusal that arrives after a newer value was typed holds only the refused one: Close sends the newer', async () => {
    waiting = before = gate();
    await mount(<Editor />);
    await step(() => {
      h.edit({ repeat: 'every:0' });
      void h.save('repeat');
    });
    await step(() => h.edit({ repeat: 'every:2' }));
    await step(() => waiting.resolve());
    expect(h.error).toBeNull();
    let closed: Rec | null = null;
    await step(async () => {
      closed = await h.close();
    });
    expect(closed).not.toBeNull();
    expect(server.repeat).toBe('every:2');
  });

  it('a refused value the server comes to hold: Try again finds it saved and the error ends', async () => {
    write.mockImplementationOnce(async (fields: Record<string, unknown>) => {
      sent.push({ ...fields });
      throw new ApiError(400, 'A note needs a title or a body', 'API error 400');
    });
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: '' });
      void h.save('notes');
    });
    expect(h.retry).toBe(true);
    someone({ notes: '' });
    await step(() => takeDraft('rec:1', { ...server }));
    await step(() => void h.save());
    expect(h.error).toBeNull();
    expect(h.status).toBe('saved');
    let closed: Rec | null = null;
    await step(async () => {
      closed = await h.close();
    });
    expect(closed).not.toBeNull();
  });

  /** The next write waits for `waiting`, then is refused as a note with neither title nor body. */
  function refusedLater() {
    waiting = gate();
    write.mockImplementationOnce(async (fields: Record<string, unknown>) => {
      sent.push({ ...fields });
      await waiting.promise;
      throw new ApiError(400, 'A note needs a title or a body', 'API error 400');
    });
  }

  it('a refusal of fields together ends when another field is typed before it arrives', async () => {
    refusedLater();
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: '' });
      void h.save('notes');
    });
    await step(() => h.edit({ title: 'Named' }));
    await step(() => waiting.resolve());
    expect(h.error).toBeNull();
    let closed: Rec | null = null;
    await step(async () => {
      closed = await h.close();
    });
    expect(closed).not.toBeNull();
    expect(server).toMatchObject({ title: 'Named', notes: '' });
  });

  it('Close whose own send is refused after the value changed goes round again and sends the new value', async () => {
    refusedLater();
    await mount(<Editor />);
    await step(() => h.edit({ notes: '' }));
    let closed: Promise<Rec | null> = Promise.resolve(null);
    await step(() => {
      closed = h.close();
    });
    await step(() => h.edit({ notes: 'fixed' }));
    await step(() => waiting.resolve());
    let done: Rec | null = null;
    await step(async () => {
      done = await closed;
    });
    expect(done).not.toBeNull();
    expect(server.notes).toBe('fixed');
  });

  it('offline: the values stay unsaved and trying again sends them', async () => {
    failNext = new TypeError('Failed to fetch');
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'N' });
      void h.save('notes');
    });
    expect(h.status).toBe('error');
    expect(h.error).toBe('Could not reach the server.');
    await step(() => void h.save());
    expect(h.status).toBe('saved');
    expect(server.notes).toBe('N');
  });

  it("A, B, back to A during the save, with someone's C and a 409: theirs stays", async () => {
    someone({ notes: 'C' });
    waiting = before = gate();
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'B' });
      void h.save('notes');
    });
    await step(() => h.edit({ notes: 'Pack' }));
    let closed!: Promise<Rec | null>;
    await step(() => {
      closed = h.close();
    });
    await step(() => waiting.resolve());
    expect(await closed).toMatchObject({ notes: 'C' });
    expect(sent).toEqual([{ notes: 'B' }]);
    expect(h.draft.notes).toBe('C');
  });

  it('the same, with the change back made during the reload', async () => {
    someone({ notes: 'C' });
    reloading = reloadHold = gate();
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'B' });
      void h.save('notes');
    });
    expect(reload).toHaveBeenCalledTimes(1);
    await step(() => h.edit({ notes: 'Pack' }));
    let closed!: Promise<Rec | null>;
    await step(() => {
      closed = h.close();
    });
    await step(() => reloading.resolve());
    expect(await closed).toMatchObject({ notes: 'C' });
    expect(sent).toEqual([{ notes: 'B' }]);
  });

  it('a 409 with no conflict is sent once more; a second 409 in a row is a plain failure', async () => {
    await mount(<Editor />);
    someone({ title: 'Their trip' });
    await step(() => {
      h.edit({ notes: 'N' });
      void h.save('notes');
    });
    expect(sent).toEqual([{ notes: 'N' }, { notes: 'N' }]);
    expect(write.mock.calls[1][1].version).toBe(2);
    expect(h.draft).toMatchObject({ title: 'Their trip', notes: 'N' });
    expect(h.status).toBe('saved');

    reload.mockImplementationOnce(async () => {
      const copy = { ...server };
      someone({ repeat: 'daily' });
      return copy;
    });
    someone({ title: 'Again' });
    await step(() => {
      h.edit({ notes: 'N2' });
      void h.save('notes');
    });
    expect(write).toHaveBeenCalledTimes(4);
    expect(h.status).toBe('error');
    expect(server.notes).toBe('N');
  });

  it('a conflict halts the queue; Use theirs takes theirs, Keep mine sends only what was changed', async () => {
    await mount(<Editor />);
    someone({ notes: 'C' });
    await step(() => {
      h.edit({ notes: 'B' });
      void h.save('notes');
    });
    expect(h.status).toBe('conflict');
    await step(() => void h.save('notes'));
    let pinned!: Promise<boolean>;
    await step(() => {
      pinned = h.run((latest) => action(latest, { status: 'next' }));
    });
    expect(await pinned).toBe(false);
    expect(write).toHaveBeenCalledTimes(1);

    await step(() => h.keepMine());
    expect(sent[1]).toEqual({ notes: 'B' });
    expect(write.mock.calls[1][1].version).toBe(2);
    expect(h.status).toBe('saved');

    someone({ notes: 'D' });
    await step(() => {
      h.edit({ notes: 'E' });
      void h.save('notes');
    });
    expect(h.status).toBe('conflict');
    await step(() => h.useTheirs());
    expect(h.draft.notes).toBe('D');
    expect(h.status).toBe('saved');
    await step(() => void h.close());
    expect(write).toHaveBeenCalledTimes(3);
  });

  it('Keep mine sends what is on screen, also a value changed back to the original', async () => {
    await mount(<Editor />);
    someone({ notes: 'C' });
    await step(() => {
      h.edit({ notes: 'B' });
      void h.save('notes');
    });
    expect(h.status).toBe('conflict');
    await step(() => {
      h.edit({ notes: 'Pack' });
      h.leave({ currentTarget: null }, 'notes');
    });
    await step(() => h.keepMine());
    expect(server.notes).toBe('Pack');
    expect(h.draft.notes).toBe('Pack');
    expect(h.status).toBe('saved');
  });

  it('typing while a reload is out is kept and sent by its own save', async () => {
    await mount(<Editor />);
    someone({ title: 'X' });
    reloading = reloadHold = gate();
    await step(() => {
      h.edit({ notes: 'N' });
      void h.save('notes');
    });
    await step(() => h.edit({ notes: 'NO' }));
    await step(() => reloading.resolve());
    expect(sent).toEqual([{ notes: 'N' }]);
    expect(h.draft).toMatchObject({ title: 'X', notes: 'NO' });
    expect(h.status).toBe('dirty');
    await step(() => void h.close());
    expect(sent).toEqual([{ notes: 'N' }, { notes: 'NO' }]);
    expect(server.notes).toBe('NO');
  });

  it('discard with one write out and one queued: the queued one is dropped, the sent one is the saved record', async () => {
    held = hold = gate();
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'N' });
      void h.save('notes');
    });
    await step(() => {
      h.edit({ title: 'T' });
      void h.save('title');
    });
    await step(() => h.discard());
    expect(h.draft).toMatchObject({ title: 'Trip', notes: 'Pack' });
    await step(() => held.resolve());
    expect(write).toHaveBeenCalledTimes(1);
    expect(h.draft).toMatchObject({ title: 'Trip', notes: 'N' });
    expect(h.status).toBe('saved');
    expect(server.title).toBe('Trip');
  });

  it('discard with a write out that then fails: nothing is kept, no error shows and nothing is left behind', async () => {
    held = hold = gate();
    failNext = new ApiError(500, 'boom', 'API error 500: boom');
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'N' });
      void h.save('notes');
    });
    await step(() => h.discard());
    await step(() => held.resolve());
    expect(h.status).toBe('saved');
    expect(h.error).toBeFalsy();
    expect(h.draft).toMatchObject({ notes: 'Pack' });
    expect(await flushDrafts()).toBe(true);
  });
});

describe('a write that failed with no answer (uncertain)', () => {
  /** The next write lands on the server, then its answer is lost. */
  function landsThenFails() {
    write.mockImplementationOnce(async (fields: Record<string, unknown>) => {
      sent.push({ ...fields });
      someone(fields as Partial<Rec>);
      throw new TypeError('Failed to fetch');
    });
  }

  it('changed back to the old text after a lost answer: Close does not call it saved; Try again sends it', async () => {
    landsThenFails();
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'B' });
      void h.save('notes');
    });
    await step(() => h.edit({ notes: 'Pack' }));
    let closed: Rec | null = START;
    await step(async () => {
      closed = await h.close();
    });
    expect(closed).toBeNull();
    let flushed = true;
    await act(async () => {
      flushed = await flushDrafts();
    });
    expect(flushed).toBe(false);
    await step(() => void h.save());
    expect(server.notes).toBe('Pack');
    expect(h.status).toBe('saved');
  });

  it('Try again after a lost answer reads the record back and is saved without sending again', async () => {
    landsThenFails();
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'B' });
      void h.save('notes');
    });
    expect(h.status).toBe('error');
    await step(() => void h.save());
    expect(h.status).toBe('saved');
    expect(h.error).toBeNull();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('Try again after a lost answer finds someone else changed it: a conflict, nothing sent over theirs', async () => {
    failNext = new TypeError('Failed to fetch');
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'B' });
      void h.save('notes');
    });
    someone({ notes: 'C' });
    await step(() => void h.save());
    expect(h.status).toBe('conflict');
    expect(server.notes).toBe('C');
    expect(sent).toEqual([{ notes: 'B' }]);
  });

  it('a failed action after it keeps Try again, and Close and flush keep refusing', async () => {
    failNext = new TypeError('Failed to fetch');
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'B' });
      void h.save('notes');
    });
    await step(() => void h.run(() => Promise.reject(new ApiError(500, 'boom', 'API error 500: boom'))));
    expect(h.retry).toBe(true);
    let closed: Rec | null = START;
    await step(async () => {
      closed = await h.close();
    });
    expect(closed).toBeNull();
    let flushed = true;
    await act(async () => {
      flushed = await flushDrafts();
    });
    expect(flushed).toBe(false);
    await step(() => void h.save());
    expect(server.notes).toBe('B');
    expect(h.status).toBe('saved');
  });

  it('a refresh while it is uncertain is ignored, so a change back survives and Try again sends it', async () => {
    landsThenFails();
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'B' });
      void h.save('notes');
    });
    await step(() => {
      h.edit({ notes: 'Pack' });
      h.leave({ currentTarget: null }, 'notes');
    });
    await step(() => takeDraft('rec:1', { ...server }));
    expect(h.draft.notes).toBe('Pack');
    await step(() => void h.save());
    expect(server.notes).toBe('Pack');
    expect(h.status).toBe('saved');
  });

  it('an action while it is uncertain is refused at once, so its reload cannot replace a change back', async () => {
    landsThenFails();
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'B' });
      void h.save('notes');
    });
    await step(() => h.edit({ notes: 'Pack' }));
    let pinned = true;
    await step(async () => {
      pinned = await h.run((latest) => action(latest, { status: 'next' }));
    });
    expect(pinned).toBe(false);
    expect(action).not.toHaveBeenCalled();
    expect(h.draft.notes).toBe('Pack');
    await step(() => void h.save());
    expect(server.notes).toBe('Pack');
  });

  it('changed back after a lost answer, and someone else changed it since: Try again is a conflict', async () => {
    landsThenFails();
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'B' });
      void h.save('notes');
    });
    await step(() => h.edit({ notes: 'Pack' }));
    someone({ notes: 'C' });
    await step(() => void h.save());
    expect(h.status).toBe('conflict');
    expect(h.draft.notes).toBe('Pack');
    expect(server.notes).toBe('C');
    expect(sent).toEqual([{ notes: 'B' }]);
  });

  it('nothing queued behind it is sent: not a second save of the field, not typing while Close waited', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    held = hold = gate();
    failNext = new ApiError(500, 'boom', 'API error 500: boom');
    const editor = await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'B' });
      void h.save('notes');
      void h.save('notes');
    });
    await step(() => void h.close());
    await step(() => h.edit({ notes: 'C' }));
    await act(() => vi.advanceTimersByTimeAsync(1500));
    await editor.unmount();
    await step(() => held.resolve());
    await act(() => vi.advanceTimersByTimeAsync(5000));
    await tick();
    expect(sent).toEqual([{ notes: 'B' }]);
  });
});

describe('carried over from the old blur-save hook', () => {
  it('Close with nothing changed sends nothing and gives back the record', async () => {
    await mount(<Editor />);
    let closed: Rec | null = null;
    await step(async () => {
      closed = await h.close();
    });
    expect(write).not.toHaveBeenCalled();
    expect(closed).toEqual(START);
  });

  it('never announces a validation error as raw JSON', async () => {
    const detail = [{ type: 'greater_than_equal', loc: ['body', 'notes'] }];
    failNext = new ApiError(422, detail, `API error 422: ${JSON.stringify(detail)}`);
    await mount(<Editor />);
    await step(() => h.edit({ notes: 'Pack light' }));
    await step(() => void h.save('notes'));
    expect(h.status).toBe('error');
    expect(h.error).toBe('the server rejected those values.');
  });

  it('saves asked for during a write go out as ONE trailing write', async () => {
    held = hold = gate();
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'N' });
      void h.save('notes');
    });
    expect(h.status).toBe('saving');
    await step(() => {
      h.edit({ notes: 'N2' });
      void h.save('notes');
      void h.save('notes');
      void h.save('notes');
    });
    expect(write).toHaveBeenCalledTimes(1);
    await step(() => held.resolve());
    expect(sent).toEqual([{ notes: 'N' }, { notes: 'N2' }]);
    expect(h.status).toBe('saved');
  });

  it('sends no trailing write when the write out already carried the value', async () => {
    held = hold = gate();
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'N' });
      void h.save('notes');
      void h.save('notes');
    });
    await step(() => held.resolve());
    expect(write).toHaveBeenCalledTimes(1);
    expect(h.status).toBe('saved');
  });

  it('flushDrafts joined mid-write waits for the trailing write, not the one out', async () => {
    held = hold = gate();
    await mount(<Editor />);
    await step(() => {
      h.edit({ notes: 'A' });
      void h.save('notes');
    });
    const second = (hold = gate());
    await step(() => h.edit({ notes: 'AB' }));
    let settled: boolean | null = null;
    await step(() => void flushDrafts().then((ok) => (settled = ok)));
    await step(() => held.resolve());
    expect(write).toHaveBeenCalledTimes(2);
    expect(settled).toBeNull();
    await step(() => second.resolve());
    expect(settled).toBe(true);
    expect(server.notes).toBe('AB');
  });

  it('the status follows the draft without writing: dirty after an edit, saved when changed back', async () => {
    await mount(<Editor />);
    await step(() => h.edit({ notes: 'B' }));
    expect(h.status).toBe('dirty');
    await step(() => h.edit({ notes: 'Pack' }));
    expect(h.status).toBe('saved');
    expect(write).not.toHaveBeenCalled();
  });

  it('an edit never clears a conflict the person still has to settle', async () => {
    await mount(<Editor />);
    someone({ notes: 'C' });
    await step(() => {
      h.edit({ notes: 'B' });
      void h.save('notes');
    });
    expect(h.status).toBe('conflict');
    await step(() => h.edit({ notes: 'Pack' }));
    expect(h.status).toBe('conflict');
  });
});

describe('flushDrafts', () => {
  it('closes the drafts of one group only', async () => {
    const one = await mount(<Editor id="rec:1" group="card:1" />);
    const two = await mount(<Editor id="rec:2" record={{ ...START, id: 2 }} group="card:2" />);
    await typeIn(one.host.querySelector('textarea')!, 'One');
    await typeIn(two.host.querySelector('textarea')!, 'Two');
    let flushed = false;
    await act(async () => {
      flushed = await flushDrafts('card:1');
    });
    expect(flushed).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][1].id).toBe(1);
  });
});

describe('flushBeforeSignOut', () => {
  it('goes ahead once everything is saved, and asks when something could not be', async () => {
    const asked = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await mount(<Editor />);
    await step(() => h.edit({ notes: 'N' }));
    let ok: boolean | null = null;
    await act(async () => {
      ok = await flushBeforeSignOut();
    });
    expect(ok).toBe(true);
    expect(asked).not.toHaveBeenCalled();
    expect(server.notes).toBe('N');

    await step(() => h.edit({ repeat: 'every:0' }));
    await act(async () => {
      ok = await flushBeforeSignOut();
    });
    expect(ok).toBe(false);
    expect(asked).toHaveBeenCalledWith('Some changes could not be saved. Sign out anyway?');
  });
});

describe('takeDraft and rev', () => {
  it('a record without a version is judged by rev', async () => {
    const row = { ...START, version: undefined, rev: 7 } as Rec;
    await mount(<Editor record={row} versioned={false} />);
    await step(() => takeDraft('rec:1', { ...row, rev: 6, title: 'Older' }));
    expect(h.draft.title).toBe('Trip');
    await step(() => takeDraft('rec:1', { ...row, rev: 8, title: 'Newer' }));
    expect(h.draft.title).toBe('Newer');
  });
});

describe('SaveStatus', () => {
  it('offers Try again and Close without saving on an error only', async () => {
    const retry = vi.fn();
    const discard = vi.fn();
    const { host } = await mount(<SaveStatus status="error" errorMessage="boom" onRetry={retry} onDiscard={discard} />);
    expect(host.textContent).toContain('Not saved — boom');
    const button = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === name)!;
    await step(() => button('Try again').click());
    await step(() => button('Close without saving').click());
    expect(retry).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledTimes(1);

    const saved = await mount(<SaveStatus status="held" onRetry={retry} onDiscard={discard} />);
    expect(saved.host.textContent).toBe('Status changes when you close');
    expect(saved.host.querySelector('button')).toBeNull();
  });
});
