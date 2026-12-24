// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { BoardPage } from './BoardPage';
import { backgroundClass, saved, saveInOrder } from './Background';

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe('saveInOrder', () => {
  it("runs a board's picks one at a time in tap order, and says which was the newest", async () => {
    const first = deferred();
    const started: string[] = [];
    let stored = '';
    // Two calls for one board, as from the page before and after leaving and coming back.
    const red = saveInOrder(10, async () => {
      started.push('red');
      await first.promise;
      stored = 'red';
    });
    const blue = saveInOrder(10, async () => {
      started.push('blue');
      stored = 'blue';
    });
    await Promise.resolve();
    expect(started).toEqual(['red']);
    first.resolve();
    expect(await Promise.all([red, blue])).toEqual([false, true]);
    expect(started).toEqual(['red', 'blue']);
    expect(stored).toBe('blue');
  });

  it('reports only the newest failure and continues saving', async () => {
    const first = deferred();
    const earlier = saveInOrder(11, () => first.promise);
    const latest = saveInOrder(11, async () => {
      throw new Error('last failed');
    });
    first.reject(new Error('superseded'));
    await expect(earlier).resolves.toBe(false);
    await expect(latest).rejects.toThrow('last failed');
    await expect(saveInOrder(11, async () => undefined)).resolves.toBe(true);
  });

  it('lets a board load wait for its pending saves', async () => {
    const first = deferred();
    const order: string[] = [];
    const pending = saveInOrder(14, () => first.promise.then(() => void order.push('saved')));
    const load = saved(14).then(() => void order.push('loaded'));
    await Promise.resolve();
    expect(order).toEqual([]);
    const failed = expect(pending).rejects.toThrow('failed'); // the newest pick's failure, handled
    first.reject(new Error('failed'));
    await load;
    expect(order).toEqual(['loaded']); // a failed save still lets the load go on
    await failed;
    await saved(15); // a board with nothing pending loads at once
  });

  it('lets another board save while the first is waiting', async () => {
    const first = deferred();
    const pending = saveInOrder(12, () => first.promise);
    await expect(saveInOrder(13, async () => undefined)).resolves.toBe(true);
    first.resolve();
    await expect(pending).resolves.toBe(true);
  });
});

it('paints colours and gradients and clears the strip for None', () => {
  expect(backgroundClass('red')).toBe('bc-c-red bc-bg-fill');
  expect(backgroundClass('ocean')).toBe('bc-bg-ocean');
  expect(backgroundClass('')).toBe('');
  expect(backgroundClass(undefined)).toBe('');
});

const api = vi.hoisted(() => ({
  getBoard: vi.fn(),
  updateBoard: vi.fn(),
  getProject: async () => null,
  getRules: async () => [],
}));
vi.mock('./api', () => api);
vi.mock('./ProjectsShell', () => ({
  ProjectsShell: ({ children }: { children: ReactNode }) => children,
  usePeople: () => ({ people: [] }),
}));

it('previews picks, rolls back after closing, and hides the picker on archived boards', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const router = createMemoryRouter([{ path: '/p/:id', Component: BoardPage }], { initialEntries: ['/p/1'] });
  const board = { id: 1, status: 'active', columns: [], background: 'ocean' };
  api.getBoard.mockResolvedValueOnce(board).mockResolvedValueOnce({ ...board, id: 2, status: 'archived' });
  const first = deferred();
  const last = deferred();
  api.updateBoard
    .mockReturnValueOnce(first.promise.then(() => ({ ...board, background: 'red' })))
    .mockReturnValueOnce(last.promise);
  const click = (label: string) =>
    act(async () => {
      const button = Array.from(host.querySelectorAll('button')).find(
        (b) => b.ariaLabel === label || b.textContent === label,
      );
      expect(button).toBeDefined();
      button!.click();
    });
  try {
    await act(async () => root.render(createElement(RouterProvider, { router })));
    await click('Board options');
    await click('Background…');
    const choices = host.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] [role="radio"]');
    expect(choices).toHaveLength(15);
    expect(choices[0].ariaLabel).toBe('None');
    expect(document.activeElement?.ariaLabel).toBe('ocean'); // focus is in the picker
    const shortcut = vi.fn();
    document.addEventListener('keydown', shortcut);
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
    document.removeEventListener('keydown', shortcut);
    expect(shortcut).not.toHaveBeenCalled(); // no page or shell shortcut fires from the picker
    expect(
      Array.from(choices)
        .filter((b) => b.ariaChecked === 'true')
        .map((b) => b.ariaLabel),
    ).toEqual(['ocean']);
    const strip = host.querySelector('.snap-x');
    await click('red');
    expect(strip?.classList.contains('bc-c-red')).toBe(true);
    expect(api.updateBoard).toHaveBeenCalledWith(1, { background: 'red' });
    await click('None');
    await act(async () => {
      host
        .querySelector('[role="dialog"]')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => first.resolve());
    expect(api.updateBoard).toHaveBeenLastCalledWith(1, { background: '' });
    expect(strip?.className).not.toContain('bc-bg-');
    await act(async () => last.reject(new Error('Save failed')));
    expect(strip?.classList.contains('bc-c-red')).toBe(true);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Save failed');
    expect(api.getBoard).toHaveBeenCalledTimes(1);

    await act(async () => {
      await router.navigate('/p/2');
    });
    await click('Board options');
    expect(host.querySelector('[role="menu"]')?.textContent).not.toContain('Background…');
    expect(host.querySelector('.snap-x.bc-bg-ocean')).toBeTruthy();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    router.dispose();
    vi.unstubAllGlobals();
  }
});
