// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../core/api/client';
import { flushDrafts, savedRecord } from '../../shared/autosave/useDraft';
import type { Board, Card } from './types';
const api = vi.hoisted(() => ({ updateCard: vi.fn() }));
vi.mock('./api', () => api);
vi.mock('../../shared/autosave/useDraft', () => ({ flushDrafts: vi.fn(), savedRecord: vi.fn() }));
import { CardTimelineView } from './CardTimelineView';

const CARD: Card = {
  id: 1,
  board_id: 1,
  board_name: 'Board',
  column_id: 1,
  column_name: 'To do',
  title: 'Ship',
  notes: '',
  due_date: '2026-11-11',
  position: 0,
  status: 'active',
  source: 'ui',
  source_client: null,
  version: 7,
  created_at: '',
  updated_at: '',
};
const BOARD: Board = {
  id: 1,
  name: 'Board',
  notes: '',
  status: 'active',
  updated_at: '',
  archived_cards: 0,
  columns: [
    { id: 1, board_id: 1, name: 'To do', position: 0, done: false, color: 'blue', cards: [] },
    { id: 2, board_id: 1, name: 'Done', position: 1, done: true, cards: [] },
  ],
};
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const onOpen = vi.fn();
const reload = vi.fn<() => Promise<unknown>>();
const setError = vi.fn();
const capture = vi.fn();
async function render(cards = [CARD], board = BOARD) {
  await act(async () => {
    root.render(
      <CardTimelineView
        board={board}
        cards={cards}
        today="2026-11-11"
        onOpen={onOpen}
        reload={reload}
        setError={setError}
      />,
    );
  });
}
const button = (name = 'Ship') => [...host.querySelectorAll('button')].find((b) => b.textContent === name)!;
async function click(name: string, detail = 1) {
  await act(async () => {
    button(name).dispatchEvent(new MouseEvent('click', { bubbles: true, detail }));
  });
}
async function pointer(type: string, x: number, target: EventTarget = button(), pointerType = 'mouse', pointerId = 1) {
  await act(async () => {
    const event = new MouseEvent(type, { bubbles: true, clientX: x, button: 0 });
    Object.defineProperties(event, { pointerId: { value: pointerId }, pointerType: { value: pointerType } });
    target.dispatchEvent(event);
  });
}
async function drag(dx = 20, target = button(), pointerType = 'mouse') {
  await pointer('pointerdown', 100, target, pointerType);
  await pointer('pointermove', 100 + dx, target, pointerType);
  await pointer('pointerup', 100 + dx, target, pointerType);
}
beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  api.updateCard.mockReset().mockResolvedValue(CARD);
  vi.mocked(flushDrafts).mockReset().mockResolvedValue(true);
  vi.mocked(savedRecord).mockReset();
  onOpen.mockReset();
  reload.mockReset().mockResolvedValue(null);
  setError.mockReset();
  capture.mockReset();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 910 } as DOMRect);
  Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', { configurable: true, value: capture });
  Object.defineProperty(HTMLElement.prototype, 'releasePointerCapture', { configurable: true, value: vi.fn() });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await render();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLElement.prototype, 'setPointerCapture');
  Reflect.deleteProperty(HTMLElement.prototype, 'releasePointerCapture');
});
describe('timeline interactions', () => {
  it('opens a bar by click or keyboard activation', async () => {
    await click('Ship');
    await click('Ship', 0);
    expect(onOpen).toHaveBeenNthCalledWith(1, CARD);
    expect(onOpen).toHaveBeenCalledTimes(2);
  });
  it('does not save drags on an archived board', async () => {
    await render([CARD], { ...BOARD, status: 'archived' });
    await drag();
    expect(api.updateCard).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    await click('Ship');
    expect(onOpen).toHaveBeenCalledWith(CARD);
  });
  it.each(['mouse', 'pen', 'touch'])(
    'shifts only an existing due date with %s and suppresses the following click',
    async (kind) => {
      await drag(20, button(), kind);
      expect(capture).toHaveBeenCalledWith(1);
      expect(api.updateCard).toHaveBeenCalledWith(1, { due_date: '2026-11-13', version: 7 });
      expect(reload).toHaveBeenCalledOnce();
      await click('Ship');
      expect(onOpen).not.toHaveBeenCalled();
    },
  );
  it.each([
    [
      { starts_on: '2026-11-09', due_date: '2026-11-11' },
      { starts_on: '2026-11-07', due_date: '2026-11-09', version: 7 },
    ],
    [
      { starts_on: '2026-11-09', due_date: null },
      { starts_on: '2026-11-07', version: 7 },
    ],
  ])('preserves the date fields on a backwards drag', async (dates, expected) => {
    await render([{ ...CARD, ...dates }]);
    await drag(-20);
    expect(api.updateCard).toHaveBeenCalledWith(1, expected);
  });
  it('waits for the card draft and shifts the newly saved dates and version', async () => {
    let finish!: (saved: boolean) => void;
    vi.mocked(flushDrafts).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await drag();
    expect(flushDrafts).toHaveBeenCalledWith('card:1');
    expect(savedRecord).not.toHaveBeenCalled();
    expect(api.updateCard).not.toHaveBeenCalled();
    vi.mocked(savedRecord).mockReturnValueOnce({
      ...CARD,
      starts_on: '2026-11-12',
      due_date: '2026-11-15',
      version: 8,
    });
    await act(async () => finish(true));
    expect(savedRecord).toHaveBeenCalledWith('card:1');
    expect(api.updateCard).toHaveBeenCalledWith(1, { starts_on: '2026-11-14', due_date: '2026-11-17', version: 8 });
  });
  it('ignores an older saved copy', async () => {
    vi.mocked(savedRecord).mockReturnValueOnce({ ...CARD, due_date: '2026-11-10', version: 6 });
    await drag();
    expect(api.updateCard).toHaveBeenCalledWith(1, { due_date: '2026-11-13', version: 7 });
  });
  it('reports a refused draft without writing dates', async () => {
    vi.mocked(flushDrafts).mockResolvedValueOnce(false);
    await drag();
    expect(api.updateCard).not.toHaveBeenCalled();
    expect(setError).toHaveBeenCalledWith('That wasn’t done: an edit isn’t saved yet. Open it and finish it first.');
    expect(reload).toHaveBeenCalledOnce();
    expect(button().title).toBe('Ship: 2026-11-11 – 2026-11-11');
  });
  it('reloads and clears the preview without writing if both dates were removed', async () => {
    await render([{ ...CARD, starts_on: '2026-11-09' }]);
    vi.mocked(savedRecord).mockReturnValueOnce({ ...CARD, starts_on: null, due_date: null, version: 8 });
    await drag();
    expect(api.updateCard).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledOnce();
    expect(button().title).toBe('Ship: 2026-11-09 – 2026-11-11');
    expect(host.querySelector('[aria-busy]')?.getAttribute('aria-busy')).toBe('false');
    expect(setError).not.toHaveBeenCalledWith(expect.stringMatching(/./));
  });
  it.each([{ status: 'archived' as const }, { board_id: 2 }])(
    'reloads without writing when the sheet just took the card off the board: %o',
    async (change) => {
      vi.mocked(savedRecord).mockReturnValueOnce({ ...CARD, ...change, version: 8 });
      await drag();
      expect(api.updateCard).not.toHaveBeenCalled();
      expect(reload).toHaveBeenCalledOnce();
    },
  );
  it('only shifts the remaining date when the draft removed one', async () => {
    await render([{ ...CARD, starts_on: '2026-11-09' }]);
    vi.mocked(savedRecord).mockReturnValueOnce({ ...CARD, starts_on: '2026-11-09', due_date: null, version: 8 });
    await drag();
    expect(api.updateCard).toHaveBeenCalledWith(1, { starts_on: '2026-11-11', version: 8 });
  });
  it('shows a preview, reports failed saves and reloads', async () => {
    api.updateCard.mockRejectedValueOnce(new ApiError(409, null, 'Card changed.'));
    await pointer('pointerdown', 100);
    await pointer('pointermove', 120);
    expect(button().title).toBe('Ship: 2026-11-13 – 2026-11-13');
    await pointer('pointerup', 120);
    expect(setError).toHaveBeenCalledWith('Card changed.');
    expect(reload).toHaveBeenCalledOnce();
    expect(button().title).toBe('Ship: 2026-11-11 – 2026-11-11');
  });
  it('clears the previous save error when a retry starts', async () => {
    api.updateCard.mockRejectedValueOnce(new ApiError(409, null, 'Card changed.'));
    await drag();
    expect(setError).toHaveBeenLastCalledWith('Card changed.');
    await drag();
    expect(api.updateCard).toHaveBeenCalledTimes(2);
    expect(setError).toHaveBeenLastCalledWith('');
  });
  it.each(['filter', 'column change', 'window change'])(
    'cancels a drag when a %s removes its bar, so the next click only opens',
    async (how) => {
      const other = { ...CARD, id: 2, title: 'Other', starts_on: '2026-01-01', due_date: '2027-12-01' };
      await render([CARD, other]);
      await pointer('pointerdown', 100);
      await pointer('pointermove', 120);
      if (how === 'filter') await render([other]);
      else if (how === 'column change') await render([{ ...CARD, column_id: 2 }, other]);
      else for (let i = 0; i < 3; i++) await click('Next →');
      // The release lands on no bar; the mouse then clicks another one with the same pointer id.
      await pointer('pointerdown', 300, button('Other'));
      await pointer('pointerup', 300, button('Other'));
      await click('Other');
      expect(api.updateCard).not.toHaveBeenCalled();
      expect(onOpen).toHaveBeenCalledWith(other);
      await render([CARD, other]);
      await click('Today');
      expect(button().title).toBe('Ship: 2026-11-11 – 2026-11-11');
    },
  );
  it('cancels when the browser reports lost capture on the document', async () => {
    await pointer('pointerdown', 100);
    await pointer('pointermove', 120);
    await pointer('lostpointercapture', 120, document);
    expect(button().title).toBe('Ship: 2026-11-11 – 2026-11-11');
    await pointer('pointerup', 120);
    expect(api.updateCard).not.toHaveBeenCalled();
  });
  it('keeps dragging when a second finger touches and leaves the same bar', async () => {
    await pointer('pointerdown', 100, button(), 'touch');
    await pointer('pointermove', 120, button(), 'touch');
    for (const type of ['pointerdown', 'pointerup', 'lostpointercapture', 'pointercancel'])
      await pointer(type, 300, button(), 'touch', 2);
    expect(button().title).toBe('Ship: 2026-11-13 – 2026-11-13');
    await pointer('pointerup', 120, button(), 'touch');
    expect(api.updateCard).toHaveBeenCalledExactlyOnceWith(1, { due_date: '2026-11-13', version: 7 });
  });
  it('lets a new press replace a drag whose release never arrived', async () => {
    const other = { ...CARD, id: 2, title: 'Other' };
    await render([CARD, other]);
    await pointer('pointerdown', 100);
    await pointer('pointermove', 120);
    await pointer('pointerdown', 100, button('Other'));
    await pointer('lostpointercapture', 100);
    await pointer('pointermove', 120, button('Other'));
    await pointer('pointerup', 120, button('Other'));
    expect(api.updateCard).toHaveBeenCalledExactlyOnceWith(2, { due_date: '2026-11-13', version: 7 });
  });
  it('blocks another drag during both save and reload', async () => {
    let finishSave!: (card: Card) => void, finishReload!: () => void;
    api.updateCard.mockReturnValueOnce(
      new Promise<Card>((resolve) => {
        finishSave = resolve;
      }),
    );
    reload.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishReload = resolve;
      }),
    );
    await drag();
    await drag();
    expect(api.updateCard).toHaveBeenCalledTimes(1);
    await act(async () => {
      finishSave(CARD);
    });
    await drag();
    expect(api.updateCard).toHaveBeenCalledTimes(1);
    await render([{ ...CARD, due_date: '2026-11-13', version: 8 }]);
    await act(async () => {
      finishReload();
    });
    await drag();
    expect(api.updateCard).toHaveBeenLastCalledWith(1, { due_date: '2026-11-15', version: 8 });
  });
  it.each(['pointercancel', 'Escape', 'lostpointercapture'])(
    'cancels on %s without saving or opening',
    async (event) => {
      await pointer('pointerdown', 100);
      await pointer('pointermove', 120);
      if (event === 'Escape')
        await act(async () => {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
      else await pointer(event, 120);
      await pointer('pointerup', 120);
      await click('Ship');
      expect(api.updateCard).not.toHaveBeenCalled();
      expect(onOpen).not.toHaveBeenCalled();
      expect(button().title).toBe('Ship: 2026-11-11 – 2026-11-11');
    },
  );
  it('suppresses a drag click even when the shift rounds to zero', async () => {
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue({ width: 9100 } as DOMRect);
    await click('Year');
    await drag(5);
    await click('Ship');
    expect(api.updateCard).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
  });
  it('keeps a small pointer movement a click', async () => {
    await drag(3);
    await click('Ship');
    expect(api.updateCard).not.toHaveBeenCalled();
    expect(onOpen).toHaveBeenCalledWith(CARD);
  });
});
describe('timeline drawing', () => {
  it('groups filtered cards in column order, uses label then column colours and marks completion/late cards', async () => {
    const done = {
      ...CARD,
      id: 2,
      column_id: 2,
      title: 'Finished',
      completed: true,
      labels: [{ id: 1, name: 'Green', color: 'green' }],
    };
    await render([done, { ...CARD, due_date: '2026-11-10' }]);
    expect([...host.querySelectorAll('h3')].map((h) => h.textContent)).toEqual(['To do', 'Done']);
    expect(button().className).toContain('bc-c-blue');
    expect(button().className).toContain('border-bc-unread');
    expect(button().title).toContain('(late)');
    expect(button('Finished').className).toContain('bc-c-green');
    expect(button('Finished').className).toContain('line-through');
    expect(button('Finished').className).not.toContain('border-bc-unread');
    await render([done]);
    expect(host.textContent).not.toContain('Ship');
  });
  it('marks a dragged bar late by its previewed due date', async () => {
    await render([{ ...CARD, due_date: '2026-11-10' }]);
    await pointer('pointerdown', 100);
    await pointer('pointermove', 120);
    expect(button().title).toBe('Ship: 2026-11-12 – 2026-11-12');
    expect(button().className).not.toContain('border-bc-unread');
    await pointer('pointermove', 90);
    expect(button().title).toBe('Ship: 2026-11-09 – 2026-11-09 (late)');
    await pointer('pointercancel', 90);
    await render([CARD]);
    await pointer('pointerdown', 100);
    await pointer('pointermove', 80);
    expect(button().title).toBe('Ship: 2026-11-09 – 2026-11-09 (late)');
    expect(button().className).toContain('border-bc-unread');
    await pointer('pointercancel', 80);
    await render([{ ...CARD, starts_on: '2026-11-10', due_date: null }]);
    expect(button().title).toBe('Ship: 2026-11-10 – 2026-11-10');
  });
  it('includes the due day and clamps bars at the exclusive window edges', async () => {
    await click('Weeks');
    await render([
      { ...CARD, starts_on: '2026-11-01', due_date: '2026-11-20' },
      { ...CARD, id: 2, title: 'Last day', due_date: '2026-11-17' },
      { ...CARD, id: 3, title: 'Outside', due_date: '2026-11-18' },
      { ...CARD, id: 4, title: 'Before', due_date: '2026-11-03' },
    ]);
    expect(button().style.left).toBe('0%');
    expect(button().style.width).toContain('100%');
    expect(parseFloat(button('Last day').style.left)).toBeCloseTo((13 / 14) * 100);
    expect(parseFloat(button('Last day').style.width)).toBeCloseTo((1 / 14) * 100);
    expect(button('Outside')).toBeUndefined();
    expect(button('Before')).toBeUndefined();
  });
  it('puts a short bar title before it near the right edge, after it elsewhere', async () => {
    await click('Weeks');
    await render([
      { ...CARD, title: 'Early', due_date: '2026-11-05' },
      { ...CARD, id: 2, title: 'Last day', due_date: '2026-11-17' },
    ]);
    const label = (name: string) =>
      [...host.querySelectorAll<HTMLElement>('span[aria-hidden]')].find((s) => s.textContent === name)!;
    expect(label('Early').className).toContain('pl-1.5');
    expect(label('Early').style.right).toBe('');
    expect(parseFloat(label('Last day').style.right)).toBeCloseTo((1 / 14) * 100);
    expect(label('Last day').style.left).toBe('');
  });
  it('recentres Today after scrolling within the current window', async () => {
    const scroller = host.querySelector('[aria-label="Timeline dates"]')!.parentElement!;
    Object.defineProperties(scroller, { scrollWidth: { value: 910 }, clientWidth: { value: 350 } });
    await click('Weeks');
    expect(scroller.scrollLeft).toBe(280);
    scroller.scrollLeft = 0;
    await click('Today');
    expect(scroller.scrollLeft).toBe(280);
  });
  it('changes zoom and range, hides an out-of-window today line and returns to today', async () => {
    expect(button('Months').getAttribute('aria-pressed')).toBe('true');
    await click('Weeks');
    expect(button('Weeks').getAttribute('aria-pressed')).toBe('true');
    expect(host.textContent).toContain('Nov 4, 2026 – Nov 17, 2026');
    await click('Next →');
    await click('Next →');
    expect(host.querySelector('[aria-label="Today"]')).toBeNull();
    expect(host.textContent).toContain('No dated cards in this range.');
    await click('← Prev');
    await click('Today');
    expect(host.querySelector('[aria-label="Today"]')).not.toBeNull();
    expect(button()).toBeDefined();
  });
  it('distinguishes empty filters, undated cards and dates outside the window', async () => {
    await render([]);
    expect(host.textContent).toContain('No cards match.');
    const unscheduled = { ...CARD, due_date: null };
    await render([unscheduled]);
    expect(host.textContent).toContain('Give cards a start or due date');
    expect(host.textContent).toContain('No dates (1)');
    await click('Ship');
    expect(onOpen).toHaveBeenCalledWith(unscheduled);
    await render([{ ...CARD, due_date: '2030-01-01' }]);
    expect(host.textContent).toContain('No dated cards in this range.');
    expect(host.textContent).not.toContain('No cards match.');
  });
});
