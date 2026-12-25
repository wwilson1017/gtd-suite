// @vitest-environment jsdom
//
// The smaller editors that save as they go (a column's name, the project's dates) and the
// create boxes that keep what was typed until the server has it.
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from '../../core/api/client';
import { resetDrafts } from '../../shared/autosave/useDraft';
import type { Board, Column, DockEntry, Project } from './types';

const api = vi.hoisted(() => ({
  createCard: vi.fn(),
  cardTemplates: vi.fn().mockResolvedValue([]),
  updateColumn: vi.fn(),
  updateBoard: vi.fn(),
  setDock: vi.fn(),
}));
vi.mock('./api', () => api);
vi.mock('./ProjectsShell', () => ({
  ProjectsShell: ({ children }: { children: ReactNode }) => children,
  usePeople: () => ({ people: [], reload: () => {} }),
}));

import { AddCard, CardLimit, ColumnName } from './BoardPage';
import { DatesEditor } from './CheckinsPage';
import { ToolsEditor } from './ProjectPage';

const COLUMN = { id: 2, board_id: 1, name: 'Doing', position: 0, cards: [] } as unknown as Column;
const BOARD = { id: 1, name: 'B', columns: [COLUMN] } as unknown as Board;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  resetDrafts();
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

const render = (node: ReactNode) => act(async () => root.render(node));
const button = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === name)!;
const type = (el: HTMLInputElement | HTMLTextAreaElement, value: string) =>
  act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
const submit = (el: Element) =>
  act(async () => {
    el.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });

it('a new card clears the box only if it still holds what was sent, and one batch goes at a time', async () => {
  const setError = vi.fn();
  await render(<AddCard board={BOARD} column={COLUMN} onAdded={async () => null} setError={setError} />);
  await act(async () => button('+ Add a card').click());
  const box = () => host.querySelector('textarea')!;
  let finish!: () => void;
  api.createCard.mockReturnValueOnce(new Promise<void>((r) => (finish = r)));
  await type(box(), 'Alpha');
  await submit(box());
  await submit(box()); // a second Enter while the first is out sends nothing
  await type(box(), 'Alpha and more');
  await act(async () => finish());
  expect(api.createCard).toHaveBeenCalledTimes(1);
  expect(api.createCard).toHaveBeenCalledWith(1, 2, 'Alpha');
  expect(box().value).toBe('Alpha and more');
  api.createCard.mockResolvedValueOnce({});
  await submit(box());
  expect(box().value).toBe('');
  expect(setError).not.toHaveBeenCalled();
});

it('a paste that fails part way keeps the failed line and those after it, and nothing already added', async () => {
  const setError = vi.fn();
  await render(<AddCard board={BOARD} column={COLUMN} onAdded={async () => null} setError={setError} />);
  await act(async () => button('+ Add a card').click());
  api.createCard.mockResolvedValueOnce({}).mockRejectedValueOnce(new ApiError(422, null, 'Too long.'));
  const paste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', { value: { getData: () => 'One\nTwo\nThree' } });
  await act(async () => {
    host.querySelector('textarea')!.dispatchEvent(paste);
  });
  expect(api.createCard.mock.calls.map((c) => c[2])).toEqual(['One', 'Two']);
  expect(host.querySelector('textarea')!.value).toBe('Two\nThree');
  expect(setError).toHaveBeenCalledWith('Too long.');
  // Sent again from the box, the two lines are two cards.
  api.createCard.mockResolvedValue({});
  await submit(host.querySelector('textarea')!);
  expect(api.createCard.mock.calls.slice(2).map((c) => c[2])).toEqual(['Two', 'Three']);
  expect(host.querySelector('textarea')!.value).toBe('');
});

it("a column's name: Escape puts it back, a refusal keeps it, leaving the page saves it", async () => {
  const onClose = vi.fn();
  const name = () => host.querySelector<HTMLInputElement>('[aria-label="Column name"]')!;
  await render(<ColumnName column={COLUMN} onSaved={() => {}} onClose={onClose} />);
  await type(name(), 'Doing now');
  await act(async () => name().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(api.updateColumn).not.toHaveBeenCalled();
  expect(name().value).toBe('Doing');

  api.updateColumn.mockRejectedValueOnce(new ApiError(422, null, 'Name too long.'));
  await type(name(), 'Doing now');
  await submit(name());
  expect(api.updateColumn).toHaveBeenCalledWith(2, { name: 'Doing now' });
  expect(name().value).toBe('Doing now');
  expect(host.textContent).toContain('Name too long.');
  expect(onClose).toHaveBeenCalledTimes(1);

  api.updateColumn.mockResolvedValueOnce({ ...BOARD, columns: [{ ...COLUMN, name: 'In progress' }] });
  await type(name(), 'In progress');
  await act(async () => root.unmount());
  await act(() => new Promise((r) => setTimeout(r)));
  expect(api.updateColumn).toHaveBeenLastCalledWith(2, { name: 'In progress' });
  root = createRoot(host); // for afterEach
});

it('a box over 50 lines sends 50 and keeps the rest', async () => {
  await render(<AddCard board={BOARD} column={COLUMN} onAdded={async () => null} setError={() => {}} />);
  await act(async () => button('+ Add a card').click());
  api.createCard.mockResolvedValue({});
  const lines = Array.from({ length: 52 }, (_, i) => `Card ${i + 1}`);
  await type(host.querySelector('textarea')!, lines.join('\n'));
  await submit(host.querySelector('textarea')!);
  expect(api.createCard).toHaveBeenCalledTimes(50);
  expect(host.querySelector('textarea')!.value).toBe('Card 51\nCard 52');
});

it('a box over 50 lines that fails part way keeps the failed line and everything after it', async () => {
  await render(<AddCard board={BOARD} column={COLUMN} onAdded={async () => null} setError={() => {}} />);
  await act(async () => button('+ Add a card').click());
  api.createCard.mockResolvedValue({});
  api.createCard.mockResolvedValueOnce({}).mockRejectedValueOnce(new ApiError(500, null, 'boom'));
  const lines = Array.from({ length: 52 }, (_, i) => `Card ${i + 1}`);
  await type(host.querySelector('textarea')!, lines.join('\n'));
  await submit(host.querySelector('textarea')!);
  expect(api.createCard).toHaveBeenCalledTimes(2);
  expect(host.querySelector('textarea')!.value).toBe(lines.slice(1).join('\n'));
});

it("a column's name is not saved or closed when only the window loses focus", async () => {
  const onClose = vi.fn();
  await render(<ColumnName column={COLUMN} onSaved={() => {}} onClose={onClose} />);
  const name = host.querySelector<HTMLInputElement>('[aria-label="Column name"]')!;
  await type(name, 'Doing now');
  expect(document.activeElement).toBe(name);
  await act(async () => name.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
  expect(api.updateColumn).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

it('the card limit saves on leaving the box', async () => {
  api.updateColumn.mockResolvedValueOnce({ ...BOARD, columns: [{ ...COLUMN, card_limit: 3 }] });
  await render(<CardLimit column={COLUMN} onSaved={() => {}} onClose={() => {}} />);
  const limit = host.querySelector<HTMLInputElement>('[aria-label="Card limit"]')!;
  await type(limit, '3');
  await act(async () => limit.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
  expect(api.updateColumn).toHaveBeenCalledWith(2, { card_limit: 3 });
});

it("the project's dates travel as a pair, keep a refused end to correct, and Close ends it", async () => {
  const onDone = vi.fn();
  const project = { id: 1, starts_on: '2026-12-01', ends_on: '2026-12-10', updated_at: 'a' } as Project;
  await render(<DatesEditor project={project} onDone={onDone} />);
  const ends = host.querySelector<HTMLInputElement>('[aria-label="Ends"]')!;
  api.updateBoard.mockRejectedValueOnce(new ApiError(422, null, 'The end is before the start.'));
  await type(ends, '2026-11-01');
  await act(async () => ends.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
  expect(api.updateBoard).toHaveBeenCalledWith(1, { starts_on: '2026-12-01', ends_on: '2026-11-01' });
  expect(host.textContent).toContain('The end is before the start.');
  expect(ends.value).toBe('2026-11-01');
  api.updateBoard.mockResolvedValueOnce({ ...project, ends_on: '2026-12-20', updated_at: 'b' });
  await type(ends, '2026-12-20');
  await submit(ends);
  expect(api.updateBoard).toHaveBeenLastCalledWith(1, { starts_on: '2026-12-01', ends_on: '2026-12-20' });
  expect(onDone).toHaveBeenCalledTimes(1);
});

const DOCK: DockEntry[] = [
  { tool: 'message_board', title: 'Message Board', enabled: true },
  { tool: 'vault', title: 'Docs', enabled: false },
  { tool: 'chat', title: 'Chat', enabled: false },
];
const tools = (dock: DockEntry[], rev = 1) => (
  <ToolsEditor projectId={1} dock={dock} rev={rev} onSaved={() => {}} onClose={() => {}} />
);
const ticks = () => [...host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')];

it('Change tools opened again shows the dock as it is now, not as it was last saved', async () => {
  api.setDock.mockImplementation(async (_id: number, dock: DockEntry[]) => dock);
  await render(tools(DOCK));
  await act(async () => ticks()[2].click());
  expect(api.setDock).toHaveBeenLastCalledWith(1, [DOCK[0], DOCK[1], { ...DOCK[2], enabled: true }]);
  await act(async () => button('Close').click());
  await render(null);
  // Meanwhile the + tile turns Docs on.
  const now = [DOCK[0], { ...DOCK[1], enabled: true }, { ...DOCK[2], enabled: true }];
  await render(tools(now, 2));
  expect(ticks().map((t) => t.checked)).toEqual([true, true, true]);
  await act(async () => ticks()[0].click());
  expect(api.setDock).toHaveBeenLastCalledWith(1, [{ ...DOCK[0], enabled: false }, now[1], now[2]]);
});

it('a blank tool name keeps the saved one, and the other changes still save', async () => {
  api.setDock.mockImplementation(async (_id: number, dock: DockEntry[]) => dock);
  await render(tools(DOCK));
  const name = host.querySelector<HTMLInputElement>('[aria-label="Tool name"]')!;
  await type(name, '  ');
  await act(async () => ticks()[1].click());
  expect(api.setDock).toHaveBeenCalledWith(1, [DOCK[0], { ...DOCK[1], enabled: true }, DOCK[2]]);
  expect(name.value).toBe('Message Board');
});

it('a tool turned on while Change tools is open stays on when another is ticked', async () => {
  api.setDock.mockImplementation(async (_id: number, dock: DockEntry[]) => dock);
  await render(tools(DOCK));
  // A rename not saved yet, then the + tile turns Docs on and the page loads again.
  await type(host.querySelector<HTMLInputElement>('[aria-label="Tool name"]')!, 'News');
  await render(tools([DOCK[0], { ...DOCK[1], enabled: true }, DOCK[2]], 2));
  await act(async () => ticks()[2].click());
  expect(api.setDock).toHaveBeenLastCalledWith(1, [
    { ...DOCK[0], title: 'News' },
    { ...DOCK[1], enabled: true },
    { ...DOCK[2], enabled: true },
  ]);
  expect(ticks().map((t) => t.checked)).toEqual([true, true, true]);
});

it('a failed tools edit left behind is there to try again when Change tools opens again', async () => {
  api.setDock.mockRejectedValueOnce(new ApiError(422, null, 'Refused.'));
  await render(tools(DOCK));
  await act(async () => ticks()[2].click());
  // The page changes: the editor goes with its edit unsaved.
  await render(null);
  await act(() => new Promise((r) => setTimeout(r)));
  await render(tools(DOCK, 2));
  expect(ticks()[2].checked).toBe(true);
  api.setDock.mockImplementation(async (_id: number, dock: DockEntry[]) => dock);
  await act(async () => button('Try again').click());
  expect(api.setDock).toHaveBeenLastCalledWith(1, [DOCK[0], DOCK[1], { ...DOCK[2], enabled: true }]);
});

it('a tool turned on and saved can be turned off again, and a move put back, while Change tools stays open', async () => {
  api.setDock.mockImplementation(async (_id: number, dock: DockEntry[]) => dock);
  await render(tools(DOCK));
  await act(async () => ticks()[2].click());
  expect(api.setDock).toHaveBeenLastCalledWith(1, [DOCK[0], DOCK[1], { ...DOCK[2], enabled: true }]);
  await act(async () => ticks()[2].click());
  expect(api.setDock).toHaveBeenLastCalledWith(1, DOCK);
  expect(ticks()[2].checked).toBe(false);
  await act(async () => host.querySelectorAll<HTMLButtonElement>('[aria-label="Move up"]')[2].click());
  expect(api.setDock).toHaveBeenLastCalledWith(1, [DOCK[0], DOCK[2], DOCK[1]]);
  await act(async () => host.querySelectorAll<HTMLButtonElement>('[aria-label="Move down"]')[1].click());
  expect(api.setDock).toHaveBeenLastCalledWith(1, DOCK);
});
