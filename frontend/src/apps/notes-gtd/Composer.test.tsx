// @vitest-environment jsdom
//
// The "Take a note…" box: closing it saves what was typed, and an empty one saves nothing.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Note } from './types';

const api = vi.hoisted(() => ({ createNote: vi.fn() }));
vi.mock('./api', () => api);

// Fresh modules for every test: the box keeps failed notes' text in module state.
let Composer: typeof import('./Composer').Composer;
let flushBeforeSignOut: typeof import('../../shared/autosave/useDraft').flushBeforeSignOut;
let toast: typeof import('../../shared/toast/toast').toast;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let onCreated: ReturnType<typeof vi.fn<(note: Note) => void>>;

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  api.createNote.mockReset();
  vi.resetModules();
  ({ Composer } = await import('./Composer'));
  ({ flushBeforeSignOut } = await import('../../shared/autosave/useDraft'));
  ({ toast } = await import('../../shared/toast/toast'));
  onCreated = vi.fn<(note: Note) => void>();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<Composer onCreated={onCreated} />);
  });
});

afterEach(async () => {
  // Awaited, so the unmount's microtask (which may keep text) runs before the next test mounts.
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const button = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === name)!;

async function type(el: HTMLInputElement | HTMLTextAreaElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('Composer', () => {
  it('creates the note on close when something was typed', async () => {
    const note = { id: 1, title: 'Groceries', body: '- [ ] milk' } as Note;
    api.createNote.mockResolvedValueOnce(note);
    await act(async () => {
      button('Take a note…').click();
    });
    await type(host.querySelector('input')!, ' Groceries ');
    await type(host.querySelector('textarea')!, '- [ ] milk');
    await act(async () => {
      button('Close').click();
    });
    expect(api.createNote).toHaveBeenCalledWith({ title: 'Groceries', body: '- [ ] milk' });
    expect(onCreated).toHaveBeenCalledWith(note);
    expect(button('Take a note…')).toBeTruthy();
  });

  it('saves nothing when closed empty', async () => {
    await act(async () => {
      button('Take a note…').click();
    });
    await type(host.querySelector('textarea')!, '   ');
    await act(async () => {
      button('Close').click();
    });
    expect(api.createNote).not.toHaveBeenCalled();
    expect(button('Take a note…')).toBeTruthy();
  });

  it('locks the fields while the note is being created', async () => {
    const note = { id: 1, title: '', body: 'hi' } as Note;
    let resolve!: (n: Note) => void;
    api.createNote.mockReturnValueOnce(
      new Promise<Note>((r) => {
        resolve = r;
      }),
    );
    await act(async () => {
      button('Take a note…').click();
    });
    await type(host.querySelector('textarea')!, 'hi');
    await act(async () => {
      button('Close').click();
    });
    expect(host.querySelector('textarea')!.readOnly).toBe(true);
    expect(host.querySelector('input')!.readOnly).toBe(true);
    await act(async () => {
      resolve(note);
    });
    expect(onCreated).toHaveBeenCalledWith(note);
    expect(button('Take a note…')).toBeTruthy();
  });

  it('leaving with text creates the note once (browser Back)', async () => {
    api.createNote.mockResolvedValueOnce({ id: 1, title: '', body: 'hi' } as Note);
    await act(async () => {
      button('Take a note…').click();
    });
    await type(host.querySelector('textarea')!, 'hi');
    await act(async () => root.unmount());
    expect(api.createNote).toHaveBeenCalledTimes(1);
    expect(api.createNote).toHaveBeenCalledWith({ title: '', body: 'hi' });
  });

  it('Back during an in-flight create makes one note', async () => {
    let resolve!: (n: Note) => void;
    api.createNote.mockReturnValueOnce(
      new Promise<Note>((r) => {
        resolve = r;
      }),
    );
    await act(async () => {
      button('Take a note…').click();
    });
    await type(host.querySelector('textarea')!, 'hi');
    await act(async () => {
      button('Close').click();
    });
    await act(async () => root.unmount());
    await act(async () => resolve({ id: 1, title: '', body: 'hi' } as Note));
    expect(api.createNote).toHaveBeenCalledTimes(1);
  });

  it('a create that lands after the box is gone does not call its grid (it may show Archive now), but says so on window', async () => {
    const late = vi.fn();
    window.addEventListener('notes:created', late);
    const answers: ((n: Note) => void)[] = [];
    api.createNote.mockImplementation(() => new Promise<Note>((r) => answers.push(r)));
    // Close, then gone before the answer.
    await act(async () => {
      button('Take a note…').click();
    });
    await type(host.querySelector('textarea')!, 'one');
    await act(async () => {
      button('Close').click();
    });
    await act(async () => root.unmount());
    // Gone with text still in the box.
    root = createRoot(host);
    await act(async () => root.render(<Composer onCreated={onCreated} />));
    await act(async () => {
      button('Take a note…').click();
    });
    await type(host.querySelector('textarea')!, 'two');
    await act(async () => root.unmount());
    expect(answers).toHaveLength(2);
    await act(async () => answers.forEach((r, i) => r({ id: i + 1, title: '', body: 'x' } as Note)));
    expect(onCreated).not.toHaveBeenCalled();
    expect(late).toHaveBeenCalledTimes(2);
    window.removeEventListener('notes:created', late);
  });

  it('after a failed create, leaving creates nothing and the text is back next time', async () => {
    const said = vi.spyOn(toast, 'error');
    api.createNote.mockRejectedValueOnce(new Error('Failed to fetch'));
    await act(async () => {
      button('Take a note…').click();
    });
    await type(host.querySelector('textarea')!, 'hi');
    await act(async () => {
      button('Close').click();
    });
    await act(async () => root.unmount());
    expect(api.createNote).toHaveBeenCalledTimes(1);
    expect(said).toHaveBeenCalledWith('Your note may not have been saved. Its text is back in “Take a note…”.');

    root = createRoot(host);
    await act(async () => root.render(<Composer onCreated={onCreated} />));
    await act(async () => {
      button('Take a note…').click();
    });
    expect(host.querySelector('textarea')!.value).toBe('hi');
    // Still never by itself: only Close creates it.
    await act(async () => root.unmount());
    expect(api.createNote).toHaveBeenCalledTimes(1);

    root = createRoot(host);
    await act(async () => root.render(<Composer onCreated={onCreated} />));
    api.createNote.mockResolvedValueOnce({ id: 1, title: '', body: 'hi' } as Note);
    await act(async () => {
      button('Take a note…').click();
    });
    await act(async () => {
      button('Close').click();
    });
    expect(api.createNote).toHaveBeenCalledTimes(2);
    expect(button('Take a note…')).toBeTruthy();
  });

  it('closing the page creates the note once, and the unmount after it does not', async () => {
    let resolve!: (n: Note) => void;
    api.createNote.mockReturnValueOnce(
      new Promise<Note>((r) => {
        resolve = r;
      }),
    );
    await act(async () => {
      button('Take a note…').click();
    });
    await type(host.querySelector('textarea')!, 'hi');
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(api.createNote).toHaveBeenCalledTimes(1);
    expect(api.createNote).toHaveBeenCalledWith({ title: '', body: 'hi' });
    await act(async () => resolve({ id: 1, title: '', body: 'hi' } as Note));
    expect(onCreated).toHaveBeenCalledTimes(1);
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });
    await act(async () => root.unmount());
    expect(api.createNote).toHaveBeenCalledTimes(1);
  });

  it('recovered text is not created again by tapping away, only by Close', async () => {
    api.createNote.mockRejectedValueOnce(new Error('Failed to fetch'));
    await act(async () => {
      button('Take a note…').click();
    });
    await type(host.querySelector('textarea')!, 'hi');
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(<Composer onCreated={onCreated} />));
    await act(async () => {
      button('Take a note…').click();
    });
    await act(async () => {
      host.querySelector('textarea')!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(api.createNote).toHaveBeenCalledTimes(1);
    expect(host.querySelector('textarea')!.value).toBe('hi');
    api.createNote.mockResolvedValueOnce({ id: 1, title: '', body: 'hi' } as Note);
    await act(async () => {
      button('Close').click();
    });
    expect(api.createNote).toHaveBeenCalledTimes(2);
  });

  it('a create that fails after the box came back: its text is there when the box opens', async () => {
    let reject!: (e: Error) => void;
    api.createNote.mockReturnValueOnce(
      new Promise<Note>((_, r) => {
        reject = r;
      }),
    );
    await act(async () => {
      button('Take a note…').click();
    });
    await type(host.querySelector('textarea')!, 'late');
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(<Composer onCreated={onCreated} />));
    await act(async () => reject(new Error('Failed to fetch')));
    await act(async () => {
      button('Take a note…').click();
    });
    expect(host.querySelector('textarea')!.value).toBe('late');
    api.createNote.mockResolvedValueOnce({ id: 1, title: '', body: 'late' } as Note);
    await act(async () => {
      button('Close').click();
    });
    expect(api.createNote).toHaveBeenLastCalledWith({ title: '', body: 'late' });
  });

  it('sign-out waits for a create on its way, and asks while a failed note is kept', async () => {
    const asked = vi.spyOn(window, 'confirm').mockReturnValue(false);
    let resolve!: (n: Note) => void;
    api.createNote.mockReturnValueOnce(
      new Promise<Note>((r) => {
        resolve = r;
      }),
    );
    await act(async () => {
      button('Take a note…').click();
    });
    await type(host.querySelector('textarea')!, 'hi');
    await act(async () => root.unmount());
    let ok: boolean | null = null;
    let out!: Promise<void>;
    await act(async () => {
      out = flushBeforeSignOut().then((r) => {
        ok = r;
      });
    });
    expect(ok).toBeNull();
    await act(async () => {
      resolve({ id: 1, title: '', body: 'hi' } as Note);
      await out;
    });
    expect(ok).toBe(true);

    root = createRoot(host);
    await act(async () => root.render(<Composer onCreated={onCreated} />));
    api.createNote.mockRejectedValueOnce(new Error('Failed to fetch'));
    await act(async () => {
      button('Take a note…').click();
    });
    await type(host.querySelector('textarea')!, 'bye');
    await act(async () => root.unmount());
    await act(async () => {
      ok = await flushBeforeSignOut();
    });
    expect(ok).toBe(false);
    expect(asked).toHaveBeenCalledWith('Some changes could not be saved. Sign out anyway?');
    expect(api.createNote).toHaveBeenCalledTimes(2);

    // Created by the person's Close: nothing is left to ask about.
    root = createRoot(host);
    await act(async () => root.render(<Composer onCreated={onCreated} />));
    api.createNote.mockResolvedValueOnce({ id: 2, title: '', body: 'bye' } as Note);
    await act(async () => {
      button('Take a note…').click();
    });
    await act(async () => {
      button('Close').click();
    });
    await act(async () => {
      ok = await flushBeforeSignOut();
    });
    expect(ok).toBe(true);
  });

  it('two failed creates are both kept, each back in the box in turn, and sign-out asks until both are made', async () => {
    const asked = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const rejects: ((e: Error) => void)[] = [];
    for (const text of ['one', 'two']) {
      api.createNote.mockReturnValueOnce(
        new Promise<Note>((_, r) => {
          rejects.push(r);
        }),
      );
      await act(async () => {
        button('Take a note…').click();
      });
      await type(host.querySelector('textarea')!, text);
      await act(async () => root.unmount());
      root = createRoot(host);
      await act(async () => root.render(<Composer onCreated={onCreated} />));
    }
    await act(async () => rejects.forEach((r) => r(new Error('Failed to fetch'))));

    for (const text of ['one', 'two']) {
      let ok: boolean | null = null;
      await act(async () => {
        ok = await flushBeforeSignOut();
      });
      expect(ok).toBe(false);
      await act(async () => {
        button('Take a note…').click();
      });
      expect(host.querySelector('textarea')!.value).toBe(text);
      api.createNote.mockResolvedValueOnce({ id: 1, title: '', body: text } as Note);
      await act(async () => {
        button('Close').click();
      });
    }
    let ok: boolean | null = null;
    await act(async () => {
      ok = await flushBeforeSignOut();
    });
    expect(ok).toBe(true);
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it('a failed note cleared and closed: the next note saves itself again', async () => {
    api.createNote.mockRejectedValueOnce(new Error('Failed to fetch'));
    await act(async () => {
      button('Take a note…').click();
    });
    await type(host.querySelector('textarea')!, 'hi');
    await act(async () => {
      button('Close').click();
    });
    await type(host.querySelector('textarea')!, '');
    await act(async () => {
      button('Close').click();
    });
    await act(async () => {
      button('Take a note…').click();
    });
    expect(host.querySelector('[role=alert]')).toBeNull();
    api.createNote.mockResolvedValueOnce({ id: 2, title: '', body: 'new' } as Note);
    await type(host.querySelector('textarea')!, 'new');
    await act(async () => {
      host.querySelector('textarea')!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(api.createNote).toHaveBeenLastCalledWith({ title: '', body: 'new' });
  });

  it('closing the page after a failed create creates nothing', async () => {
    api.createNote.mockRejectedValueOnce(new Error('Failed to fetch'));
    await act(async () => {
      button('Take a note…').click();
    });
    await type(host.querySelector('textarea')!, 'hi');
    await act(async () => {
      button('Close').click();
    });
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(api.createNote).toHaveBeenCalledTimes(1);
  });
});
