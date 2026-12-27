import { useMemo, useState, type ReactNode } from 'react';
import { apiErrorMessage } from '../../../core/api/client';
import { createProject, updateTodo } from '../api';
import { dropUndo, queueUndo, type UndoKind } from '../undoQueue';
import { toast } from '../../../shared/toast/toast';
import type { Todo, TodoProject, TodoStatus } from '../types';
import { useListFilters } from '../useTodoMeta';
import { PeopleInput } from './PeopleInput';
import { EMPTY_PROJECT_FIELDS, ProjectDetails, ProjectFields } from './ProjectFields';
import { SourceLabel } from './SourceLabel';
import { useTriageLayout } from '../triageLayout';
import { InlineTitle } from '../../../shared/inline-edit';
import { SaveStatus } from '../../../shared/autosave/SaveStatus';
import { inTurn, useDraft } from '../../../shared/autosave/useDraft';
import { todoDraft, todoKey, type TodoForm } from '../todoDraft';
import { NoteLinks } from './NoteLinks';

interface Props {
  todo: Todo;
  projects: TodoProject[];
  /** Contexts already in use — the options for the final "set context" step. */
  contexts: string[];
  /** After a write that takes the item OUT of the inbox (filed/done/deleted). */
  onProcessed: () => void;
  /** After an in-place change that leaves it in the inbox (title, project, …). */
  onChanged: () => void;
  onEdit: (todo: Todo) => void;
}

// Where the item lands once it is filed. Picking one is a LOCAL decision —
// nothing is written until the context step, so the item stays in the inbox
// (and on this card) while you keep clarifying it.
const DESTINATIONS: { label: string; status: TodoStatus; list: string }[] = [
  { label: 'Next action', status: 'next_action', list: 'To Do' },
  { label: 'Waiting', status: 'waiting_for', list: 'Waiting For' },
  { label: 'Delegated', status: 'delegated', list: 'Delegated' },
  { label: 'Someday', status: 'someday_maybe', list: 'Someday / Maybe' },
];

// The picker's option values are INDICES, never the context strings: a context
// a user really named "new" would otherwise collide with the sentinel and be
// impossible to select.
const NEW_CONTEXT = 'new';

// The project picker's option values are numeric ids, so a non-numeric sentinel
// cannot collide with a real one however the project is named.
const NEW_PROJECT = 'new';

/** Saved before a filing; a failure stops it. The note is saved too, but never stops it. */
const FILED_WITH = ['title', 'due_date', 'tags', 'people', 'star', 'project'];

// The step heading's own type — Its size and contrast distinguish each step. The bottom margin moved
// to `StepBar` below, which is now what the headings are wrapped in.
const stepCls = 'text-sm font-heading font-bold uppercase tracking-wide text-charcoal';
const destCls = 'rounded-lg border px-3 py-2 text-sm font-heading transition-colors disabled:opacity-50';
const inputCls =
  'rounded-lg border border-line bg-cream px-2 py-1.5 text-sm text-charcoal focus:border-brand focus:outline-none disabled:opacity-50';
const linkCls = 'text-sm underline disabled:opacity-50';
// The visible name over each step-2 field, so nothing there is a guess.
const fieldCls = 'mb-1 block text-xs font-semibold text-charcoal';

/** One clarify step's heading bar: a solid red number chip in a shaded row,
 * then the heading text — and, on step 3 only, the red star that REPLACED the word
 * "(required)" the heading used to spell out.
 *
 * Declared at module level on purpose. A component declared inside another is a new function
 * identity on every render, so React remounts the whole subtree — and this card holds live
 * draft state (notes, an inline rename) that a remount would throw away.
 *
 * The chip and the star are both `aria-hidden`, because neither reads as anything useful out
 * loud ("zero one", "black star"), and the `sr-only` spans say the same thing in words. So the
 * accessible name of step 3's heading is still "Step 3: Last step — set context (required)" —
 * exactly what the visible text said before the number and the word moved into glyphs.
 */
function StepBar({ n, required = false, children }: { n: number; required?: boolean; children: ReactNode }) {
  return (
    <div className="mb-2 flex items-center gap-2 rounded-lg bg-sand px-2.5 py-1.5">
      <span
        aria-hidden="true"
        className="rounded bg-brand px-1.5 py-0.5 font-heading text-xs font-bold leading-none tabular-nums text-white"
      >
        {String(n).padStart(2, '0')}
      </span>
      <h3 className={stepCls}>
        <span className="sr-only">Step {n}: </span>
        {children}
        {required && (
          <span className="ml-1 text-brand-ink" aria-hidden="true">
            ★
          </span>
        )}
        {required && <span className="sr-only"> (required)</span>}
      </h3>
    </div>
  );
}

/** GTD triage — one inbox item at a time, as three deliberate clarify steps:
 * what kind of action it is, optional detail, then the context that files it.
 * Setting a context is the ONLY way out of the inbox.
 *
 * Every field saves as it does in the edit sheet, through the same draft (todoDraft.ts): the
 * sheet opened by Edit shows what is typed here, unsaved or refused included. */
export function TriageCard({ todo, projects, contexts, onProcessed, onChanged, onEdit }: Props) {
  // Filing or creating a project: the card waits for the answer.
  const [busy, setBusy] = useState(false);
  // Filed, done or deleted: whatever is left on it no longer holds up a refresh (refreshGuard.ts).
  const [spent, setSpent] = useState(false);
  const [error, setError] = useState('');
  const key = todoKey(todo.id);
  const d = useDraft(key, { ...todoDraft(todo, ['notes']), onSaved: onChanged });
  const { draft, latest } = d;
  // Compact (the default) keeps the card to one screen: notes, tags, people and the
  // project's details move behind Edit. Expanded is the full card. Set in Settings.
  const compact = useTriageLayout()[0] === 'compact';
  const gap = compact ? 'mt-3' : 'mt-5';
  const [destination, setDestination] = useState<TodoStatus>('next_action');
  // null = the context picker is showing; a string = the inline create input is.
  const [newContext, setNewContext] = useState<string | null>(null);
  // Same shape for the project picker in step 2.
  const [newProject, setNewProject] = useState<string | null>(null);
  // The new project's area / purpose / outcome, sent with its name on Create.
  const [newProjectFields, setNewProjectFields] = useState(EMPTY_PROJECT_FIELDS);
  // A native date input ignores `placeholder`, so step 2's empty-state cue is an
  // overlay that has to know when the field has focus.
  const [dueFocused, setDueFocused] = useState(false);
  const listFilters = useListFilters();
  const knownPeople = listFilters?.people ?? [];
  const knownTags = listFilters?.tags ?? [];
  const areas = listFilters?.areas ?? [];
  // The project this item is filed under — its fields open up below the picker.
  const project = projects.find((p) => p.id === latest.project_id);
  const dest = DESTINATIONS.find((d) => d.status === destination) ?? DESTINATIONS[0];

  // An inbox item can already carry a context (Quick Add parses "@ctx" while
  // keeping status: inbox), and the shared meta can still be empty while it
  // loads — offer the item's own context either way so the card always has a
  // way out that isn't "retype what is already there".
  const options = useMemo(() => {
    const known = contexts.filter(Boolean);
    return latest.context && !known.includes(latest.context) ? [latest.context, ...known] : known;
  }, [contexts, latest.context]);

  /** A pick: shown and saved at once. */
  const pick = (patch: Partial<TodoForm>) => {
    d.edit(patch);
    void d.save(...Object.keys(patch));
  };

  /** The writes that take the item out of the inbox: filed, done or deleted. Each unsaved
   * field goes first, by itself, so the next repeat is made from them; one that cannot be
   * saved stops it. A refused note does not (a note the server keeps refusing would trap the
   * item in the inbox): the filing goes ahead, and leaving the card says it wasn't saved. */
  const resolve = async (fields: Partial<Todo>, kind: UndoKind | null) => {
    if (busy) return;
    setBusy(true);
    setError('');
    const before = latest;
    const saved = await Promise.all(FILED_WITH.map((k) => d.save(k)));
    void d.save('notes');
    if (!saved.every(Boolean)) {
      setError('Not filed: a change above wasn’t saved.');
      setBusy(false);
      return;
    }
    let next: Todo;
    try {
      // In turn with the saves, and not dropped when the note's fails.
      next = await inTurn(key, () => updateTodo(todo.id, fields));
    } catch (e) {
      setError(apiErrorMessage(e, 'Update failed'));
      setBusy(false);
      return;
    }
    // Undo restores the status (and, for a filing, the context) the row had before; the
    // title and the rule it completed under are the ones just stored.
    if (kind) queueUndo({ ...before, title: next.title, repeat: next.repeat }, kind);
    else dropUndo(todo.id);
    setSpent(true);
    // Deliberately stays busy — this card is spent. The parent's reload is async and keeps
    // rendering the just-filed todo until it lands; re-enabling in that window would let a
    // second write hit an item that has already left the inbox. Normally the reload swaps in
    // a different head item and the `key` in InboxPage remounts a fresh card. If the reload
    // FAILS the card stays disabled: the page also renders its LoadFailed retry banner.
    onProcessed();
  };

  /** The only exit from the inbox: the context and the chosen destination in
   * ONE write. A context is always required — there is deliberately no "file
   * anyway" option. No toast: the undo row is the one notice for a filing. */
  const fileUnder = (context: string) => {
    const value = context.trim();
    if (value) void resolve({ context: value, status: destination }, latest.status === 'inbox' ? 'filed' : null);
  };

  /** Create a project mid-triage and file this item under it: the name plus
   * whatever of area / purpose / outcome was filled in. Non-resolving, like every
   * other step-2 field.
   *
   * Two writes, and the interesting state is the one between them. Once the project exists,
   * a failed assignment is not "creating the project failed" — reporting it that way sends
   * the user back to create a duplicate, which the unique-name constraint then rejects. */
  const createAndAssign = async (name: string) => {
    const value = name.trim();
    if (busy || !value) return;
    setBusy(true);
    setError('');
    let created: TodoProject;
    try {
      created = await createProject({ name: value, ...newProjectFields });
    } catch (e) {
      const msg = apiErrorMessage(e, 'Could not create the project');
      // Inline, so a rejected name — a duplicate, most often — is correctable
      // right there in the still-open input.
      setError(msg);
      // AND a toast: this card can unmount mid-flight. A rejected POST also does not prove
      // nothing was created (the row can commit and the response be lost), so refresh the
      // pickable list too.
      toast.error(msg);
      setBusy(false);
      onChanged();
      return;
    }
    // The project EXISTS from here on, whatever happens next.
    setNewProject(null);
    setNewProjectFields(EMPTY_PROJECT_FIELDS);
    try {
      await inTurn(key, () => updateTodo(todo.id, { project_id: created.id }));
    } catch {
      // A TOAST: the card can be swapped out while these two writes are in flight.
      toast.error(`Created “${created.name}”, but couldn't file this item under it — pick it from the list.`);
    }
    setBusy(false);
    onChanged(); // reloads the todo AND the project list, so the new one is pickable
  };

  return (
    <div
      data-spent={spent || undefined}
      data-hold-refresh={d.status !== 'saved' || newContext !== null || newProject !== null || undefined}
      className="rounded-xl border border-line bg-cream p-4 sm:p-5 shadow-sm"
    >
      <div className="flex items-start justify-between gap-3">
        <InlineTitle
          title={draft.title.trim() ? draft.title : latest.title}
          label="Todo title"
          disabled={busy}
          onSave={(title) => {
            d.edit({ title });
            return d.save('title');
          }}
          // Escape after a refused rename gives the saved title back.
          onCancel={(why) => {
            if (why === 'escape' && draft.title !== latest.title) d.edit({ title: latest.title });
          }}
          className="font-heading text-lg font-semibold text-charcoal"
        />
        <button
          type="button"
          disabled={busy}
          onClick={() => pick({ star: !draft.star })}
          className={`shrink-0 text-xl leading-none disabled:opacity-50 ${draft.star ? 'text-amber-500' : 'text-line hover:text-amber-400'}`}
          aria-label="Star as today priority"
        >
          ★
        </button>
      </div>
      {todo.source === 'agent' && (
        <p className="mt-1 text-xs">
          <SourceLabel todo={latest} />
        </p>
      )}
      {/* Compact hides the notes box, so show what is already written: an AI's capture often
          carries the detail that decides where the item goes. */}
      {compact && draft.notes && (
        <p className="mt-1 line-clamp-2 whitespace-pre-wrap break-words text-sm text-muted">{draft.notes}</p>
      )}

      {/* Step 1 — where it's headed. Selecting is local: the item stays put
          until step 3 gives it a context. */}
      <div className={gap}>
        <StepBar n={1}>What kind of action?</StepBar>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {DESTINATIONS.map((d) => {
            const on = d.status === destination;
            return (
              <button
                key={d.status}
                type="button"
                disabled={busy}
                aria-pressed={on}
                onClick={() => setDestination(d.status)}
                className={`${destCls} ${
                  on
                    ? 'border-brand bg-brand/10 font-semibold text-charcoal'
                    : 'border-line bg-cream text-muted hover:bg-sand'
                }`}
              >
                {d.label}
              </button>
            );
          })}
        </div>
        {/* The two ways out of the inbox that need no context. Delete is for an item that
            never belonged on the list: it archives it (status 'dropped'), with the same 7s
            Undo, then the Done page's Dropped tab. Nothing is ever hard-deleted. */}
        <div className="mt-2 flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void resolve({ status: 'done' }, 'done')}
            title="It took 2 minutes or less — done"
            className="rounded-lg border border-green-600 px-3 py-1.5 text-sm font-heading text-green-700 disabled:opacity-50 dark:text-green-400 hover:bg-green-50 dark:hover:bg-green-950/30"
          >
            2 min — Done ✓
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void resolve({ status: 'dropped' }, 'deleted')}
            title="Not needed — delete it"
            className="rounded-lg border border-brand px-3 py-1.5 text-sm font-heading text-brand-ink disabled:opacity-50 hover:bg-brand/10"
          >
            Delete ✕
          </button>
        </div>
      </div>

      {/* Step 2 — optional enrichment. Nothing here leaves the inbox. */}
      <div className={gap}>
        <StepBar n={2}>Add detail (optional)</StepBar>
        <div className="flex flex-wrap items-end gap-2">
          {newProject === null ? (
            <div>
              <span className={fieldCls}>Project</span>
              <select
                value={draft.project.sel}
                disabled={busy}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === NEW_PROJECT) setNewProject('');
                  else pick({ project: { sel: v, name: '' } });
                }}
                className={inputCls}
                aria-label="Project"
              >
                <option value="">No project</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
                <option value={NEW_PROJECT}>+ New project…</option>
              </select>
            </div>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void createAndAssign(newProject);
              }}
              className="flex w-full flex-wrap items-center gap-2"
            >
              <input
                value={newProject}
                onChange={(e) => setNewProject(e.target.value)}
                placeholder="New project name"
                autoFocus
                disabled={busy}
                className={`${inputCls} border-brand`}
                aria-label="New project name"
              />
              <button
                type="submit"
                disabled={busy || !newProject.trim()}
                className="rounded-lg border border-line bg-cream px-3 py-1.5 text-sm font-heading text-charcoal hover:bg-sand disabled:opacity-50"
              >
                Create
              </button>
              {/* Cancel leaves the project alone — the select is driven by the
                  draft, so the prior choice comes back untouched. It DOES clear
                  the error: that message belongs to the attempt being abandoned,
                  and leaving it up reads as a failure of whatever comes next. */}
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setNewProject(null);
                  setNewProjectFields(EMPTY_PROJECT_FIELDS);
                  setError('');
                }}
                className={`${linkCls} text-muted hover:text-charcoal`}
              >
                Cancel
              </button>
              <ProjectFields values={newProjectFields} areas={areas} disabled={busy} onChange={setNewProjectFields} />
            </form>
          )}
          {/* A native date input ignores `placeholder` — browsers render their own
              empty state instead — so the "Add due date" cue is an opaque overlay laid
              over the whole control, exactly as a real placeholder would fill the field.
              It goes away as soon as there is a value or the field takes focus, so the
              native editor (and its calendar button) is never hidden while it is being
              used.

              Two measurements, not guesses — a Playwright pass over the built CSS in
              both engines: WebKit's empty date input is only ~96px wide and renders
              TODAY'S date greyed rather than mm/dd/yyyy, so a partial overlay left
              "…026" peeking out and the cue wrapped onto two lines. Hence `inset-px`
              (cover all of it, in every engine) and the width floor. */}
          <div>
            <span className={fieldCls}>Due date</span>
            <span className="relative flex">
              <input
                type="date"
                value={draft.due_date}
                disabled={busy}
                onFocus={() => setDueFocused(true)}
                onBlur={(e) => {
                  setDueFocused(false);
                  d.leave(e, 'due_date');
                }}
                // Saved on leaving, never as typed: a date input reports a whole date after
                // each digit of the year.
                onChange={(e) => d.edit({ due_date: e.target.value })}
                className={`${inputCls} min-w-40`}
                aria-label="Due date"
              />
              {/* `dueFocused` keeps the cue off the native editor mid-pick. */}
              {!draft.due_date && !dueFocused && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-px flex items-center whitespace-nowrap rounded-lg bg-cream pl-2 text-sm text-muted"
                >
                  Add due date
                </span>
              )}
            </span>
          </div>
          {/* The sheet opens on this same draft, whatever is unsaved or refused in it. */}
          <button
            type="button"
            disabled={busy}
            onClick={() => onEdit(latest)}
            className={`${linkCls} text-muted hover:text-charcoal`}
          >
            Edit
          </button>
        </div>
        {/* Project fields appear only once there is a project to describe: the one
            picked above (edits save to the project itself), or the new one being
            named (they are created with it). No project, no fields. */}
        {!compact && project && newProject === null && (
          <div className="mt-2">
            <ProjectDetails key={project.id} project={project} areas={areas} disabled={busy} onSaved={onChanged} />
          </div>
        )}
        {/* Notes belong to clarifying, not only to the full editor — jot the
            link or phone number without leaving triage. Saved on blur, non-resolving,
            so the item stays in the inbox. Expanded layout only; compact reaches them
            through Edit. */}
        {!compact && (
          <>
            <span className={`${fieldCls} mt-3`}>Notes</span>
            <textarea
              data-triage-notes
              value={draft.notes}
              disabled={busy}
              onChange={(e) => d.edit({ notes: e.target.value })}
              onBlur={(e) => d.leave(e, 'notes')}
              placeholder="Links, numbers, anything you'll want when you do it"
              className={`${inputCls} block min-h-16 w-full`}
              aria-label="Notes"
            />
            <NoteLinks notes={draft.notes} />
            {/* Who it involves — worth settling while clarifying, since "who" is half of
            what makes a waiting-for or an agenda item findable later. */}
            <span className={`${fieldCls} mt-3`}>Tags</span>
            <PeopleInput
              label="Tags"
              placeholder="errand, quick, house"
              className={`${inputCls} block w-full`}
              value={draft.tags}
              disabled={busy}
              onChange={(tags) => d.edit({ tags })}
              suggestions={knownTags}
              onBlur={(e) => d.leave(e, 'tags')}
              onPick={(tags) => pick({ tags })}
            />
            <span className={`${fieldCls} mt-3`}>People</span>
            <PeopleInput
              label="People"
              className={`${inputCls} block w-full`}
              value={draft.people}
              disabled={busy}
              onChange={(people) => d.edit({ people })}
              suggestions={knownPeople}
              onBlur={(e) => d.leave(e, 'people')}
              onPick={(people) => pick({ people })}
            />
          </>
        )}
      </div>

      {/* Step 3 — the last step. Picking a context files it and clears the inbox. */}
      <div className={`${gap} border-t border-line-faint ${compact ? 'pt-3' : 'pt-4'}`}>
        <StepBar n={3} required>
          Last step — set context
        </StepBar>
        {compact ? (
          <p className="mb-2 text-sm text-muted">
            Files it under <span className="font-semibold text-charcoal">{dest.list}</span>.
          </p>
        ) : (
          <p className="mb-2 text-sm text-muted">
            Where can you actually do this? Every item needs a context before it leaves the inbox. Choosing one files it
            under <span className="font-semibold text-charcoal">{dest.list}</span> and clears it out of your inbox — do
            it last.
          </p>
        )}
        {newContext === null ? (
          <div className="flex flex-wrap items-center gap-2">
            <select
              value=""
              disabled={busy}
              onChange={(e) => {
                const v = e.target.value;
                if (!v) return;
                if (v === NEW_CONTEXT) {
                  setNewContext('');
                  return;
                }
                const picked = options[Number(v)];
                if (picked) fileUnder(picked);
              }}
              className={`${inputCls} border-brand`}
              aria-label="Set context and file this todo"
            >
              <option value="">Set context…</option>
              {options.map((c, i) => (
                <option key={c} value={i}>
                  {c}
                </option>
              ))}
              <option value={NEW_CONTEXT}>+ New context…</option>
            </select>
            {latest.context && <span className="text-xs text-muted">currently {latest.context}</span>}
          </div>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              fileUnder(newContext);
            }}
            className="flex flex-wrap items-center gap-2"
          >
            <input
              value={newContext}
              onChange={(e) => setNewContext(e.target.value)}
              placeholder="@home, @calls, @errands…"
              autoFocus
              disabled={busy}
              className={`${inputCls} border-brand`}
              aria-label="New context"
            />
            <button
              type="submit"
              disabled={busy || !newContext.trim()}
              className="rounded-lg bg-brand-dark px-4 py-1.5 text-sm font-heading text-white hover:bg-brand-deep disabled:opacity-50"
            >
              File →
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setNewContext(null);
                setError('');
              }}
              className={`${linkCls} text-muted hover:text-charcoal`}
            >
              Cancel
            </button>
          </form>
        )}
      </div>
      {d.error ? (
        <p className="mt-3">
          <SaveStatus status={d.status} errorMessage={d.error} onRetry={d.retry ? () => void d.save() : undefined} />
        </p>
      ) : (
        error && <p className="mt-3 text-sm text-brand-ink">{error}</p>
      )}
    </div>
  );
}
