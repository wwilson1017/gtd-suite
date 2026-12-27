import { useEffect, useMemo, useRef, useState, type FocusEvent, type ReactNode } from 'react';
import { apiErrorMessage } from '../../../core/api/client';
import { SaveStatus } from '../../../shared/autosave/SaveStatus';
import { useDraft } from '../../../shared/autosave/useDraft';
import { createTodo, updateTodo } from '../api';
import { REPEAT_OPTIONS, STATUS_META, TODO_STATUS_ORDER } from '../constants';
import {
  effectiveRepeat,
  isEvery,
  NEW_PROJECT,
  offerUndo,
  todoBody,
  todoDraft,
  todoForm,
  todoKey,
  todoPayload,
  type TodoForm,
} from '../todoDraft';
import type { Todo, TodoProject, TodoStatus } from '../types';
import { useListFilters } from '../useTodoMeta';
import { parseTags, withOwnArea } from '../util';
import { PeopleInput } from './PeopleInput';
import { nextActionCopyText, todoCopyText } from '../copyText';
import { CopyButton } from './CopyButton';
import { NoteLinks } from './NoteLinks';

// The context picker's option values are INDICES into `contextOptions`, never the
// context strings — the same reason TriageCard.tsx gives: a context a user really
// named `__new__` would otherwise collide with the sentinel and be unselectable.
const NEW_CONTEXT = '__new__';

interface Props {
  /** null = create mode */
  todo: Todo | null;
  /** Defaults for create mode (e.g. project detail's inline add). */
  defaults?: Partial<Pick<Todo, 'status' | 'project_id'>>;
  projects: TodoProject[];
  contexts: string[];
  onClose: () => void;
  /** Something was written: the list behind the sheet reloads. Once, when it closes. */
  onSaved: () => void;
}

const inputCls =
  'w-full rounded-lg border border-line bg-cream px-3 py-2 text-base sm:text-sm text-charcoal focus:border-brand focus:outline-none';
const labelCls = 'block text-xs font-heading font-semibold text-muted mb-1';
const secondaryCls =
  'rounded-lg border border-line bg-cream px-4 py-2 text-sm font-heading text-charcoal hover:bg-sand disabled:opacity-40';

/** Full-field editor — centered modal on desktop, bottom sheet on mobile. Editing saves as
 *  you go (todoDraft.ts); creating keeps its Add button. */
export function TodoEditSheet(props: Props) {
  return props.todo ? <EditTodo {...props} todo={props.todo} /> : <NewTodo {...props} />;
}

function NewTodo({ defaults, projects, contexts, onClose, onSaved }: Props) {
  const [form, setForm] = useState<TodoForm>(() => ({
    title: '',
    notes: '',
    status: defaults?.status ?? 'inbox',
    project: { sel: String(defaults?.project_id ?? ''), name: '' },
    context: { adding: false, value: '' },
    tags: '',
    people: '',
    area_id: '',
    due_date: '',
    revisit_on: '',
    repeat: { rule: '', every: '3', autoStar: false },
    star: false,
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (patch: Partial<TodoForm>) => setForm((f) => ({ ...f, ...patch }));
  useEscape(onClose);

  const add = async () => {
    if (!form.title.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      await createTodo(todoBody(todoPayload(form)) as Parameters<typeof createTodo>[0]);
      onSaved();
      onClose();
    } catch (e) {
      setError(apiErrorMessage(e, 'Save failed'));
      setBusy(false);
    }
  };

  return (
    <Frame heading="New todo" form={form} projects={projects} onBackdrop={onClose}>
      <TodoFields form={form} todo={null} projects={projects} contexts={contexts} set={set} pick={set} />
      {error && <p className="mt-2 text-sm text-brand-ink">{error}</p>}
      <div className="mt-5 flex items-center gap-2">
        <button
          type="button"
          onClick={() => void add()}
          disabled={!form.title.trim() || busy}
          className="rounded-lg bg-brand-dark px-4 py-2 text-sm font-heading text-white hover:bg-brand-deep disabled:opacity-40"
        >
          Add
        </button>
        <button type="button" onClick={onClose} className={secondaryCls}>
          Cancel
        </button>
      </div>
    </Frame>
  );
}

function EditTodo({ todo, projects, contexts, onClose, onSaved }: Props & { todo: Todo }) {
  // Written at all while open: the list behind reloads once, at close, not on every pause.
  const wrote = useRef(false);
  const d = useDraft(todoKey(todo.id), {
    ...todoDraft(todo, ['title', 'notes']),
    onSaved: () => {
      wrote.current = true;
    },
  });
  // From Done (or Close with Status set to Done) until the answer: anything typed after the
  // server has made the next repeat would reach only the finished one.
  const [locked, setLocked] = useState(false);
  // Close has been pressed: Status, held until then, may be among the refused fields, so Try
  // again sends it too. Before that, Try again leaves it held.
  const closeTried = useRef(false);

  const closed = (saved?: Todo) => {
    // A new project or context left unnamed goes back to the saved one: the triage card
    // shares this draft, and would otherwise show no project and ignore every reload.
    if (saved) d.edit({ project: todoForm(saved).project, context: todoForm(saved).context });
    if (wrote.current) onSaved();
    onClose();
  };
  /** Close, ×, Escape, the backdrop. Status, held until now, goes with whatever is unsaved. */
  const close = async () => {
    // A completion is on its way: Escape or the backdrop must not hide its refusal.
    if (locked) return;
    closeTried.current = true;
    const completing = d.draft.status === 'done' && d.latest.status !== 'done';
    if (completing) setLocked(true);
    const saved = await d.close();
    if (saved) closed(saved);
    else setLocked(false);
  };
  /** Done: everything else is saved first, so the next repeat is made from the final row; a
   *  refusal (a bad repeat) stops it before anything is completed. */
  const done = async () => {
    setLocked(true);
    closeTried.current = true;
    const saved = await d.close();
    const ok =
      saved !== null &&
      (saved.status === 'done' ||
        (await d.run(async (latest) => {
          const next = await updateTodo(latest.id, { status: 'done' });
          offerUndo({ status: 'done' }, next, latest);
          return next;
        })));
    if (ok) closed(saved);
    else setLocked(false);
  };
  useEscape(() => void close());

  const pick = (patch: Partial<TodoForm>) => {
    d.edit(patch);
    void d.save(...Object.keys(patch));
  };

  return (
    <Frame heading="Edit todo" form={d.draft} projects={projects} onBackdrop={() => void close()}>
      <fieldset disabled={locked} className="min-w-0">
        <TodoFields
          form={d.draft}
          todo={d.latest}
          projects={projects}
          contexts={contexts}
          set={d.edit}
          pick={pick}
          leave={(e, key) => d.leave(e, key)}
          commit={(key) => void d.save(key)}
        />
      </fieldset>
      <p className="mt-3 text-xs text-muted">
        Source: {d.latest.source === 'agent' ? d.latest.source_client || 'AI' : d.latest.source} · Created{' '}
        {new Date(d.latest.created_at).toLocaleDateString()}
        {d.latest.completed_at && ` · Completed ${new Date(d.latest.completed_at).toLocaleDateString()}`}
      </p>
      <div className="mt-5 flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => void close()} disabled={locked} className={secondaryCls}>
          Close
        </button>
        <SaveStatus
          status={d.status}
          errorMessage={d.error}
          onRetry={
            d.retry ? () => void d.save(...(closeTried.current ? Object.keys(todoPayload(d.draft)) : [])) : undefined
          }
          onDiscard={() => {
            d.discard();
            closed();
          }}
        />
        {d.latest.status !== 'done' && (
          <button
            type="button"
            onClick={() => void done()}
            disabled={locked}
            className="ml-auto rounded-lg border border-green-600 px-4 py-2 text-sm font-heading text-green-700 hover:bg-green-50 disabled:opacity-40 dark:text-green-400 dark:hover:bg-green-950/30"
          >
            Done ✓
          </button>
        )}
      </div>
    </Frame>
  );
}

/** Escape closes, except while an IME is composing (it dismisses the suggestion). */
function useEscape(onEscape: () => void) {
  const latest = useRef(onEscape);
  useEffect(() => {
    latest.current = onEscape;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) latest.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

const projectName = (form: TodoForm, projects: TodoProject[], todo: Todo | null) =>
  form.project.sel === NEW_PROJECT
    ? form.project.name.trim() || null
    : (projects.find((p) => String(p.id) === form.project.sel)?.name ??
      (todo && String(todo.project_id) === form.project.sel ? todo.project_name : null));

function Frame({
  heading,
  form,
  projects,
  onBackdrop,
  children,
}: {
  heading: string;
  form: TodoForm;
  projects: TodoProject[];
  onBackdrop: () => void;
  children: ReactNode;
}) {
  // Copy reads the LIVE form, not the saved row: what lands on the clipboard is what is on
  // screen. Lazy (called on click) so the string is only built when it is wanted.
  const copyFields = () => ({
    title: form.title,
    notes: form.notes,
    status: form.status,
    projectName: projectName(form, projects, null),
    context: form.context.value,
    tags: parseTags(form.tags),
    dueDate: form.due_date || null,
    repeat: effectiveRepeat(form.repeat),
    star: form.star,
  });
  return (
    <div
      data-hold-refresh
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-charcoal/40 p-0 sm:p-4"
      // Mousedown, before any field's blur: closing reads the draft, not the blur.
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onBackdrop();
      }}
    >
      <div className="max-h-[92dvh] w-full sm:max-w-lg overflow-y-auto rounded-t-2xl sm:rounded-2xl border border-line-faint bg-cream p-5 shadow-lg">
        <div className="flex items-center justify-between gap-3">
          <h2 className="font-heading text-lg font-bold text-charcoal">{heading}</h2>
          {/* Whole todo — the heading names what this button copies. */}
          {form.title.trim() && <CopyButton text={() => todoCopyText(copyFields())} label="Copy the whole todo" />}
        </div>
        {children}
      </div>
    </div>
  );
}

interface FieldsProps {
  form: TodoForm;
  /** The row as saved (editing), for its own context, area and project. */
  todo: Todo | null;
  projects: TodoProject[];
  contexts: string[];
  /** Typing: shown at once, saved after a pause (text) or on leaving. */
  set: (patch: Partial<TodoForm>) => void;
  /** A pick: shown and, when editing, saved at once. */
  pick: (patch: Partial<TodoForm>) => void;
  /** A field was left (editing only). */
  leave?: (e: FocusEvent<HTMLElement>, key: keyof TodoForm) => void;
  /** Enter in a new project or context name (editing only). */
  commit?: (key: keyof TodoForm) => void;
}

/** Every field of a todo, for creating and editing alike. */
function TodoFields({ form, todo, projects, contexts, set, pick, leave, commit }: FieldsProps) {
  const meta = useListFilters();
  const on = (key: keyof TodoForm) => (leave ? { onBlur: (e: FocusEvent<HTMLElement>) => leave(e, key) } : {});
  const onEnter = (key: keyof TodoForm) => ({
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' && !e.nativeEvent.isComposing) commit?.(key);
    },
  });
  const { context, repeat } = form;

  // The SELECTED context always gets an option, whether or not the shared meta lists it:
  // the meta loads async, and a refresh while this sheet is open can drop a context just
  // picked. While the create input is open the todo's own stands in, so the list does not
  // reshuffle on every keystroke of a name being typed.
  const contextOptions = useMemo(() => {
    const known = contexts.filter(Boolean);
    const own = (context.adding ? (todo?.context ?? '') : context.value).trim();
    return own && !known.includes(own) ? [own, ...known] : known;
  }, [contexts, context, todo?.context]);
  // Derived from the context STRING: the meta list arrives after the first render.
  const contextSel = context.adding ? NEW_CONTEXT : context.value ? String(contextOptions.indexOf(context.value)) : '';

  // The todo's own area always has an option, even once archived.
  const areaOptions = useMemo(
    () => withOwnArea(meta?.areas ?? [], todo?.area_id, todo?.area_name),
    [meta?.areas, todo?.area_id, todo?.area_name],
  );
  // A project just made from its name is chosen before the project list has caught up.
  const projectOptions =
    todo?.project_id && !projects.some((p) => p.id === todo.project_id)
      ? [{ id: todo.project_id, name: todo.project_name ?? '' }, ...projects]
      : projects;
  const projectArea = projects.find((p) => String(p.id) === form.project.sel)?.area_name;
  const every = isEvery(repeat.rule);

  return (
    <div className="mt-4 space-y-3">
      <div>
        <div className="mb-1 flex items-center justify-between gap-3">
          <label className={`${labelCls} mb-0`} htmlFor="tgtd-title">
            What&rsquo;s the next action?
          </label>
          {/* Just this line — the common case is pasting the action itself into a message. */}
          {form.title.trim() && (
            <CopyButton text={() => nextActionCopyText(form.title)} label="Copy just the next action" />
          )}
        </div>
        <input
          id="tgtd-title"
          className={inputCls}
          value={form.title}
          autoFocus
          onChange={(e) => set({ title: e.target.value })}
          {...on('title')}
        />
      </div>
      <div>
        <label className={labelCls} htmlFor="tgtd-notes">
          Notes
        </label>
        <textarea
          id="tgtd-notes"
          className={`${inputCls} min-h-20`}
          value={form.notes}
          onChange={(e) => set({ notes: e.target.value })}
          {...on('notes')}
        />
        <NoteLinks notes={form.notes} />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className={labelCls} htmlFor="tgtd-status">
            Status
          </label>
          {/* Held: it changes when the sheet closes. */}
          <select
            id="tgtd-status"
            className={inputCls}
            value={form.status}
            onChange={(e) => set({ status: e.target.value as TodoStatus })}
          >
            {TODO_STATUS_ORDER.map((s) => (
              <option key={s} value={s}>
                {STATUS_META[s].label}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className={labelCls} htmlFor="tgtd-due">
            Due date
          </label>
          {/* Saved on leaving: a date input reports a whole date after each digit of the year. */}
          <input
            id="tgtd-due"
            type="date"
            className={inputCls}
            value={form.due_date}
            onChange={(e) => set({ due_date: e.target.value })}
            {...on('due_date')}
          />
        </div>
        <div>
          <label className={labelCls} htmlFor="tgtd-project">
            Project
          </label>
          <select
            id="tgtd-project"
            className={inputCls}
            value={form.project.sel}
            onChange={(e) => {
              const sel = e.target.value;
              // A new project is made only once its name is confirmed (Enter, leaving, Close).
              if (sel === NEW_PROJECT) set({ project: { sel, name: '' } });
              else pick({ project: { sel, name: '' } });
            }}
          >
            <option value="">No project</option>
            {projectOptions.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
            <option value={NEW_PROJECT}>+ New project…</option>
          </select>
          {form.project.sel === NEW_PROJECT && (
            <input
              className={`${inputCls} mt-2`}
              placeholder="New project name"
              aria-label="New project name"
              value={form.project.name}
              onChange={(e) => set({ project: { sel: NEW_PROJECT, name: e.target.value } })}
              {...on('project')}
              {...onEnter('project')}
            />
          )}
        </div>
        <div>
          <label className={labelCls} htmlFor="tgtd-context">
            Context
          </label>
          {/* A <select>, not an <input list>/<datalist>: mobile browsers do not reliably render
              a datalist on a populated text input. The same select-plus-escape-hatch shape the
              Inbox triage card uses. */}
          <select
            id="tgtd-context"
            className={inputCls}
            value={contextSel}
            onChange={(e) => {
              const v = e.target.value;
              if (v === NEW_CONTEXT) set({ context: { adding: true, value: '' } });
              else pick({ context: { adding: false, value: v ? (contextOptions[Number(v)] ?? '') : '' } });
            }}
          >
            <option value="">No context</option>
            {contextOptions.map((c, i) => (
              <option key={c} value={i}>
                {c}
              </option>
            ))}
            <option value={NEW_CONTEXT}>+ New context…</option>
          </select>
          {context.adding && (
            <input
              className={`${inputCls} mt-2`}
              placeholder="@calls"
              aria-label="New context"
              value={context.value}
              onChange={(e) => set({ context: { adding: true, value: e.target.value } })}
              {...on('context')}
              {...onEnter('context')}
            />
          )}
        </div>
        <div>
          <label className={labelCls} htmlFor="tgtd-repeat">
            Repeat
          </label>
          <select
            id="tgtd-repeat"
            className={inputCls}
            value={every ? 'every' : repeat.rule}
            onChange={(e) => pick({ repeat: { ...repeat, rule: e.target.value } })}
          >
            {REPEAT_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
            <option value="every">Every N days…</option>
          </select>
          {every && (
            <input
              type="number"
              min={1}
              max={9999}
              value={repeat.every}
              onChange={(e) => set({ repeat: { ...repeat, every: e.target.value } })}
              {...on('repeat')}
              className={`${inputCls} mt-2`}
              placeholder="N days"
            />
          )}
        </div>
        <div>
          <label className={labelCls} htmlFor="tgtd-tags">
            Tags (comma-separated)
          </label>
          <input
            id="tgtd-tags"
            className={inputCls}
            value={form.tags}
            onChange={(e) => set({ tags: e.target.value })}
            {...on('tags')}
          />
        </div>
        <div>
          <label className={labelCls} htmlFor="tgtd-people">
            People (comma-separated)
          </label>
          <PeopleInput
            id="tgtd-people"
            className={inputCls}
            value={form.people}
            onChange={(people) => set({ people })}
            onPick={(people) => pick({ people })}
            {...on('people')}
            suggestions={meta?.people ?? []}
          />
        </div>
        <div>
          <label className={labelCls} htmlFor="tgtd-area">
            Area
          </label>
          <select
            id="tgtd-area"
            className={inputCls}
            value={form.area_id}
            onChange={(e) => pick({ area_id: e.target.value })}
          >
            <option value="">{projectArea ? `Same as project (${projectArea})` : 'No area'}</option>
            {areaOptions.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </div>
        {/* Offered on someday items — and kept visible wherever a date is already set, so it
            can always be seen and cleared. */}
        {(form.status === 'someday_maybe' || form.revisit_on) && (
          <div>
            <label className={labelCls} htmlFor="tgtd-revisit">
              Bring back on…
            </label>
            <input
              id="tgtd-revisit"
              type="date"
              className={inputCls}
              value={form.revisit_on}
              onChange={(e) => set({ revisit_on: e.target.value })}
              {...on('revisit_on')}
            />
          </div>
        )}
      </div>
      <label className="flex items-center gap-2 text-sm text-charcoal">
        <input
          type="checkbox"
          checked={form.star}
          onChange={(e) => pick({ star: e.target.checked })}
          className="h-4 w-4 accent-amber-500"
        />
        ★ Today priority
      </label>
      {effectiveRepeat(repeat) && (
        <div>
          <label className="flex items-center gap-2 text-sm text-charcoal">
            <input
              type="checkbox"
              checked={repeat.autoStar}
              onChange={(e) => pick({ repeat: { ...repeat, autoStar: e.target.checked } })}
              className="h-4 w-4 accent-amber-500"
            />
            ★ Star the next occurrence when it comes due today
          </label>
          <p className="mt-1 pl-6 text-xs text-muted">
            Applies when completing this makes the next one due today, so a routine finished late lands straight on the
            Today list.
          </p>
        </div>
      )}
    </div>
  );
}
