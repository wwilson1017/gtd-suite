// One todo as a draft (shared/autosave/useDraft): the edit sheet and the inbox's triage card
// open the same draft, `todo:<id>`, so what one types the other shows, and every write to the
// todo goes out one at a time. Both pass `todoDraft(...)`, so a draft's form and what each
// field sends are the same whichever editor is mounted last.
import type { DraftOptions } from '../../shared/autosave/useDraft';
import { updateTodo } from './api';
import type { Todo, TodoStatus } from './types';
import { dropUndo, hasPendingFiling, queueUndo } from './undoQueue';
import { refreshMeta } from './useTodoMeta';
import { parseTags } from './util';

/** The project picker's "type a new one" choice; real choices are ids. */
export const NEW_PROJECT = '__new__';

export interface TodoForm {
  title: string;
  notes: string;
  status: TodoStatus;
  /** `sel`: a project id, '' for none, or NEW_PROJECT with the name being typed. */
  project: { sel: string; name: string };
  /** `adding`: the picker is swapped for a box naming a new context. */
  context: { adding: boolean; value: string };
  tags: string;
  people: string;
  /** The todo's own area id, '' to leave it to the project's. */
  area_id: string;
  due_date: string;
  revisit_on: string;
  /** The rule, its "every N" and its auto-star travel together. */
  repeat: { rule: string; every: string; autoStar: boolean };
  star: boolean;
}

export const isEvery = (rule: string) => rule === 'every' || rule.startsWith('every:');
/** The rule as sent: "every N days" with a blank N is every day. */
export const effectiveRepeat = (r: TodoForm['repeat']) => (isEvery(r.rule) ? `every:${r.every || '1'}` : r.rule);

export function todoForm(t: Todo): TodoForm {
  return {
    title: t.title,
    notes: t.notes ?? '',
    status: t.status,
    project: { sel: t.project_id == null ? '' : String(t.project_id), name: '' },
    context: { adding: false, value: t.context ?? '' },
    tags: (t.tags ?? []).join(', '),
    people: (t.people ?? []).join(', '),
    area_id: t.area_id == null ? '' : String(t.area_id),
    due_date: t.due_date ?? '',
    revisit_on: t.revisit_on ?? '',
    repeat: {
      rule: t.repeat ?? '',
      every: t.repeat?.startsWith('every:') ? t.repeat.slice(6) : '3',
      autoStar: t.auto_star_on_due ?? false,
    },
    star: t.star,
  };
}

/** What each field sends; `undefined` sends nothing (a blank title, a new name not typed yet). */
export function todoPayload(f: TodoForm): Record<keyof TodoForm, unknown> {
  const rule = effectiveRepeat(f.repeat);
  const name = f.project.name.trim();
  const context = f.context.value.trim();
  return {
    title: f.title.trim() || undefined,
    notes: f.notes,
    status: f.status,
    project:
      f.project.sel === NEW_PROJECT
        ? name
          ? { project: name }
          : undefined
        : { project_id: f.project.sel ? Number(f.project.sel) : null },
    context: f.context.adding && !context ? undefined : context,
    tags: parseTags(f.tags),
    people: parseTags(f.people),
    area_id: f.area_id ? Number(f.area_id) : null,
    due_date: f.due_date || null,
    revisit_on: f.revisit_on || null,
    // Clearing the rule clears the auto-star that depends on it.
    repeat: { repeat: rule, auto_star_on_due: rule ? f.repeat.autoStar : false },
    star: f.star,
  };
}

/**
 * The Undo a write offers, or withdraws. In the write itself, so it runs when the save lands
 * after Back, and once however many editors share the draft. `opened`: the row as the draft
 * began (an Undo moves it).
 */
export function offerUndo(sent: Record<string, unknown>, next: Todo, opened: Todo) {
  if (sent.status === 'done' && opened.status !== 'done') {
    // The rule the server completed under: the one just saved.
    queueUndo({ ...opened, title: next.title, repeat: next.repeat });
  } else if (opened.status === 'inbox' && 'status' in sent && next.status !== 'inbox' && next.context) {
    // Filing from the sheet: Undo puts back the status and the context it had.
    queueUndo({ ...opened, title: next.title }, 'filed');
  } else if ('status' in sent || ('context' in sent && hasPendingFiling(next.id))) {
    // A later decision: the pending offer no longer describes what Undo would restore.
    dropUndo(next.id);
  }
}

/** The fields as the server takes them: the project and the repeat spread out. */
export function todoBody(fields: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (k === 'project' || k === 'repeat') Object.assign(body, v);
    else body[k] = v;
  }
  return body;
}

export const todoKey = (id: number) => `todo:${id}`;

/** "red,blue" as the server gives it back; a list still being typed ("red, ") stays as it is. */
const respaced = (tags: string) => (/[,\s]$/.test(tags) ? tags : parseTags(tags).join(', '));

/** The draft options every editor of a todo passes. `text`: the keys this editor saves on a pause. */
export function todoDraft(todo: Todo, text: (keyof TodoForm)[]): DraftOptions<Todo, TodoForm> {
  return {
    record: todo,
    open: todoForm,
    payload: todoPayload,
    write: async (fields, latest, opened) => {
      const next = await updateTodo(latest.id, todoBody(fields));
      offerUndo(fields, next, opened);
      // A new project now exists: every picker needs it.
      if ((fields.project as { project?: string } | undefined)?.project !== undefined) void refreshMeta();
      return next;
    },
    same: (f) => ({ ...f, tags: respaced(f.tags), people: respaced(f.people) }),
    // Undo puts back the status and context someone else set since, not the ones it opened with.
    rebase: (opened, was, now) => ({
      ...opened,
      status: now.status === was.status ? opened.status : now.status,
      context: now.context === was.context ? opened.context : now.context,
    }),
    text: () => text,
    held: ['status'],
    // A new project's name comes back as its id: the picker shows it chosen.
    settle: (_next, sent) => ((sent.project as { project?: string } | undefined)?.project ? ['project'] : []),
  };
}
