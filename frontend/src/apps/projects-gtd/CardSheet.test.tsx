// @vitest-environment jsdom
//
// The card sheet's write queue: a tap that lands while a notes save is out runs after
// it; a failed save drops what is queued behind it; and a queued move that comes back
// with an AI's edit shows that edit, so the next blur does not overwrite it.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../core/api/client';
import { resetDrafts } from '../../shared/autosave/useDraft';
import type { Board, Card, Item, Person } from './types';

const api = vi.hoisted(() => ({
  updateCard: vi.fn(),
  moveCard: vi.fn(),
  // The card's comments and boosts (CardThread): an empty discussion.
  cardThread: vi.fn(
    async (): Promise<{
      comments: Item[];
      subtasks: Partial<Item>[];
      checklists: Partial<Item>[];
      boosts: [];
    }> => ({ comments: [], subtasks: [], checklists: [], boosts: [] }),
  ),
  boostCard: vi.fn(),
  boostItem: vi.fn(),
  commentOnCard: vi.fn(),
  removeBoost: vi.fn(),
  completeItem: vi.fn(),
  createItem: vi.fn(),
  createCard: vi.fn(),
  updateItem: vi.fn(),
  getItem: vi.fn(),
}));
vi.mock('./api', () => api);
const team = [
  { id: 1, kind: 'me', name: 'Will' },
  { id: 2, kind: 'person', name: 'Sam' },
];
const peopleState = vi.hoisted(() => ({ people: [] as unknown[], reload: vi.fn() }));
vi.mock('./ProjectsShell', () => ({ usePeople: () => peopleState }));

import { CardSheet } from './CardSheet';
import { CardTableView } from './CardTableView';

const CARD: Card = {
  id: 1,
  board_id: 1,
  board_name: 'B',
  column_id: 1,
  column_name: 'To do',
  title: 'T',
  notes: 'A',
  due_date: null,
  position: 0,
  status: 'active',
  source: 'ui',
  source_client: null,
  version: 1,
  created_at: '2026-10-12T00:00:00Z',
  updated_at: '2026-10-12T00:00:00Z',
};
const BOARD: Board = {
  id: 1,
  name: 'B',
  notes: '',
  status: 'active',
  updated_at: '',
  archived_cards: 0,
  columns: [
    { id: 1, board_id: 1, name: 'To do', position: 0, done: false, cards: [CARD] },
    { id: 2, board_id: 1, name: 'Done', position: 1, done: true, cards: [] },
  ],
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let onClose: ReturnType<typeof vi.fn<() => void>>;

beforeEach(async () => {
  peopleState.people = team;
  peopleState.reload.mockReset();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  api.updateCard.mockReset();
  api.moveCard.mockReset();
  onClose = vi.fn<() => void>();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<CardSheet card={CARD} board={BOARD} onClose={onClose} reload={async () => null} />);
  });
});

afterEach(() => {
  resetDrafts();
  act(() => root.unmount());
  host.remove();
});

const notes = () => host.querySelector('textarea')!;
const button = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === name)!;

/** Type into the notes and leave them: the blur queues the save. */
async function editNotes(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(notes(), text);
    notes().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    notes().dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  });
}

describe('CardSheet write queue', () => {
  it('runs a Move tapped while a notes save is out, after the save', async () => {
    let finish!: (c: Card) => void;
    api.updateCard.mockReturnValueOnce(
      new Promise<Card>((r) => {
        finish = r;
      }),
    );
    api.moveCard.mockResolvedValueOnce({ ...CARD, notes: 'B', version: 3, column_id: 2, column_name: 'Done' });
    await editNotes('B');
    expect(button('Done').disabled).toBe(false);
    await act(async () => {
      button('Done').click();
    });
    expect(api.moveCard).not.toHaveBeenCalled();
    await act(async () => {
      finish({ ...CARD, notes: 'B', version: 2 });
    });
    expect(api.updateCard).toHaveBeenCalledWith(1, { notes: 'B', version: 1 });
    expect(api.moveCard).toHaveBeenCalledWith(1, 2, undefined, undefined, 2);
  });

  it('drops an Archive queued behind a failed save, and keeps the sheet open', async () => {
    let fail!: (e: Error) => void;
    api.updateCard.mockReturnValueOnce(
      new Promise<Card>((_, reject) => {
        fail = reject;
      }),
    );
    await editNotes('B');
    await act(async () => {
      button('Archive card').click();
    });
    await act(async () => {
      fail(new ApiError(422, null, 'Notes are too long.'));
    });
    expect(api.updateCard).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(notes().value).toBe('B');
  });

  it('shows an AI edit a queued move returns, so the next blur saves nothing', async () => {
    let finish!: (c: Card) => void;
    api.updateCard.mockReturnValueOnce(
      new Promise<Card>((r) => {
        finish = r;
      }),
    );
    api.moveCard.mockResolvedValueOnce({ ...CARD, notes: 'C from the AI', version: 3, column_id: 2 });
    await editNotes('B');
    await act(async () => {
      button('Done').click();
    });
    await act(async () => {
      finish({ ...CARD, notes: 'B', version: 2 });
    });
    expect(notes().value).toBe('C from the AI');
    await act(async () => {
      notes().dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(api.updateCard).toHaveBeenCalledTimes(1);
  });
});

describe('CardSheet saving as it goes', () => {
  const typeNotes = (text: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(notes(), text);
      notes().dispatchEvent(new Event('input', { bubbles: true }));
    });

  it('saves the notes after a pause in typing', async () => {
    api.updateCard.mockResolvedValueOnce({ ...CARD, notes: 'B', version: 2 });
    await typeNotes('B');
    expect(api.updateCard).not.toHaveBeenCalled();
    await act(() => new Promise((r) => setTimeout(r, 1700)));
    expect(api.updateCard).toHaveBeenCalledWith(1, { notes: 'B', version: 1 });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Escape saves what is typed and closes; a refused save keeps the sheet open', async () => {
    api.updateCard.mockRejectedValueOnce(new ApiError(422, null, 'Notes are too long.'));
    await typeNotes('B');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(api.updateCard).toHaveBeenCalledWith(1, { notes: 'B', version: 1 });
    expect(onClose).not.toHaveBeenCalled();
    expect(notes().value).toBe('B');
    api.updateCard.mockResolvedValueOnce({ ...CARD, notes: 'Bee', version: 2 });
    await typeNotes('Bee');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(api.updateCard).toHaveBeenLastCalledWith(1, { notes: 'Bee', version: 1 });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('CardSheet subtasks', () => {
  it('makes a subtask a card just below, with its people and date, and archives the subtask', async () => {
    const step = {
      id: 5,
      type: 'step' as const,
      title: 'Order grout',
      completed: false,
      due_on: '2026-11-02',
      assignees: [{ id: 2, name: 'Claude', kind: 'ai' as const, color: '' }],
    };
    api.cardThread.mockResolvedValue({ comments: [], subtasks: [step], checklists: [], boosts: [] });
    api.createCard.mockResolvedValue({ ...CARD, id: 9 });
    api.updateCard.mockResolvedValue({ ...CARD, id: 9 });
    api.updateItem.mockResolvedValue({});
    const second = { ...CARD, id: 2, title: 'U' };
    const board = { ...BOARD, columns: [{ ...BOARD.columns[0], cards: [CARD, second] }, BOARD.columns[1]] };
    act(() => root.unmount()); // the sheet keeps the card it opened with: open this one fresh
    root = createRoot(host);
    await act(async () => {
      root.render(<CardSheet card={second} board={board} onClose={onClose} reload={async () => null} />);
    });
    expect(host.querySelector('[aria-label="0 of 1 subtasks done"]')).not.toBeNull();
    const make = host.querySelector<HTMLButtonElement>('button[aria-label=\'Make "Order grout" a card\']')!;
    expect(make.classList.contains('hidden')).toBe(false);
    await act(async () => {
      make.click();
    });
    expect(api.createCard).toHaveBeenCalledWith(1, 1, 'Order grout', 2); // below card 2, the second
    expect(api.updateCard).toHaveBeenCalledWith(9, { due_date: '2026-11-02', assignee_ids: [2] });
    expect(api.updateItem).toHaveBeenCalledWith(5, { status: 'archived' });
  });

  it("keeps a held card's new card On Hold, and offers nothing on an archived card", async () => {
    const step = { id: 6, type: 'step' as const, title: 'Seal', completed: false, due_on: null, assignees: [] };
    api.cardThread.mockResolvedValue({ comments: [], subtasks: [step], checklists: [], boosts: [] });
    api.createCard.mockResolvedValue({ ...CARD, id: 10 });
    api.updateCard.mockReset().mockResolvedValue({ ...CARD, id: 10 });
    const open = async (card: Card) => {
      act(() => root.unmount());
      root = createRoot(host);
      await act(async () => {
        root.render(<CardSheet card={card} board={BOARD} onClose={onClose} reload={async () => null} />);
      });
    };
    await open({ ...CARD, id: 3, on_hold: true });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label=\'Make "Seal" a card\']')!.click();
    });
    expect(api.updateCard).toHaveBeenCalledWith(10, { on_hold: true });
    await open({ ...CARD, id: 4, status: 'archived' });
    expect(host.querySelector('button[aria-label=\'Make "Seal" a card\']')).toBeNull();
  });
});

describe('CardSheet named checklists', () => {
  const flat = { id: 23, title: 'Flat task', parent_id: null, completed: false, version: 7, assignees: [] };
  const pat: Person = { id: 5, name: 'Pat', kind: 'person', color: '', status: 'archived' };
  const openThread = async (reload: () => Promise<null> = async () => null, primeAssignees: Person[] = [pat]) => {
    const checklist = { id: 20, title: 'Preparation', version: 3 };
    const subtasks: Partial<Item>[] = [
      { id: 21, title: 'Sand', version: 1, assignees: [], parent_id: 20, completed: true },
      {
        id: 22,
        title: 'Prime',
        version: 2,
        due_on: '2026-11-02',
        assignees: primeAssignees,
        parent_id: 20,
        completed: false,
      },
      flat,
    ];
    api.cardThread.mockResolvedValue({ comments: [], boosts: [], checklists: [checklist], subtasks });
    api.createItem.mockReset().mockResolvedValue({});
    // The server's answer: the item with the fields written, one version on.
    const known = new Map<number, Partial<Item>>([checklist, ...subtasks].map((i) => [i.id!, i]));
    api.updateItem.mockReset().mockImplementation(async (id: number, fields: Record<string, unknown>) => {
      const { assignee_ids, ...rest } = fields as { assignee_ids?: (number | 'me')[] };
      const was = known.get(id) ?? { id };
      const next = {
        ...was,
        ...rest,
        version: (was.version ?? 0) + 1,
        ...(assignee_ids && {
          assignees: assignee_ids.map((p) => (p === 'me' ? team[0] : { id: p, kind: 'person', name: `#${p}` })),
        }),
      } as Partial<Item>;
      known.set(id, next);
      return next;
    });
    api.getItem.mockReset();
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => {
      root.render(<CardSheet card={CARD} board={BOARD} onClose={onClose} reload={reload} />);
    });
  };
  const type = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const submit = async (input: HTMLInputElement) => {
    await act(async () => {
      input.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
  };

  const editStep = async (name: string) => {
    const edit = host.querySelector<HTMLButtonElement>(`[aria-label='Edit "${name}"']`)!;
    expect(edit.classList.contains('hidden')).toBe(false);
    await act(async () => edit.click());
    return host.querySelector<HTMLInputElement>('[aria-label="Subtask title"]')!;
  };
  const action = async (name: string) => {
    const form = host.querySelector('[aria-label="Subtask title"]')!.closest('form')!;
    await act(async () => [...form.querySelectorAll('button')].find((b) => b.textContent === name)!.click());
  };

  it('renames a named checklist step without resubmitting an archived assignee', async () => {
    const reload = vi.fn(async () => null);
    await openThread(reload);
    const row = host.querySelector('[aria-label="Subtask Prime"]')!.closest('li')!;
    expect(row.textContent).toContain('Pat');
    expect(row.textContent).toContain('Mon, Nov 2');
    const title = await editStep('Prime');
    await type(title, 'Prime door');
    api.cardThread.mockClear();
    await action('Close');
    expect(api.updateItem).toHaveBeenCalledTimes(1);
    expect(api.updateItem).toHaveBeenCalledWith(22, { title: 'Prime door', version: 2 });
    expect(api.cardThread).toHaveBeenCalledWith(1);
    expect(reload).not.toHaveBeenCalled();
    expect(host.querySelector('[aria-label="Subtask title"]')).toBeNull();
  });

  it('saves people at once and the due date on Close, each on the version before it', async () => {
    await openThread();
    const form = (await editStep('Flat task')).closest('form')!;
    for (const input of form.querySelectorAll<HTMLInputElement>('input[type=checkbox]'))
      await act(async () => input.click());
    await type(form.querySelector<HTMLInputElement>('[aria-label="Due date"]')!, '2026-11-05');
    await action('Close');
    expect(api.updateItem.mock.calls).toEqual([
      [23, { assignee_ids: ['me'], version: 7 }],
      [23, { assignee_ids: ['me', 2], version: 8 }],
      [23, { due_on: '2026-11-05', version: 9 }],
    ]);
  });

  it('drops an archived assignee when someone else is ticked', async () => {
    await openThread();
    const form = (await editStep('Prime')).closest('form')!;
    const sam = [...form.querySelectorAll('label')].find((l) => l.textContent === 'Sam')!.querySelector('input')!;
    await act(async () => sam.click());
    expect(api.updateItem).toHaveBeenCalledWith(22, { assignee_ids: [2], version: 2 });
  });

  it('offers Me when only AI tools are listed', async () => {
    peopleState.people = [{ id: 9, kind: 'ai', name: 'Claude' }];
    await openThread();
    const form = (await editStep('Flat task')).closest('form')!;
    const names = [...form.querySelectorAll('label')].map((l) => l.textContent);
    expect(names).toEqual(['Claude', 'Me', 'Due date']);
    const me = [...form.querySelectorAll('label')].find((l) => l.textContent === 'Me')!.querySelector('input')!;
    await act(async () => me.click());
    expect(api.updateItem).toHaveBeenCalledWith(23, { assignee_ids: ['me'], version: 7 });
  });

  it('saves the people put back as they were when the form opened', async () => {
    await openThread();
    let form = (await editStep('Flat task')).closest('form')!;
    const box = (name: string) =>
      [...form.querySelectorAll('label')].find((l) => l.textContent === name)!.querySelector('input')!;
    await act(async () => box('Will').click());
    await act(async () => box('Will').click());
    expect(api.updateItem.mock.calls).toEqual([
      [23, { assignee_ids: ['me'], version: 7 }],
      [23, { assignee_ids: [], version: 8 }],
    ]);
    await action('Close');
    // With an archived person on the step: Sam on (Pat dropped), then Sam off again.
    api.updateItem.mockClear();
    form = (await editStep('Prime')).closest('form')!;
    await act(async () => box('Sam').click());
    await act(async () => box('Sam').click());
    expect(api.updateItem.mock.calls).toEqual([
      [22, { assignee_ids: [2], version: 2 }],
      [22, { assignee_ids: [], version: 3 }],
    ]);
  });

  it('keeps an active assignee the cached people list does not have yet', async () => {
    await openThread(undefined, [{ id: 7, name: 'Lee', kind: 'person', color: '', status: 'active' }, pat]);
    const form = (await editStep('Prime')).closest('form')!;
    const sam = [...form.querySelectorAll('label')].find((l) => l.textContent === 'Sam')!.querySelector('input')!;
    await act(async () => sam.click());
    expect(api.updateItem).toHaveBeenCalledWith(22, { assignee_ids: [7, 2], version: 2 });
  });

  it('clears an archived assignee and the due date', async () => {
    await openThread();
    const form = (await editStep('Prime')).closest('form')!;
    const box = [...form.querySelectorAll('label')].find((l) => l.textContent === 'Pat')!.querySelector('input')!;
    expect(box.checked).toBe(true);
    await act(async () => box.click());
    await type(form.querySelector<HTMLInputElement>('[aria-label="Due date"]')!, '');
    await action('Close');
    expect(api.updateItem.mock.calls).toEqual([
      [22, { assignee_ids: [], version: 2 }],
      [22, { due_on: null, version: 3 }],
    ]);
  });

  it('keeps a failed edit open with its text, and Close without saving puts it back', async () => {
    await openThread();
    const title = await editStep('Prime');
    await type(title, 'First coat');
    api.updateItem.mockRejectedValueOnce(new ApiError(422, null, 'Too long.'));
    await action('Close');
    expect(title.closest('form')!.querySelector('[aria-live]')?.textContent).toContain('Too long.');
    expect(title.value).toBe('First coat');
    await action('Close without saving');
    expect(host.querySelector('[aria-label="Subtask title"]')).toBeNull();
    expect((await editStep('Prime')).value).toBe('Prime');
    expect(api.updateItem).toHaveBeenCalledTimes(1);
  });

  it('never sends a blank title, and the subtask keeps its name', async () => {
    await openThread();
    const title = await editStep('Prime');
    await type(title, '  ');
    await act(async () => title.blur());
    await action('Close');
    expect(host.querySelector('[aria-label="Subtask title"]')).toBeNull();
    expect(api.updateItem).not.toHaveBeenCalled();
    expect((await editStep('Prime')).value).toBe('Prime');
  });

  it('shows a person a reload brought in that the cached people list does not have', async () => {
    await openThread();
    const title = await editStep('Flat task');
    await type(title, 'My edit');
    const lee: Person = { id: 7, name: 'Lee', kind: 'person', color: '', status: 'active' };
    api.updateItem.mockRejectedValueOnce(new ApiError(409, null, 'Conflict'));
    api.getItem.mockResolvedValueOnce({ recording: { ...flat, version: 8, assignees: [lee] } });
    api.updateItem.mockResolvedValueOnce({ ...flat, title: 'My edit', version: 9, assignees: [lee] });
    await act(async () => title.blur());
    const box = [...title.closest('form')!.querySelectorAll('label')].find((l) => l.textContent === 'Lee');
    expect(box?.querySelector('input')?.checked).toBe(true);
  });

  it('archives without confirmation and refreshes the board and thread', async () => {
    const reload = vi.fn(async () => null);
    await openThread(reload);
    await editStep('Prime');
    api.cardThread.mockResolvedValueOnce({ comments: [], boosts: [], checklists: [], subtasks: [] });
    await action('Archive');
    expect(api.updateItem).toHaveBeenCalledWith(22, { status: 'archived', version: 2 });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain('Prime');
  });

  it('saves an open step first when another is checked off, on the version it opened at', async () => {
    const reload = vi.fn(async () => null);
    await openThread(reload);
    const title = await editStep('Flat task');
    await type(title, 'My edit');
    api.completeItem.mockResolvedValueOnce({});
    await act(async () => host.querySelector<HTMLInputElement>('[aria-label="Subtask Prime"]')!.click());
    expect(api.updateItem).toHaveBeenCalledWith(23, { title: 'My edit', version: 7 });
    expect(api.completeItem).toHaveBeenCalledWith(22, true);
    expect(api.updateItem.mock.invocationCallOrder[0]).toBeLessThan(api.completeItem.mock.invocationCallOrder[0]);
  });

  it('does not check off a step while an edit on the card cannot be saved', async () => {
    await openThread();
    const title = await editStep('Flat task');
    await type(title, 'My edit');
    api.updateItem.mockRejectedValueOnce(new ApiError(422, null, 'Too long.'));
    await action('Close');
    api.completeItem.mockClear();
    await act(async () => host.querySelector<HTMLInputElement>('[aria-label="Subtask Prime"]')?.click());
    expect(api.completeItem).not.toHaveBeenCalled();
    expect(host.textContent).toContain('an edit on this card isn’t saved yet');
  });

  it('keeps a step open on a clash, with its text, and Keep mine sends it on the latest', async () => {
    await openThread();
    const title = await editStep('Flat task');
    await type(title, 'My edit');
    api.updateItem.mockRejectedValueOnce(new ApiError(409, null, 'Conflict'));
    api.getItem.mockResolvedValueOnce({ recording: { ...flat, title: 'Latest', version: 8 } });
    await action('Close');
    expect(api.getItem).toHaveBeenCalledWith(23);
    expect(title.value).toBe('My edit');
    expect(host.querySelector('[role=alert]')?.textContent).toContain('Your text is still here');
    await act(async () => button('Keep mine').click());
    expect(api.updateItem).toHaveBeenLastCalledWith(23, { title: 'My edit', version: 8 });
  });

  it('refuses a stale step archive, keeps the form and says so, even if the step is gone', async () => {
    await openThread();
    await editStep('Flat task');
    api.updateItem.mockRejectedValueOnce(new ApiError(409, null, 'Conflict'));
    api.getItem.mockRejectedValueOnce(new ApiError(404, null, 'Not found'));
    await action('Archive');
    expect(api.updateItem).toHaveBeenCalledWith(23, { status: 'archived', version: 7 });
    expect(host.querySelector('[aria-label="Subtask title"]')).not.toBeNull();
    expect(host.querySelector('[aria-live]')?.textContent).toContain('It changed somewhere else');
  });

  it('Close keeps the sheet open while a subtask edit cannot be saved', async () => {
    await openThread();
    await type(await editStep('Flat task'), 'My edit');
    api.updateItem.mockRejectedValueOnce(new ApiError(422, null, 'Too long.'));
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
    expect(api.updateItem).toHaveBeenCalledWith(23, { title: 'My edit', version: 7 });
    expect(onClose).not.toHaveBeenCalled();
    expect(host.textContent).toContain('A subtask or checklist edit isn’t saved yet');
  });

  it('the table does not complete a card whose subtask edit was left unsaved', async () => {
    await openThread();
    await type(await editStep('Flat task'), 'My edit');
    api.updateItem.mockRejectedValueOnce(new ApiError(422, null, 'Too long.'));
    // The sheet goes without its Close (the page changed): the failed edit is left behind.
    act(() => root.unmount());
    await act(() => new Promise((r) => setTimeout(r)));
    root = createRoot(host);
    const setError = vi.fn();
    await act(async () =>
      root.render(
        <CardTableView
          board={BOARD}
          cards={[CARD]}
          today="2026-12-21"
          onOpen={() => {}}
          reload={async () => null}
          setError={setError}
        />,
      ),
    );
    await act(async () => host.querySelector<HTMLInputElement>('[aria-label="Done: T"]')!.click());
    expect(api.updateCard).not.toHaveBeenCalled();
    expect(setError).toHaveBeenCalledWith(expect.stringContaining('isn’t saved yet'));
  });

  it('takes in a person assigned meanwhile, and the next pick keeps them', async () => {
    await openThread();
    const title = await editStep('Flat task');
    const form = title.closest('form')!;
    const box = (name: string) =>
      [...form.querySelectorAll('label')].find((l) => l.textContent === name)!.querySelector('input')!;
    await type(title, 'My edit');
    // The title's save meets Sam, assigned somewhere else: the reload shows him, and it goes again.
    api.updateItem.mockRejectedValueOnce(new ApiError(409, null, 'Conflict'));
    api.getItem.mockResolvedValueOnce({ recording: { ...flat, version: 8, assignees: [team[1]] } });
    api.updateItem.mockResolvedValueOnce({ ...flat, title: 'My edit', version: 9, assignees: [team[1]] });
    await act(async () => title.blur());
    expect(box('Sam').checked).toBe(true);
    await act(async () => box('Will').click());
    expect(api.updateItem.mock.calls).toEqual([
      [23, { title: 'My edit', version: 7 }],
      [23, { title: 'My edit', version: 8 }],
      [23, { assignee_ids: [2, 'me'], version: 9 }],
    ]);
  });

  it.each(['Close', 'Archive'])('%s names the version the step opened at, after a refresh', async (name) => {
    await openThread();
    const title = await editStep('Flat task');
    if (name === 'Close') await type(title, 'My edit');
    // Adding a subtask refreshes the thread, with the step at version 8 (an agent's edit).
    api.cardThread.mockResolvedValueOnce({
      comments: [],
      boosts: [],
      checklists: [],
      subtasks: [{ ...flat, title: 'Latest', version: 8 }],
    });
    const add = host.querySelector<HTMLInputElement>('section[aria-label="Subtasks"] [aria-label="New subtask"]')!;
    await type(add, 'Wash');
    await submit(add);
    expect(host.querySelector('section[aria-label="Preparation"]')).toBeNull();
    api.updateItem.mockClear();
    await action(name);
    expect(api.updateItem.mock.calls[0]).toEqual([
      23,
      name === 'Close' ? { title: 'My edit', version: 7 } : { status: 'archived', version: 7 },
    ]);
  });

  it('Use theirs, then Close, shows their subtask in the row', async () => {
    await openThread();
    const title = await editStep('Flat task');
    await type(title, 'My edit');
    api.updateItem.mockRejectedValueOnce(new ApiError(409, null, 'Conflict'));
    api.getItem.mockResolvedValueOnce({ recording: { ...flat, title: 'Latest', version: 8 } });
    await action('Close');
    expect(title.value).toBe('My edit');
    api.cardThread.mockResolvedValueOnce({
      comments: [],
      boosts: [],
      checklists: [],
      subtasks: [{ ...flat, title: 'Latest', version: 8 }],
    });
    await act(async () => button('Use theirs').click());
    await action('Close');
    expect(host.querySelector('[aria-label="Subtask title"]')).toBeNull();
    expect(host.querySelector('[aria-label="Subtask Latest"]')).not.toBeNull();
  });

  it('a refused new label stays in its box, and the next one is sent without it', async () => {
    const box = host.querySelector<HTMLInputElement>('[aria-label="New label"]')!;
    api.updateCard.mockRejectedValueOnce(new ApiError(422, null, 'Label not found: 99'));
    await type(box, '99');
    await submit(box);
    expect(api.updateCard).toHaveBeenCalledWith(1, { labels: ['99'], version: 1 });
    expect(box.value).toBe('99');
    api.updateCard.mockResolvedValueOnce({ ...CARD, labels: [{ id: 3, name: 'Urgent', color: 'red' }], version: 2 });
    await type(box, 'Urgent');
    await submit(box);
    expect(api.updateCard).toHaveBeenLastCalledWith(1, { labels: ['Urgent'], version: 1 });
    expect(box.value).toBe('');
  });

  it('a refused new label follows its box: corrected it is what Close sends, emptied it is dropped', async () => {
    const box = host.querySelector<HTMLInputElement>('[aria-label="New label"]')!;
    api.updateCard.mockRejectedValueOnce(new ApiError(422, null, 'Label not found: 99'));
    await type(box, '99');
    await submit(box);
    api.updateCard.mockResolvedValueOnce({ ...CARD, labels: [{ id: 3, name: 'Urgent', color: 'red' }], version: 2 });
    await type(box, 'Urgent ');
    await act(async () => button('Close').click());
    expect(api.updateCard).toHaveBeenLastCalledWith(1, { labels: ['Urgent'], version: 1 });
    expect(onClose).toHaveBeenCalledTimes(1);
    // Emptied instead: nothing more is sent, and Close closes.
    resetDrafts();
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => {
      root.render(<CardSheet card={CARD} board={BOARD} onClose={onClose} reload={async () => null} />);
    });
    const again = host.querySelector<HTMLInputElement>('[aria-label="New label"]')!;
    api.updateCard.mockReset().mockRejectedValueOnce(new ApiError(422, null, 'Label not found: 99'));
    await type(again, '99');
    await submit(again);
    await type(again, '');
    await act(async () => button('Close').click());
    expect(api.updateCard).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('a refused new label left behind is back in its box when the card opens again', async () => {
    api.updateCard.mockRejectedValueOnce(new ApiError(422, null, 'Label not found: 99'));
    const box = host.querySelector<HTMLInputElement>('[aria-label="New label"]')!;
    await type(box, '99');
    await submit(box);
    act(() => root.unmount());
    await act(() => new Promise((r) => setTimeout(r)));
    root = createRoot(host);
    await act(async () => {
      root.render(<CardSheet card={CARD} board={BOARD} onClose={onClose} reload={async () => null} />);
    });
    expect(host.querySelector<HTMLInputElement>('[aria-label="New label"]')!.value).toBe('99');
  });

  it('a label picked while a new one is being made does not drop the new one', async () => {
    const board = { ...BOARD, labels: [{ id: 7, name: 'Blue', color: 'blue' }] };
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => {
      root.render(<CardSheet card={CARD} board={board} onClose={onClose} reload={async () => null} />);
    });
    let made!: (c: Card) => void;
    api.updateCard.mockReturnValueOnce(new Promise<Card>((r) => (made = r)));
    const box = host.querySelector<HTMLInputElement>('[aria-label="New label"]')!;
    await type(box, 'Late');
    await submit(box);
    await act(async () => button('Blue').click());
    await act(async () => made({ ...CARD, labels: [{ id: 8, name: 'Late', color: 'green' }], version: 2 }));
    expect(api.updateCard.mock.calls).toEqual([[1, { labels: ['Late'], version: 1 }]]);
    api.updateCard.mockResolvedValueOnce({ ...CARD, version: 3 });
    await act(async () => button('Blue').click());
    expect(api.updateCard).toHaveBeenLastCalledWith(1, { labels: [8, 7], version: 2 });
  });

  it('the table completes a card on the version its own edit just saved', async () => {
    let saved!: (c: Card) => void;
    api.updateCard.mockReturnValueOnce(new Promise<Card>((r) => (saved = r)));
    await editNotes('B');
    // The sheet goes (the page changed) with the notes still on their way.
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () =>
      root.render(
        <CardTableView
          board={BOARD}
          cards={[CARD]}
          today="2026-12-21"
          onOpen={() => {}}
          reload={async () => null}
          setError={() => {}}
        />,
      ),
    );
    api.updateCard.mockResolvedValueOnce({ ...CARD, notes: 'B', completed: true, version: 3 });
    await act(async () => host.querySelector<HTMLInputElement>('[aria-label="Done: T"]')!.click());
    await act(async () => saved({ ...CARD, notes: 'B', version: 2 }));
    expect(api.updateCard.mock.calls).toEqual([
      [1, { notes: 'B', version: 1 }],
      [1, { completed: true, version: 2 }],
    ]);
  });

  it('groups named and flat steps with separate progress, and hides checked steps across lists', async () => {
    await openThread();
    const named = host.querySelector('section[aria-label="Preparation"]')!;
    const flat = host.querySelector('section[aria-label="Subtasks"]')!;
    expect(named.textContent).toContain('Preparation');
    expect(named.querySelector('[aria-label="1 of 2 subtasks done"]')).not.toBeNull();
    expect(named.textContent).toContain('Sand');
    expect(named.textContent).not.toContain('Flat task');
    expect(flat.querySelector('[aria-label="0 of 1 subtasks done"]')).not.toBeNull();
    expect(flat.textContent).toContain('Flat task');
    await act(async () => button('Hide checked items').click());
    expect(named.querySelector('[aria-label="Subtask Sand"]')).toBeNull();
    expect(named.querySelector('[aria-label="Subtask Prime"]')).not.toBeNull();
    await act(async () => button('Show checked items (1)').click());
  });

  it('creates a checklist on the card, and adds steps to its parent', async () => {
    const reload = vi.fn(async () => null);
    await openThread(reload);
    await act(async () => button('Add checklist').click());
    const name = host.querySelector<HTMLInputElement>('[aria-label="New checklist name"]')!;
    expect(name.value).toBe('Checklist');
    await type(name, 'Finish');
    await submit(name);
    expect(api.createItem).toHaveBeenCalledWith(1, 'checklist', { title: 'Finish' }, { card_id: 1 });
    const input = host.querySelector<HTMLInputElement>(
      'section[aria-label="Preparation"] [aria-label="New subtask in Preparation"]',
    )!;
    await type(input, 'Wash');
    await submit(input);
    expect(api.createItem).toHaveBeenCalledWith(1, 'step', { title: 'Wash' }, { parent_id: 20 });
    expect(reload).toHaveBeenCalledTimes(1);
    const flat = host.querySelector<HTMLInputElement>('section[aria-label="Subtasks"] [aria-label="New subtask"]')!;
    await type(flat, 'Flat addition');
    await submit(flat);
    expect(api.createItem).toHaveBeenCalledWith(1, 'step', { title: 'Flat addition' }, { card_id: 1 });
    expect(reload).toHaveBeenCalledTimes(2);
    api.completeItem.mockResolvedValueOnce({});
    await act(async () => host.querySelector<HTMLInputElement>('[aria-label="Subtask Prime"]')!.click());
    expect(api.completeItem).toHaveBeenCalledWith(22, true);
    expect(reload).toHaveBeenCalledTimes(3);
  });

  it('refreshes the badge when only part of a paste succeeds', async () => {
    const reload = vi.fn(async () => null);
    await openThread(reload);
    api.createItem.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('Failed'));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { getData: () => 'Wash\nDry' } });
    await act(async () => {
      host.querySelector('[aria-label="New subtask in Preparation"]')!.dispatchEvent(paste);
    });
    confirm.mockRestore();
    expect(api.createItem).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('renames inline and archives only after confirmation', async () => {
    await openThread();
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Rename Preparation"]')!.click());
    const name = host.querySelector<HTMLInputElement>('[aria-label="Checklist name"]')!;
    await type(name, 'Ready');
    await submit(name);
    expect(api.updateItem).toHaveBeenCalledWith(20, { title: 'Ready', version: 3 });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await act(async () => button('Archive').click());
    expect(api.updateItem).not.toHaveBeenCalledWith(20, { status: 'archived', version: 3 });
    confirm.mockReturnValue(true);
    await act(async () => button('Archive').click());
    expect(api.updateItem).toHaveBeenCalledWith(20, { status: 'archived', version: 3 });
    confirm.mockRestore();
  });

  it('shows failed checklist writes in the alert', async () => {
    await openThread();
    api.createItem.mockRejectedValueOnce(new Error('Failed'));
    await act(async () => button('Add checklist').click());
    await submit(host.querySelector<HTMLInputElement>('[aria-label="New checklist name"]')!);
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('keeps the rename open when saving fails, and reloads the board after an archive', async () => {
    const reload = vi.fn(async () => null);
    await openThread(reload);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Rename Preparation"]')!.click());
    api.updateItem.mockRejectedValueOnce(new ApiError(422, null, 'Failed'));
    const name = host.querySelector<HTMLInputElement>('[aria-label="Checklist name"]')!;
    await type(name, 'Ready');
    await submit(name);
    expect(host.querySelector<HTMLInputElement>('[aria-label="Checklist name"]')?.value).toBe('Ready');
    expect(host.querySelector('[aria-live]')?.textContent).toContain('Failed');
    reload.mockClear();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    await act(async () => button('Archive').click());
    expect(api.updateItem).toHaveBeenCalledWith(20, { status: 'archived', version: 3 });
    expect(reload).toHaveBeenCalled();
    confirm.mockRestore();
  });

  it('archiving a checklist whose rename failed lets the card act again', async () => {
    await openThread();
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Rename Preparation"]')!.click());
    api.updateItem.mockRejectedValueOnce(new ApiError(422, null, 'Failed'));
    const name = host.querySelector<HTMLInputElement>('[aria-label="Checklist name"]')!;
    await type(name, 'Ready');
    await submit(name);
    expect(host.querySelector('[aria-live]')?.textContent).toContain('Failed');
    api.cardThread.mockResolvedValueOnce({ comments: [], boosts: [], checklists: [], subtasks: [flat] });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    await act(async () => button('Archive').click());
    confirm.mockRestore();
    expect(host.querySelector('section[aria-label="Preparation"]')).toBeNull();
    api.moveCard.mockResolvedValueOnce({ ...CARD, column_id: 2, version: 2 });
    await act(async () => button('Done').click());
    expect(api.moveCard).toHaveBeenCalledWith(1, 2, undefined, undefined, 1);
  });

  it('archiving a checklist with a failed edit on a hidden subtask lets the card act again', async () => {
    await openThread();
    await type(await editStep('Sand'), 'Sand twice');
    api.updateItem.mockRejectedValueOnce(new ApiError(422, null, 'Failed'));
    await action('Close');
    // Hiding checked items takes the open form away; its failed edit stays behind.
    await act(async () => button('Hide checked items').click());
    expect(host.querySelector('[aria-label="Subtask title"]')).toBeNull();
    api.cardThread.mockResolvedValueOnce({ comments: [], boosts: [], checklists: [], subtasks: [flat] });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    await act(async () => button('Archive').click());
    confirm.mockRestore();
    localStorage.removeItem('bc-hide-checked');
    expect(api.updateItem).toHaveBeenLastCalledWith(20, { status: 'archived', version: 3 });
    api.moveCard.mockResolvedValueOnce({ ...CARD, column_id: 2, version: 2 });
    await act(async () => button('Done').click());
    expect(api.moveCard).toHaveBeenCalledWith(1, 2, undefined, undefined, 1);
  });

  it('keeps a stale rename open on a clash, and Use theirs shows the latest name', async () => {
    await openThread();
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Rename Preparation"]')!.click());
    api.updateItem.mockRejectedValueOnce(new ApiError(409, null, 'This changed since it was opened.'));
    api.getItem.mockResolvedValueOnce({ recording: { id: 20, title: 'Prep (AI)', version: 4 } });
    const name = host.querySelector<HTMLInputElement>('[aria-label="Checklist name"]')!;
    await type(name, 'Ready');
    await submit(name);
    expect(api.updateItem).toHaveBeenCalledWith(20, { title: 'Ready', version: 3 });
    expect(api.getItem).toHaveBeenCalledWith(20);
    expect(name.value).toBe('Ready');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Your text is still here');
    await act(async () => button('Use theirs').click());
    expect(host.querySelector('[aria-label="Checklist name"]')).toBeNull();
    expect(api.updateItem).toHaveBeenCalledTimes(1);
  });

  it('a rename keeps the version it was opened at through a refresh', async () => {
    await openThread();
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Rename Preparation"]')!.click());
    // An agent renames it meanwhile; ticking a subtask refreshes the thread at version 4.
    api.cardThread.mockResolvedValue({
      comments: [],
      boosts: [],
      checklists: [{ id: 20, title: 'Prep (AI)', version: 4 }],
      subtasks: [{ id: 22, title: 'Prime', version: 3, assignees: [], parent_id: 20, completed: false }],
    });
    api.completeItem.mockResolvedValueOnce({});
    await act(async () => host.querySelector<HTMLInputElement>('[aria-label="Subtask Prime"]')!.click());
    const name = host.querySelector<HTMLInputElement>('[aria-label="Checklist name"]')!;
    await type(name, 'Ready');
    await submit(name);
    expect(api.updateItem).toHaveBeenCalledWith(20, { title: 'Ready', version: 3 });
  });

  it('offers no new checklist or subtask on an archived card', async () => {
    await openThread();
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => {
      root.render(
        <CardSheet card={{ ...CARD, status: 'archived' }} board={BOARD} onClose={onClose} reload={async () => null} />,
      );
    });
    expect(host.querySelector('section[aria-label="Preparation"]')).not.toBeNull();
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'Add checklist')).toBe(false);
    expect(host.querySelector('li button[aria-label^="Edit "]')).toBeNull();
    expect(host.querySelector('li button[aria-label^="Make "]')).toBeNull();
    expect(host.querySelector('[aria-label="New subtask"]')).toBeNull();
    expect(host.querySelector('[aria-label="New subtask in Preparation"]')).toBeNull();
  });
});
