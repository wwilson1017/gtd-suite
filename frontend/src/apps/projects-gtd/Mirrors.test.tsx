// @vitest-environment jsdom
// Placements use their destination for writes and their home for opening the card.
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetDrafts } from '../../shared/autosave/useDraft';
import type { Board, BoardSummary, Card } from './types';

const api = vi.hoisted(() => ({
  mirrorCard: vi.fn(),
  updateCard: vi.fn(),
  listBoards: vi.fn(),
  cardThread: vi.fn(async () => ({ comments: [], subtasks: [], checklists: [], boosts: [] })),
  getBoard: vi.fn(),
  getProject: vi.fn(async () => null),
  getRules: vi.fn(async () => []),
}));
vi.mock('./api', () => api);
vi.mock('./ProjectsShell', () => ({
  usePeople: () => ({ people: [] }),
  ProjectsShell: ({ children }: { children: ReactNode }) => children,
}));
import { BoardPage } from './BoardPage';
import { CardSheet } from './CardSheet';
import { ActivityLine } from './HomePage';
import { MirrorList } from './Mirrors';

const CARD: Card = {
  id: 7,
  board_id: 1,
  board_name: 'Kitchen',
  column_id: 11,
  column_name: 'Triage',
  title: 'Order tile',
  notes: '',
  due_date: '2026-11-12',
  position: 0,
  status: 'active',
  source: 'ui',
  source_client: null,
  version: 1,
  created_at: '2026-11-11T10:00:00Z',
  updated_at: '',
};
const BOARD: Board = {
  id: 2,
  name: 'Shop',
  notes: '',
  status: 'active',
  updated_at: '',
  archived_cards: 0,
  columns: [
    { id: 21, board_id: 2, name: 'Triage', kind: 'triage', position: 0, done: false, cards: [] },
    { id: 22, board_id: 2, name: 'Working', kind: 'column', position: 1, done: false, cards: [] },
    { id: 23, board_id: 2, name: 'Finished', kind: 'done', position: 2, done: true, cards: [] },
  ],
};
const SHOP: BoardSummary = { ...BOARD, cards: 0, columns: BOARD.columns.map((c) => ({ ...c, cards: 0 })) };
const PROJECTS: BoardSummary[] = [
  { ...SHOP, id: 1, name: 'Kitchen' },
  SHOP,
  { ...SHOP, id: 3, name: 'Garage' },
  { ...SHOP, id: 4, name: 'Garden' },
];
const MIRROR = { project_id: 2, project_name: 'Shop', column_id: 21, column_name: 'Triage' };

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const onClose = vi.fn();
const reload = vi.fn(async () => null);
const setError = vi.fn();

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  api.listBoards.mockResolvedValue(PROJECTS);
  api.mirrorCard.mockReset().mockResolvedValue(CARD);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetDrafts();
  localStorage.clear();
});

async function tools(card = CARD) {
  const home = {
    ...BOARD,
    id: card.board_id,
    name: card.board_name,
    columns: [{ ...BOARD.columns[0], board_id: card.board_id, id: card.column_id, cards: [card] }],
  };
  await act(async () => root.render(<CardSheet card={card} board={home} onClose={onClose} reload={reload} />));
  const details = host.querySelector<HTMLSelectElement>('[aria-label="Mirror on project"]')!.closest('details')!;
  await act(async () => {
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
  });
}
async function tiles(board = BOARD, card = CARD, mirrors = [card]) {
  await act(async () =>
    root.render(
      <MemoryRouter>
        <MirrorList
          mirrors={mirrors}
          board={board}
          column={board.columns[0]}
          today="2026-11-11"
          reload={reload}
          setError={setError}
        />
      </MemoryRouter>,
    ),
  );
}
async function choose(label: string, value: string) {
  const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
async function click(text: string) {
  const button = [...host.querySelectorAll('button')].find(
    (b) => b.textContent === text || b.getAttribute('aria-label') === text,
  );
  expect(button).toBeDefined();
  await act(async () => button!.click());
}

describe('MirrorTools', () => {
  it('excludes home and existing placements while preserving project order', async () => {
    await tools({ ...CARD, mirrors: [MIRROR] });
    const choices = host.querySelectorAll('select[aria-label="Mirror on project"] option');
    expect([...choices].map((o) => o.textContent)).toEqual(['Mirror on another project…', 'Garage', 'Garden']);
  });
  it('renders without writes and places in Triage by default', async () => {
    await tools();
    expect(api.mirrorCard).not.toHaveBeenCalled();
    expect([...host.querySelectorAll('button')].find((b) => b.textContent === 'Mirror it there')!.disabled).toBe(true);
    await choose('Mirror on project', '2');
    const options = [...host.querySelectorAll('select[aria-label="Mirror column"] option')].map((o) => o.textContent);
    expect(options).toEqual(['Triage', 'Working']);
    await click('Mirror it there');
    expect(api.mirrorCard).toHaveBeenCalledWith(7, { project_id: 2, column_id: undefined });
    expect(host.textContent).toContain('The card now appears on both boards.');
    expect(host.querySelector<HTMLSelectElement>('[aria-label="Mirror on project"]')!.value).toBe('');
  });
  it('calls a renamed Triage by its name', async () => {
    const columns = SHOP.columns.map((c) => (c.kind === 'triage' ? { ...c, name: 'Ideas' } : c));
    api.listBoards.mockResolvedValue([{ ...SHOP, columns }]);
    await tools();
    await choose('Mirror on project', '2');
    const options = [...host.querySelectorAll('select[aria-label="Mirror column"] option')].map((o) => o.textContent);
    expect(options).toEqual(['Ideas', 'Working']);
  });
  it('places in a selected work column', async () => {
    await tools();
    await choose('Mirror on project', '2');
    await choose('Mirror column', '22');
    await click('Mirror it there');
    expect(api.mirrorCard).toHaveBeenCalledWith(7, { project_id: 2, column_id: 22 });
    expect(api.mirrorCard).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });
  it('removes a listed placement', async () => {
    await tools({ ...CARD, mirrors: [MIRROR] });
    expect(host.textContent).toContain('Also on Shop › Triage');
    await click('Remove');
    expect(api.mirrorCard).toHaveBeenCalledWith(7, { project_id: 2, remove: true });
    expect(host.textContent).toContain('The mirror is off that board.');
    expect(reload).toHaveBeenCalledTimes(1);
  });
  it('saves typing first and updates placements and choices without closing or bumping the version', async () => {
    await tools();
    const notes = host.querySelector('textarea')!;
    const shop = () => host.querySelector('select[aria-label="Mirror on project"] option[value="2"]');
    const saved = { ...CARD, notes: 'Blue tile', version: 2 };
    api.updateCard.mockResolvedValueOnce(saved);
    api.mirrorCard.mockResolvedValueOnce({ ...saved, mirrors: [MIRROR] }).mockResolvedValueOnce(saved);
    await choose('Mirror on project', '2');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(notes, saved.notes);
      notes.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(api.updateCard).not.toHaveBeenCalled();
    await click('Mirror it there');
    expect(api.updateCard).toHaveBeenCalledWith(7, { notes: saved.notes, version: 1 });
    expect(api.updateCard).toHaveBeenCalledBefore(api.mirrorCard);
    expect(host.textContent).toContain('Also on Shop › Triage');
    expect(shop()).toBeNull();
    expect(notes.value).toBe(saved.notes);
    await click('Remove');
    expect(host.textContent).not.toContain('Also on Shop');
    expect(shop()).not.toBeNull();
    expect(notes.value).toBe(saved.notes);
    expect(onClose).not.toHaveBeenCalled();
  });
  it('keeps the placement and typing when a save before removal fails', async () => {
    await tools({ ...CARD, mirrors: [MIRROR] });
    api.updateCard.mockRejectedValueOnce(new Error('offline'));
    const notes = host.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(notes, 'Keep this');
      notes.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Remove');
    expect(api.updateCard).toHaveBeenCalledWith(7, { notes: 'Keep this', version: 1 });
    expect(api.mirrorCard).not.toHaveBeenCalled();
    expect(notes.value).toBe('Keep this');
    expect(host.textContent).toContain('Also on Shop › Triage');
  });
  it('shows a failed write without reporting success', async () => {
    api.mirrorCard.mockRejectedValue(new Error('offline'));
    await tools();
    await choose('Mirror on project', '2');
    await click('Mirror it there');
    expect(host.textContent).toContain('Could not reach the server.');
    expect(host.textContent).not.toContain('The card now appears on both boards.');
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('MirrorList', () => {
  it('opens at home and marks a completed card', async () => {
    await tiles(BOARD, { ...CARD, completed: true, column_name: 'Done' });
    expect(host.querySelector('a')!.getAttribute('href')).toBe('/p/1/cards?card=7');
    expect(host.textContent).toContain('Kitchen › Done');
    expect(host.textContent).toContain('Nov 12');
    expect(host.querySelector('.line-through')!.textContent).toBe('Order tile');
  });
  it('moves the placement by menu, never offers Done, then reloads', async () => {
    await tiles();
    await click('Mirror of Order tile options');
    expect(host.textContent).not.toContain('Move to Finished');
    expect(host.textContent).not.toContain('Move to Triage');
    await click('Move to Working');
    expect(api.mirrorCard).toHaveBeenCalledWith(7, { project_id: 2, column_id: 22 });
    expect(reload).toHaveBeenCalledTimes(1);
  });
  it('removes the placement then reloads', async () => {
    await tiles();
    await click('Mirror of Order tile options');
    await click('Remove from this board');
    expect(api.mirrorCard).toHaveBeenCalledWith(7, { project_id: 2, remove: true });
    expect(reload).toHaveBeenCalledTimes(1);
  });
  it('shows the sheet the placement as the menu left it, right after a save in the sheet', async () => {
    api.mirrorCard.mockResolvedValueOnce({ ...CARD, mirrors: [MIRROR] });
    await tools();
    await choose('Mirror on project', '2');
    await click('Mirror it there');
    expect(host.textContent).toContain('Also on Shop › Triage');
    await act(async () => root.render(null));
    await tiles();
    await click('Mirror of Order tile options');
    await click('Remove from this board');
    await tools();
    expect(host.textContent).not.toContain('Also on Shop');
  });
  it('reports errors and reloads after a failed menu action', async () => {
    api.mirrorCard.mockRejectedValue(new Error('offline'));
    await tiles();
    await click('Mirror of Order tile options');
    await click('Remove from this board');
    expect(setError).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });
  it('hides controls on archived boards and renders nothing for an empty list', async () => {
    await tiles({ ...BOARD, status: 'archived' });
    expect(host.querySelector('button')).toBeNull();
    await tiles(BOARD, CARD, []);
    expect(host.querySelector('ul')).toBeNull();
  });
});

it('counts mirrors on folded strips and filters them separately from cards and limits', async () => {
  const [triage, work, done] = BOARD.columns;
  const later = { ...work, id: 24, name: 'Not now', kind: 'not_now', mirrors: [{ ...CARD, id: 8, title: 'Grout' }] };
  api.getBoard.mockResolvedValue({
    ...BOARD,
    columns: [triage, later, { ...work, card_limit: 1, mirrors: [CARD] }, done],
  });
  localStorage.setItem('bc-collapsed-2', '[22]');
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/p/2/cards']}>
        <Routes>
          <Route path="/p/:id/cards" element={<BoardPage />} />
        </Routes>
      </MemoryRouter>,
    );
  });
  await click('Working (1): show');
  expect(host.textContent).toContain('Order tile');
  expect(host.textContent).toContain('(0/1)');
  await click('Not now (1): show');
  expect(host.textContent).toContain('Grout');
  const filter = host.querySelector<HTMLInputElement>('[aria-label="Filter cards"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(filter, 'tile');
    filter.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(host.textContent).toContain('Order tile');
  expect(host.textContent).not.toContain('Grout');
});

it('names the placement in the activity trail when a mirror goes on or comes off', async () => {
  const event = {
    id: 1,
    board_id: CARD.board_id,
    board_name: CARD.board_name,
    card_id: CARD.id,
    card_title: CARD.title,
    recording_id: null,
    recording_type: null,
    recording_title: null,
    recording_parent_id: null,
    creator: null,
    created_at: CARD.created_at,
  };
  await act(async () => {
    root.render(
      <MemoryRouter>
        <ActivityLine e={{ ...event, action: 'mirrored', verb: 'mirrored', detail: 'Triage in Shop' }} />
        <ActivityLine e={{ ...event, action: 'unmirrored', verb: 'removed the mirror of', detail: 'Shop' }} />
      </MemoryRouter>,
    );
  });
  expect(host.textContent).toContain('mirrored Order tile to Triage in Shop');
  expect(host.textContent).toContain('removed the mirror of Order tile from Shop');
});
