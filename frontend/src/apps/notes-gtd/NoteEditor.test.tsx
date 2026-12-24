// @vitest-environment jsdom
//
// The editor's version check: a save that an agent's edit beat comes back 409, the
// draft stays, a banner says who changed it, and "Keep mine" saves the draft again
// over the version the server holds now.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../core/api/client';
import type { Note } from './types';

const api = vi.hoisted(() => ({ getNote: vi.fn(), updateNote: vi.fn() }));
vi.mock('./api', () => api);

import { NoteEditor } from './NoteEditor';

const NOTE: Note = {
  id: 3,
  title: 'Trip',
  body: 'Pack',
  tags: [],
  color: '',
  pinned: false,
  status: 'active',
  version: 1,
  source: 'ui',
  source_client: null,
  edited_by: null,
  created_at: '2026-10-12T00:00:00Z',
  updated_at: '2026-10-12T00:00:00Z',
};
const THEIRS: Note = { ...NOTE, body: 'Pack the tent', version: 4, edited_by: 'Claude' };

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let onClose: ReturnType<typeof vi.fn<() => void>>;

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  api.getNote.mockReset();
  api.updateNote.mockReset();
  onClose = vi.fn<() => void>();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<NoteEditor note={NOTE} onClose={onClose} onChanged={() => {}} />);
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const body = () => host.querySelector('textarea')!;
const button = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);

async function editBody(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(body(), text);
    body().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    body().dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  });
}

describe('NoteEditor conflicts', () => {
  it('keeps the draft on a 409, names who changed it, and Keep mine saves over their version', async () => {
    api.updateNote.mockRejectedValueOnce(new ApiError(409, 'changed', 'API error 409: changed'));
    api.getNote.mockResolvedValueOnce(THEIRS);
    await editBody('Pack light');
    expect(api.updateNote).toHaveBeenCalledWith(3, { body: 'Pack light', version: 1 });
    expect(host.querySelector('[role=alert]')?.textContent).toContain('Changed by Claude while you were editing');
    expect(body().value).toBe('Pack light');

    // Nothing more is written until the person picks.
    await act(async () => {
      body().dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(api.updateNote).toHaveBeenCalledTimes(1);

    api.updateNote.mockResolvedValueOnce({ ...THEIRS, body: 'Pack light', version: 5, edited_by: null });
    await act(async () => {
      button('Keep mine')!.click();
    });
    expect(api.updateNote).toHaveBeenLastCalledWith(3, { body: 'Pack light', version: 4 });
    expect(button('Keep mine')).toBeUndefined();
  });

  it('Use theirs shows their text and drops the draft', async () => {
    api.updateNote.mockRejectedValueOnce(new ApiError(409, 'changed', 'API error 409: changed'));
    api.getNote.mockResolvedValueOnce(THEIRS);
    await editBody('Pack light');
    await act(async () => {
      button('Use theirs')!.click();
    });
    expect(body().value).toBe('Pack the tent');
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[aria-label=Close]')!.click();
    });
    expect(api.updateNote).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalled();
  });

  describe('NoteEditor leaving without close', () => {
    it('saves typing that has not paused yet when unmounted (browser Back)', async () => {
      api.updateNote.mockResolvedValueOnce({ ...NOTE, body: 'Pack light', version: 2 });
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(body(), 'Pack light');
        body().dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(api.updateNote).not.toHaveBeenCalled();
      await act(async () => {
        root.unmount();
      });
      expect(api.updateNote).toHaveBeenCalledWith(3, { body: 'Pack light', version: 1 });
    });

    it('a save that lands after Back still reaches the grid', async () => {
      const changed = vi.fn<(note: Note) => void>();
      await act(async () => {
        root.render(<NoteEditor note={NOTE} onClose={onClose} onChanged={changed} />);
      });
      let answer!: (n: Note) => void;
      api.updateNote.mockReturnValueOnce(
        new Promise<Note>((r) => {
          answer = r;
        }),
      );
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(body(), 'Pack light');
        body().dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => root.unmount());
      const saved = { ...NOTE, body: 'Pack light', version: 2 };
      await act(async () => answer(saved));
      expect(changed).toHaveBeenCalledWith(saved);
    });

    it('their copy read back after a 409 reaches the grid too (Use theirs, then Back)', async () => {
      const changed = vi.fn<(note: Note) => void>();
      await act(async () => {
        root.render(<NoteEditor note={NOTE} onClose={onClose} onChanged={changed} />);
      });
      api.updateNote.mockRejectedValueOnce(new ApiError(409, 'changed', 'API error 409: changed'));
      api.getNote.mockResolvedValueOnce(THEIRS);
      await editBody('Pack light');
      await act(async () => {
        button('Use theirs')!.click();
      });
      expect(changed).toHaveBeenCalledWith(THEIRS);
    });

    it('sends nothing when an unchanged editor unmounts', async () => {
      await act(async () => {
        root.unmount();
      });
      expect(api.updateNote).not.toHaveBeenCalled();
    });
  });
});

describe('NoteEditor status line', () => {
  it('a conflict is announced once, by the conflict note', async () => {
    api.updateNote.mockRejectedValueOnce(new ApiError(409, 'changed', 'API error 409: changed'));
    api.getNote.mockResolvedValueOnce(THEIRS);
    await editBody('Pack light');
    expect(host.querySelector('[role=alert]')).not.toBeNull();
    expect(host.querySelector('[aria-live]')).toBeNull();
  });

  it('offers no Try again after a failed Pin, and Try again re-sends failed text', async () => {
    api.updateNote.mockRejectedValueOnce(new TypeError('offline'));
    await act(async () => {
      button('Pin')!.click();
    });
    expect(host.querySelector('[aria-live]')?.textContent).toBe('Not saved — Could not reach the server.');
    expect(button('Try again')).toBeUndefined();

    api.updateNote.mockRejectedValueOnce(new TypeError('offline'));
    await editBody('Pack light');
    // Try again reads the note back first: the failed save may have landed.
    api.getNote.mockResolvedValueOnce(NOTE);
    api.updateNote.mockResolvedValueOnce({ ...NOTE, body: 'Pack light', version: 2 });
    await act(async () => {
      button('Try again')!.click();
    });
    expect(api.updateNote).toHaveBeenLastCalledWith(3, { body: 'Pack light', version: 1 });
    expect(host.querySelector('[aria-live]')?.textContent).toBe('All changes saved');
  });

  it('Close without saving does not save the text on its way out of the field', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    api.updateNote.mockRejectedValueOnce(new TypeError('offline'));
    // The pause save fails while the field still has the focus.
    await act(async () => body().focus());
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(body(), 'Pack light');
      body().dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(() => vi.advanceTimersByTimeAsync(1500));
    vi.useRealTimers();
    const discard = button('Close without saving')!;
    await act(async () => discard.focus());
    await act(async () => discard.click());
    expect(api.updateNote).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalled();
  });
});
