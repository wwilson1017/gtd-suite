// @vitest-environment jsdom
//
// The edit sheet saves as you go: text after a pause or on leaving, a pick at once, Status
// only on Close, Done at once. These pin the order of those writes and what each one sends,
// which nothing but a run can show: a status sent by a blur, a completion that races an
// unsaved edit, or a new project made twice would all type-check.
//
// createRoot + React 19 act, following TriageCard.test.tsx — no RTL.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

const { updateTodoMock } = vi.hoisted(() => ({ updateTodoMock: vi.fn() }));
vi.mock('../api', () => ({
  createTodo: vi.fn(),
  updateTodo: updateTodoMock,
  createProject: vi.fn(),
  updateProject: vi.fn(),
}));
vi.mock('../useTodoMeta', () => ({
  useListFilters: () => null,
  refreshMeta: () => Promise.resolve(),
}));

import { ApiError } from '../../../core/api/client';
import { TodoEditSheet } from './TodoEditSheet';
import { TriageCard } from './TriageCard';
import { saveTriageLayout } from '../triageLayout';
import { undoAll, undoOne } from '../hooks';
import { queueUndo, resetUndoQueue, takeAll } from '../undoQueue';
import type { Todo, TodoProject } from '../types';

const TODO: Todo = {
  id: 7,
  title: 'Call the plumber',
  notes: '',
  project_id: null,
  project_name: null,
  context: '@calls',
  tags: [],
  status: 'next_action',
  star: false,
  due_date: null,
  repeat: '',
  auto_star_on_due: false,
  source: 'web',
  created_at: '2026-08-06T12:00:00Z',
  updated_at: '2026-08-06T12:00:00Z',
  completed_at: null,
};

let container: HTMLDivElement;
let root: Root;
let onSaved: Mock<() => void>;
let onClose: Mock<() => void>;
/** The row as the server holds it, with every write on top. */
let stored: Todo;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  stored = TODO;
  updateTodoMock.mockReset().mockImplementation(async (_id: number, fields: Partial<Todo>) => {
    stored = { ...stored, ...fields };
    return stored;
  });
  onSaved = vi.fn();
  onClose = vi.fn();
  resetUndoQueue();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function sheet(todo: Partial<Todo> = {}, contexts = ['@calls']) {
  return (
    <TodoEditSheet todo={{ ...TODO, ...todo }} projects={[]} contexts={contexts} onClose={onClose} onSaved={onSaved} />
  );
}

function render(todo: Partial<Todo> = {}, contexts?: string[]) {
  stored = { ...TODO, ...todo };
  act(() => {
    root.render(sheet(todo, contexts));
  });
}

function setValue(el: HTMLSelectElement | HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set;
  act(() => {
    setter?.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}

/** Moves the focus off the field, as clicking elsewhere does. */
function leave(el: HTMLElement) {
  act(() => {
    el.focus();
    el.blur();
  });
}

const field = <T extends HTMLElement = HTMLInputElement>(id: string) => container.querySelector<T>(`#${id}`)!;
const button = (label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!;
const press = async (label: string) => {
  await act(async () => {
    button(label).click();
  });
};
const sent = () => updateTodoMock.mock.calls.map((c) => c[1] as Record<string, unknown>);

/** A write that answers only when told to. */
function deferred() {
  let land!: () => void;
  let refuse!: (e: unknown) => void;
  updateTodoMock.mockImplementationOnce(
    (_id: number, fields: Partial<Todo>) =>
      new Promise((resolve, reject) => {
        land = () => resolve((stored = { ...stored, ...fields }));
        refuse = reject;
      }),
  );
  return { land: () => act(async () => land()), refuse: (e: unknown) => act(async () => refuse(e)) };
}

describe('the edit sheet saves as you go', () => {
  it('sends nothing when opened and closed unchanged', async () => {
    // A write would reset the Waiting age and the weekly review's staleness.
    render();
    await press('Close');
    expect(updateTodoMock).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('never sends Status on a typing pause or a blur, only on Close', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    render();
    setValue(field<HTMLSelectElement>('tgtd-status'), 'waiting_for');
    setValue(field('tgtd-title'), 'Call the plumber back');
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    leave(field('tgtd-due'));
    await act(async () => {});
    expect(sent()).toEqual([{ title: 'Call the plumber back' }]);
    expect(container.textContent).toContain('Status changes when you close');

    await press('Close');
    expect(sent()).toEqual([{ title: 'Call the plumber back' }, { status: 'waiting_for' }]);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('holds Status on Try again before Close, and sends it on Try again after a refused Close', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    render();
    setValue(field<HTMLSelectElement>('tgtd-status'), 'waiting_for');
    setValue(field('tgtd-title'), 'Call the plumber back');
    // A pause save refused: Try again before Close still holds Status back.
    updateTodoMock.mockRejectedValueOnce(new ApiError(409, null, 'busy'));
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    await press('Try again');
    expect(sent()).toEqual([{ title: 'Call the plumber back' }, { title: 'Call the plumber back' }]);
  });

  it('sends the held Status on Try again after Close is refused, so the sheet can close', async () => {
    render();
    setValue(field<HTMLSelectElement>('tgtd-status'), 'waiting_for');
    updateTodoMock.mockRejectedValueOnce(new ApiError(409, null, 'busy'));
    await press('Close');
    expect(onClose).not.toHaveBeenCalled();
    await press('Try again');
    expect(sent()).toEqual([{ status: 'waiting_for' }, { status: 'waiting_for' }]);
    await press('Close');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('saves the other fields when the title is blank, and closes', async () => {
    render();
    setValue(field('tgtd-title'), '   ');
    setValue(field('tgtd-due'), '2026-09-01');
    await press('Close');
    expect(sent()).toEqual([{ due_date: '2026-09-01' }]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Enter, then leaving the box', 'enter'],
    ['Escape', 'escape'],
    ['the backdrop', 'backdrop'],
  ])('makes a new project once, on %s', async (_label, how) => {
    render();
    setValue(field<HTMLSelectElement>('tgtd-project'), '__new__');
    const name = container.querySelector<HTMLInputElement>('input[aria-label="New project name"]')!;
    setValue(name, 'Garage');
    await act(async () => {
      if (how === 'enter') {
        name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        name.focus();
        name.blur();
      } else if (how === 'escape') window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      else {
        const backdrop = container.firstElementChild!;
        backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      }
    });
    if (how === 'enter') await press('Close');
    expect(sent()).toEqual([{ project: 'Garage' }]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('Done', () => {
  it('sends an edit still on its way first, then the completion, in order', async () => {
    const slow = deferred();
    render();
    setValue(field('tgtd-due'), '2026-09-01');
    leave(field('tgtd-due'));
    await act(async () => {}); // the date write is out
    await press('Done ✓');
    expect(sent()).toEqual([{ due_date: '2026-09-01' }]);

    await slow.land();
    expect(sent()).toEqual([{ due_date: '2026-09-01' }, { status: 'done' }]);
    expect(takeAll().map((e) => e.restore)).toEqual([{ status: 'next_action' }]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('locks the form while the completion is on its way', async () => {
    const slow = deferred();
    render();
    await press('Done ✓');
    expect(container.querySelector('fieldset')!.disabled).toBe(true);
    expect(button('Close').disabled).toBe(true);
    await slow.land();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('locks the form for Status set to Done, then Close', async () => {
    const slow = deferred();
    render();
    setValue(field<HTMLSelectElement>('tgtd-status'), 'done');
    await press('Close');
    expect(container.querySelector('fieldset')!.disabled).toBe(true);
    await slow.land();
    expect(sent()).toEqual([{ status: 'done' }]);
    expect(takeAll()).toHaveLength(1); // the same Undo as the Done button
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('leaves the status alone when the completion is refused', async () => {
    updateTodoMock.mockRejectedValueOnce(new ApiError(400, null, 'cannot complete'));
    render();
    await press('Done ✓');
    expect(field<HTMLSelectElement>('tgtd-status').value).toBe('next_action');
    expect(container.textContent).toContain('cannot complete');
    expect(container.querySelector('fieldset')!.disabled).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(takeAll()).toEqual([]);
  });

  it.each([
    ['Escape', 'escape'],
    ['the backdrop', 'backdrop'],
  ])('keeps the sheet open on %s during Done, so a refusal is shown', async (_label, how) => {
    const slow = deferred();
    render();
    await press('Done ✓');
    await act(async () => {
      if (how === 'escape') window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      else container.firstElementChild!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    await slow.refuse(new ApiError(400, null, 'cannot complete'));
    expect(onClose).not.toHaveBeenCalled();
    expect(container.textContent).toContain('cannot complete');
  });

  it('completes nothing when an edit before it is refused (a date, or every 0 days)', async () => {
    updateTodoMock.mockImplementation(async (_id: number, fields: Partial<Todo>) => {
      if (fields.due_date || fields.repeat === 'every:0') throw new ApiError(400, null, 'refused');
      return (stored = { ...stored, ...fields });
    });
    render();
    setValue(field('tgtd-due'), '2026-09-01');
    await press('Done ✓');
    expect(sent()).toEqual([{ due_date: '2026-09-01' }]);

    render({ id: 8 });
    setValue(field<HTMLSelectElement>('tgtd-repeat'), 'every');
    await act(async () => {});
    setValue(container.querySelector<HTMLInputElement>('input[placeholder="N days"]')!, '0');
    await press('Done ✓');
    expect(sent().some((f) => f.status === 'done')).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('Undo and Back', () => {
  /** Undo clicked in the pill. Not awaited: it may wait its turn behind a slow save. */
  const undo = async (key: number) => {
    await act(async () => {
      void undoOne(key);
    });
    await act(async () => {});
  };
  const status = () => field<HTMLSelectElement>('tgtd-status').value;

  it('waits for a slow notes save, then the sheet shows the status Undo put back', async () => {
    const { key } = queueUndo(TODO); // completed from its row
    render({ status: 'done' });
    const slow = deferred();
    setValue(field<HTMLTextAreaElement>('tgtd-notes'), 'ask about the boiler');
    leave(field('tgtd-notes'));
    await act(async () => {}); // the notes write is out
    await undo(key);
    expect(sent()).toEqual([{ notes: 'ask about the boiler' }]); // Undo waits its turn

    await slow.land();
    await act(async () => {});
    expect(sent()).toEqual([{ notes: 'ask about the boiler' }, { status: 'next_action' }]);
    expect(status()).toBe('next_action');
    expect(button('Done ✓')).toBeTruthy();
  });

  it('Undo all reaches the open todo and the sheet shows it', async () => {
    queueUndo(TODO);
    queueUndo({ ...TODO, id: 9, title: 'Water the plants' });
    render({ status: 'done' });
    await act(async () => undoAll());
    expect(updateTodoMock.mock.calls.map((c) => c[0]).sort()).toEqual([7, 9]);
    expect(status()).toBe('next_action');
  });

  it('Back during a slow completion still offers Undo when it lands', async () => {
    const slow = deferred();
    render();
    await press('Done ✓');
    act(() => root.render(<></>));
    await slow.land();
    await act(async () => {});
    expect(sent()).toEqual([{ status: 'done' }]);
    expect(takeAll().map((e) => e.restore)).toEqual([{ status: 'next_action' }]);
  });

  it("Back after changing a filed todo's context withdraws the old Undo", async () => {
    queueUndo({ ...TODO, status: 'inbox', context: '' }, 'filed'); // filed from triage
    render({}, ['@calls', '@home']);
    setValue(field<HTMLSelectElement>('tgtd-context'), '1');
    act(() => root.render(<></>));
    await act(async () => {});
    expect(sent()).toEqual([{ context: '@home' }]);
    expect(takeAll()).toEqual([]);
  });

  it('Undo, then Done again, completes it again with a new Undo', async () => {
    const { key } = queueUndo(TODO);
    render({ status: 'done' });
    await undo(key);
    expect(status()).toBe('next_action');
    await press('Done ✓');
    expect(sent()).toEqual([{ status: 'next_action' }, { status: 'done' }]);
    expect(takeAll().map((e) => e.restore)).toEqual([{ status: 'next_action' }]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('offers Undo back to a context set on another device since the todo was opened', async () => {
    const inbox = { status: 'inbox', context: '' } as const;
    render(inbox);
    // Saved, though not spelled as the server gives it back.
    setValue(field('tgtd-tags'), 'red,blue');
    leave(field('tgtd-tags'));
    await act(async () => {});
    stored = { ...stored, context: '@home' };
    act(() => root.render(sheet({ ...stored, updated_at: '2026-08-06T12:05:00Z' }, ['@home'])));
    setValue(field('tgtd-title'), 'Call the plumber back'); // our own edit moves nothing
    leave(field('tgtd-title'));
    setValue(field<HTMLSelectElement>('tgtd-status'), 'next_action');
    await press('Close');
    expect(takeAll().map((e) => e.restore)).toEqual([{ status: 'inbox', context: '@home' }]);
  });

  it('Undo of a filing, then a new context and status, offers Undo back to the inbox', async () => {
    const { key } = queueUndo({ ...TODO, status: 'inbox', context: '' }, 'filed');
    render({}, ['@calls', '@home']);
    await undo(key);
    expect(status()).toBe('inbox');
    setValue(field<HTMLSelectElement>('tgtd-context'), '1');
    setValue(field<HTMLSelectElement>('tgtd-status'), 'waiting_for');
    await press('Close');
    expect(sent()).toEqual([{ status: 'inbox', context: '' }, { context: '@home' }, { status: 'waiting_for' }]);
    expect(takeAll().map((e) => [e.kind, e.restore])).toEqual([['filed', { status: 'inbox', context: '' }]]);
  });
});

describe('the triage card and the sheet share one draft', () => {
  const INBOX = { ...TODO, status: 'inbox' as const, context: '' };
  const onProcessed = vi.fn();
  const onChanged = vi.fn();
  const onEdit = vi.fn();
  const card = (todo: Todo) => (
    <TriageCard
      todo={todo}
      projects={[]}
      contexts={['@calls']}
      onProcessed={onProcessed}
      onChanged={onChanged}
      onEdit={onEdit}
    />
  );
  const notes = () => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Notes"]')!;

  beforeEach(() => {
    saveTriageLayout('expanded');
    onProcessed.mockReset();
    onChanged.mockReset();
    onEdit.mockReset();
    stored = INBOX;
  });

  it('sends a refused triage note once it is changed in the sheet and the sheet closes', async () => {
    updateTodoMock.mockRejectedValueOnce(new ApiError(400, null, 'notes too long'));
    act(() => root.render(card(INBOX)));
    setValue(notes(), 'a very long note');
    leave(notes());
    await act(async () => {});
    expect(container.textContent).toContain('notes too long');

    await press('Edit');
    act(() =>
      root.render(
        <>
          {card(INBOX)}
          <TodoEditSheet
            todo={onEdit.mock.calls[0][0]}
            projects={[]}
            contexts={[]}
            onClose={onClose}
            onSaved={onSaved}
          />
        </>,
      ),
    );
    expect(field<HTMLTextAreaElement>('tgtd-notes').value).toBe('a very long note');
    setValue(field<HTMLTextAreaElement>('tgtd-notes'), 'a short note');
    await press('Close');
    expect(sent()).toEqual([{ notes: 'a very long note' }, { notes: 'a short note' }]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('leaves the card on the saved project when the sheet closes with a new project unnamed', async () => {
    const projects = [{ id: 3, name: 'House' }] as TodoProject[];
    const filed = { ...INBOX, project_id: 3 };
    stored = filed;
    const both = (withSheet: boolean) => (
      <>
        <TriageCard
          todo={filed}
          projects={projects}
          contexts={[]}
          onProcessed={onProcessed}
          onChanged={onChanged}
          onEdit={onEdit}
        />
        {withSheet && (
          <TodoEditSheet todo={filed} projects={projects} contexts={[]} onClose={onClose} onSaved={onSaved} />
        )}
      </>
    );
    act(() => root.render(both(true)));
    setValue(field<HTMLSelectElement>('tgtd-project'), '__new__');
    await press('Close');
    act(() => root.render(both(false)));
    expect(updateTodoMock).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLSelectElement>('select[aria-label="Project"]')!.value).toBe('3');
  });

  it('still edits and files from the card after the sheet closes, before the inbox reloads', async () => {
    act(() => root.render(card(INBOX)));
    await press('Edit');
    act(() =>
      root.render(
        <>
          {card(INBOX)}
          <TodoEditSheet todo={INBOX} projects={[]} contexts={[]} onClose={onClose} onSaved={onSaved} />
        </>,
      ),
    );
    setValue(field('tgtd-title'), 'Call the plumber today');
    await press('Close');
    // The page would now reload the inbox. Held open or failed, the card keeps the row it was
    // given, and the draft (now the card's alone) answers to the card.
    act(() => root.render(card(INBOX)));
    expect(container.querySelector('button[aria-label="Star as today priority"]')).toBeTruthy();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Star as today priority"]')!.click();
    });
    expect(onChanged).toHaveBeenCalled(); // the card hears its own writes again
    setValue(container.querySelector<HTMLSelectElement>('select[aria-label="Set context and file this todo"]')!, '0');
    await act(async () => {});
    expect(sent()).toEqual([
      { title: 'Call the plumber today' },
      { star: true },
      { context: '@calls', status: 'next_action' },
    ]);
    expect(onProcessed).toHaveBeenCalledTimes(1);
    expect(takeAll().map((e) => e.title)).toEqual(['Call the plumber today']);
  });

  it.each([
    ['refused', false],
    ['still on its way', true],
  ])('files a repeating todo with its new date and tags when the note is %s', async (_l, slow) => {
    const repeating = { ...INBOX, repeat: 'weekly' };
    stored = repeating;
    const note = slow ? deferred() : null;
    if (!slow) updateTodoMock.mockRejectedValueOnce(new ApiError(400, null, 'notes too long'));
    act(() => root.render(card(repeating)));
    setValue(notes(), 'a very long note');
    leave(notes());
    await act(async () => {});
    setValue(container.querySelector<HTMLInputElement>('input[aria-label="Due date"]')!, '2026-09-01');
    setValue(container.querySelector<HTMLInputElement>('input[aria-label="Tags"]')!, 'home');
    await press('2 min — Done ✓');
    if (note) await note.land();
    await act(async () => {});
    const done = sent().findIndex((f) => f.status === 'done');
    expect(sent().slice(0, done)).toEqual(expect.arrayContaining([{ due_date: '2026-09-01' }, { tags: ['home'] }]));
    expect(done).toBe(sent().length - 1);
    expect(onProcessed).toHaveBeenCalledTimes(1);
  });
});
