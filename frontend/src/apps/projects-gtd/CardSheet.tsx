// Projects GTD — one card, opened: edit it, move it (the phone's way, and the
// keyboard's), archive it. Edits save as you go (useDraft): the title and notes after a
// pause, dates on leaving them, picks at once, each naming the version it was read at, so a
// save never overwrites what an agent wrote meanwhile (409).
import { useEffect, useId, useRef, useState } from 'react';
import { ApiError, apiErrorMessage } from '../../core/api/client';
import { ConflictNote } from '../../shared/autosave/ConflictNote';
import { SaveStatus } from '../../shared/autosave/SaveStatus';
import { discardDraft, flushDrafts, takeDraft, useDraft } from '../../shared/autosave/useDraft';
import { formatAge } from '../todo-gtd/util';
import {
  boostCard,
  boostItem,
  cardThread,
  commentOnCard,
  completeItem,
  copyCard,
  createCard,
  createItem,
  getCard,
  getItem,
  listBoards,
  moveCard,
  moveCardToProject,
  removeBoost,
  updateCard,
  updateItem,
} from './api';
import { REPEATS } from './CalendarPage';
import { pressRule, type Rule } from './api';
import { usePeople } from './ProjectsShell';
import { MirrorTools } from './Mirrors';
import { SubtaskRow } from './SubtaskRow';
import { pastedTodos } from './TodosPage';
import type { Board, BoardSummary, Card, Item, Position } from './types';
import { Avatar, Boosts, ColorPicker, Comments } from './ui';

/** Saves what is typed on the card first, and holds the form until the answer (CardSheet). */
export type First = (act: () => Promise<boolean>) => Promise<boolean>;
/** An action in turn with the card's saves, given the card as last saved. */
export type Run = (action: (latest: Card) => Promise<Card>) => Promise<boolean>;

/** Trello's card back extras: copy the card, move it to another project, make it
 *  a template (and new cards from one). */
function CardTools({
  card,
  board,
  first,
  run,
  onChanged,
  onMirrored,
  onGone,
}: {
  card: Card;
  board: Board;
  first: First;
  run: Run;
  onChanged: (note: string) => void;
  onMirrored: (note: string) => void;
  onGone: () => void;
}) {
  const [projects, setProjects] = useState<BoardSummary[] | null>(null);
  const [to, setTo] = useState('');
  const [title, setTitle] = useState('');
  const [error, setError] = useState('');
  const fail = (e: unknown) => {
    setError(apiErrorMessage(e, 'That did not work.'));
    return false;
  };
  // A copy is made from what is saved: what is typed on the card goes first.
  const copy = (to: { title?: string }, note: string) =>
    first(() =>
      copyCard(card.id, to).then(() => {
        setError('');
        onChanged(note);
        return true;
      }, fail),
    );
  return (
    <details
      className="mt-4"
      onToggle={(e) => {
        if ((e.target as HTMLDetailsElement).open && !projects) listBoards().then(setProjects, () => setProjects([]));
      }}
    >
      <summary className="cursor-pointer text-xs font-heading font-semibold text-bc-subtle">
        Copy, move to another project, mirror, template
      </summary>
      <div className="mt-2 space-y-3 text-[14px]">
        {card.template ? (
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const sent = title;
              void copy({ title: sent.trim() || undefined }, 'Made a new card from this template.').then((ok) => {
                if (ok) setTitle((now) => (now === sent ? '' : now));
              });
            }}
          >
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="The new card's title"
              aria-label="New card title"
              maxLength={500}
              className={`${fieldCls} max-w-xs`}
            />
            <button type="submit" className={`${chipCls} border-bc-blue bg-bc-blue text-white`}>
              Make a card from this template
            </button>
          </form>
        ) : (
          <button
            type="button"
            className={`${chipCls} border-bc-line bg-bc-canvas text-bc-ink`}
            onClick={() => void copy({}, 'Copied: the copy is in the same column.')}
          >
            Copy this card
          </button>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={to}
            onChange={(e) => setTo(e.target.value)}
            aria-label="Move to project"
            className={`${fieldCls} max-w-xs`}
          >
            <option value="">Move to another project…</option>
            {(projects ?? [])
              .filter((p) => p.id !== board.id)
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
          </select>
          <button
            type="button"
            disabled={!to}
            className={`${chipCls} border-bc-line bg-bc-canvas text-bc-ink`}
            onClick={() =>
              void first(() => run((latest) => moveCardToProject(latest.id, Number(to), latest.version))).then(
                (ok) => ok && onGone(),
              )
            }
          >
            Move it (to its Triage)
          </button>
        </div>
        <MirrorTools card={card} projects={projects ?? []} first={first} run={run} onChanged={onMirrored} />
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            className="bc-checkbox"
            checked={!!card.template}
            onChange={(e) => {
              const on = e.target.checked;
              void run((latest) => updateCard(latest.id, { template: on, version: latest.version })).then(
                (ok) => ok && onChanged(on ? 'This card is a template now.' : 'This card is no longer a template.'),
              );
            }}
          />
          Card template: a starting point for new cards like it
        </label>
        {error && (
          <p role="alert" className="text-sm text-bc-unread">
            {error}
          </p>
        )}
      </div>
    </details>
  );
}

/** A checklist's name, being changed: saved on Enter, on leaving it and when it goes, naming
 *  the version it was opened at, so an agent's rename meanwhile is a conflict, not overwritten. */
function RenameChecklist({ list, group, onDone }: { list: Item; group: string; onDone: () => void }) {
  // Pinned: a refresh while it is open must not freshen the version.
  const [opened] = useState(list);
  const d = useDraft<Item, { title: string }>(`checklist:${list.id}`, {
    record: opened,
    open: (r) => ({ title: r.title }),
    payload: (f) => ({ title: f.title.trim() || undefined }),
    write: (fields, latest) => updateItem(latest.id, { ...fields, version: latest.version }),
    reload: async (latest) => (await getItem(latest.id)).recording,
    group,
  });
  const finish = async () => {
    if (await d.close()) onDone();
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void finish();
      }}
    >
      <input
        aria-label="Checklist name"
        value={d.draft.title}
        maxLength={500}
        autoFocus
        onChange={(e) => d.edit({ title: e.target.value })}
        onBlur={(e) => {
          // Only the window lost focus, or the way out is Close without saving or the conflict box.
          if (document.activeElement === e.currentTarget) return;
          if (e.relatedTarget instanceof Element && e.relatedTarget.closest('[data-discard], [role=alert]')) return;
          void finish();
        }}
        className="bc-input"
      />
      <SaveStatus
        status={d.status}
        errorMessage={d.error}
        className="ml-2"
        onRetry={d.retry ? () => void d.save() : undefined}
        onDiscard={() => {
          d.discard();
          onDone();
        }}
      />
      {d.conflict && (
        <ConflictNote
          onUseTheirs={() => {
            d.useTheirs();
            onDone();
          }}
          onKeepMine={d.keepMine}
        />
      )}
    </form>
  );
}

function Checklist({
  title,
  steps,
  hide,
  archived,
  group,
  add,
  complete,
  onStepChanged,
  toCard,
  list,
  onRenamed,
  archive,
}: {
  title: string;
  steps: Item[];
  hide: boolean;
  archived: boolean;
  group: string;
  add: (titles: string[]) => Promise<boolean>;
  complete: (step: Item) => Promise<unknown>;
  onStepChanged: (archived: boolean) => void;
  toCard: (step: Item) => Promise<void>;
  /** A named checklist: it can be renamed. */
  list?: Item;
  onRenamed?: () => void;
  /** `dropDrafts` runs once it is archived: what was being changed in it goes with it. */
  archive?: (dropDrafts: () => void) => Promise<boolean>;
}) {
  const [step, setStep] = useState('');
  const [editing, setEditing] = useState(false);
  // One add at a time; the box clears only if it still holds what was sent.
  const adding = useRef(false);
  const done = steps.filter((s) => s.completed).length;
  const total = steps.length;
  const shown = hide ? steps.filter((s) => !s.completed) : steps;
  const addSteps = async (titles: string[], sent = step) => {
    if (adding.current) return;
    adding.current = true;
    try {
      if (await add(titles)) setStep((now) => (now === sent ? '' : now));
    } finally {
      adding.current = false;
    }
  };
  return (
    <section aria-label={title}>
      <div className="flex items-center gap-2">
        {editing && list ? (
          <RenameChecklist
            list={list}
            group={group}
            onDone={() => {
              setEditing(false);
              onRenamed?.();
            }}
          />
        ) : (
          <h3 className="text-xs font-semibold text-bc-subtle">
            {list ? (
              <button type="button" onClick={() => setEditing(true)} aria-label={`Rename ${title}`}>
                {title}
              </button>
            ) : (
              title
            )}
          </h3>
        )}
        {archive && (
          <button
            type="button"
            className="ml-auto text-xs text-bc-blue underline"
            onClick={() => {
              if (!confirm(`Archive "${title}" and its subtasks?`)) return;
              // Its rename's and subtasks' drafts go with it, hidden rows' too: one left failed
              // would hold every action on the card.
              const keys = [...(list ? [`checklist:${list.id}`] : []), ...steps.map((s) => `step:${s.id}`)];
              void archive(() => keys.forEach((k) => discardDraft(k)));
            }}
          >
            Archive
          </button>
        )}
      </div>
      {total > 0 && (
        <div className="mt-1 flex items-center gap-2" aria-label={`${done} of ${total} subtasks done`}>
          <span className="w-8 text-right text-xs text-bc-subtle">{Math.round((100 * done) / total)}%</span>
          <span className="h-1.5 flex-1 overflow-hidden rounded bg-bc-wash">
            <span
              className={`block h-full ${done === total ? 'bg-[#1f845a]' : 'bg-bc-blue'}`}
              style={{ width: `${(100 * done) / total}%` }}
            />
          </span>
        </div>
      )}
      <ul className="mt-1 space-y-1">
        {shown.map((s) => (
          <SubtaskRow
            key={s.id}
            step={s}
            readOnly={archived}
            onToggle={() => void complete(s)}
            onChanged={onStepChanged}
            group={group}
            extra={
              !archived && (
                <button
                  type="button"
                  onClick={() => void toCard(s)}
                  aria-label={`Make "${s.title}" a card`}
                  className="py-1 text-xs text-bc-blue underline"
                >
                  Make it a card
                </button>
              )
            }
          />
        ))}
      </ul>
      {/* The server refuses new subtasks on an archived card: restore it first. */}
      {!archived && (
        <form
          className="mb-4 mt-1.5 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (step.trim()) void addSteps([step.trim()]);
          }}
        >
          <input
            value={step}
            onChange={(e) => setStep(e.target.value)}
            placeholder="Add a subtask… (paste a list to add several)"
            aria-label={list ? `New subtask in ${title}` : 'New subtask'}
            maxLength={500}
            className="bc-input py-1 text-sm"
            onPaste={(e) => {
              const lines = pastedTodos(e.clipboardData.getData('text'));
              if (lines.length < 2 || !confirm(`Add ${lines.length} subtasks, one for each line?`)) return;
              e.preventDefault();
              void addSteps(lines);
            }}
          />
          <button type="submit" className="bc-btn bc-btn-sm" disabled={!step.trim()}>
            Add
          </button>
        </form>
      )}
    </section>
  );
}

const CHECKLIST_CHANGED =
  'This checklist changed somewhere else (your AI, or another device). Showing the latest; make your change again.';

const HIDE_KEY = 'bc-hide-checked';
const hiddenChecked = () => {
  try {
    return localStorage.getItem(HIDE_KEY) === '1';
  } catch {
    return false;
  }
};

/** A card's subtasks (Trello's checklist handling: a progress bar, hide checked items,
 * paste several at once, make one a card of its own), boosts and comments. */
function CardThread({
  card,
  position,
  group,
  first,
  onCardsChanged,
}: {
  card: Card;
  position: number;
  group: string;
  first: First;
  onCardsChanged: () => void;
}) {
  const cardId = card.id,
    boardId = card.board_id;
  const [thread, setThread] = useState<Awaited<ReturnType<typeof cardThread>> | null>(null);
  const [addingChecklist, setAddingChecklist] = useState(false);
  const [checklistName, setChecklistName] = useState('Checklist');
  const [hide, setHide] = useState(hiddenChecked);
  const [error, setError] = useState('');
  const { me, reload: reloadPeople } = usePeople();
  const load = () => {
    cardThread(cardId).then(setThread, () => {});
  };
  useEffect(load, [cardId]);
  if (!thread) return null;
  const fail = (e: unknown) => setError(apiErrorMessage(e, 'That did not work.'));
  const refreshSteps = () => {
    load();
    onCardsChanged();
  };
  const onStepChanged = (archived: boolean) => {
    setError('');
    if (archived) refreshSteps();
    else load();
  };
  // Checking off the last subtask can set off a "subtasks done" rule that completes the
  // card, whose repeat is made from what is saved: the card's edits go first.
  const complete = (s: Item) =>
    first(() =>
      completeItem(s.id, !s.completed).then(
        () => {
          refreshSteps();
          return true;
        },
        (e) => {
          fail(e);
          return false;
        },
      ),
    );
  // Names the version it was read at, like the card's own fields: a stale archive never
  // goes over an agent's change (409). It shows the latest instead.
  const archiveChecklist = async (list: Item, dropDrafts: () => void) => {
    try {
      await updateItem(list.id, { status: 'archived', version: list.version });
      dropDrafts();
      setError('');
      load();
      // The board's tile counts subtasks: an archived checklist's leave it.
      onCardsChanged();
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        load();
        setError(CHECKLIST_CHANGED);
        return true;
      }
      fail(e);
      return false;
    }
  };
  const addSteps = async (titles: string[], checklistId?: number) => {
    let added = false;
    try {
      for (const title of titles) {
        await createItem(
          boardId,
          'step',
          { title: title.slice(0, 500) },
          checklistId ? { parent_id: checklistId } : { card_id: cardId },
        );
        added = true;
      }
      setError('');
      return true;
    } catch (e) {
      setError(apiErrorMessage(e, 'Not all of them were added.'));
      return false;
    } finally {
      if (added) refreshSteps();
    }
  };
  // Trello's "Convert to card": a card just below this one, with the subtask's people and date;
  // the subtask is archived. simplification: three writes, not one transaction; a failure
  // midway leaves both, which shows and is undone by hand.
  const toCard = async (s: Item) => {
    try {
      const made = await createCard(boardId, card.column_id, s.title, position + 1);
      const ids = (s.assignees ?? []).map((p) => p.id);
      // In the same section too: below a held card is On Hold.
      const extra = {
        ...(s.due_on ? { due_date: s.due_on } : {}),
        ...(ids.length ? { assignee_ids: ids } : {}),
        ...(card.on_hold ? { on_hold: true } : {}),
      };
      if (Object.keys(extra).length) await updateCard(made.id, extra);
      await updateItem(s.id, { status: 'archived' });
      setError('');
    } catch (e) {
      setError(apiErrorMessage(e, 'Could not make it a card.'));
    }
    refreshSteps();
  };
  const toggleHide = () => {
    setHide(!hide);
    try {
      localStorage.setItem(HIDE_KEY, hide ? '0' : '1');
    } catch {
      /* fine: a private window remembers nothing */
    }
  };
  const done = thread.subtasks.filter((s) => s.completed).length;
  return (
    <div className="mt-4">
      <div className="flex items-center gap-2">
        {done > 0 && (
          <button type="button" onClick={toggleHide} className="ml-auto text-xs text-bc-blue underline">
            {hide ? `Show checked items (${done})` : 'Hide checked items'}
          </button>
        )}
      </div>
      <Checklist
        title="Subtasks"
        steps={thread.subtasks.filter((s) => s.parent_id == null)}
        hide={hide}
        archived={card.status === 'archived'}
        add={(titles) => addSteps(titles)}
        complete={complete}
        onStepChanged={onStepChanged}
        toCard={toCard}
        group={group}
      />
      {(thread.checklists ?? []).map((list) => (
        <Checklist
          key={list.id}
          title={list.title}
          steps={thread.subtasks.filter((s) => s.parent_id === list.id)}
          hide={hide}
          archived={card.status === 'archived'}
          add={(titles) => addSteps(titles, list.id)}
          complete={complete}
          onStepChanged={onStepChanged}
          toCard={toCard}
          group={group}
          list={list}
          onRenamed={load}
          archive={(dropDrafts) => archiveChecklist(list, dropDrafts)}
        />
      ))}
      {card.status === 'archived' ? null : addingChecklist ? (
        <form
          className="mb-4 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (checklistName.trim())
              void createItem(boardId, 'checklist', { title: checklistName.trim() }, { card_id: cardId }).then(() => {
                setAddingChecklist(false);
                setChecklistName('Checklist');
                setError('');
                load();
              }, fail);
          }}
        >
          <input
            aria-label="New checklist name"
            className="bc-input"
            maxLength={500}
            value={checklistName}
            onChange={(e) => setChecklistName(e.target.value)}
          />
          <button type="submit" className="bc-btn bc-btn-sm" disabled={!checklistName.trim()}>
            Create checklist
          </button>
        </form>
      ) : (
        <button type="button" className="bc-btn bc-btn-sm mb-4" onClick={() => setAddingChecklist(true)}>
          Add checklist
        </button>
      )}
      {error && (
        <p role="alert" className="text-sm text-bc-unread">
          {error}
        </p>
      )}
      <Boosts
        boosts={thread.boosts}
        onBoost={(c) => boostCard(cardId, c).then(load)}
        onRemove={(b) => removeBoost(b).then(load)}
      />
      <Comments
        comments={thread.comments}
        me={me}
        onAdd={(t) =>
          commentOnCard(cardId, t).then(() => {
            reloadPeople();
            load();
          })
        }
        onBoost={(cid, c) => boostItem(cid, c).then(load)}
        onRemoveBoost={(b) => removeBoost(b).then(load)}
      />
    </div>
  );
}

const fieldCls =
  'w-full rounded-lg border border-bc-line bg-bc-wash px-3 py-2 text-base sm:text-sm text-bc-ink focus:border-bc-blue focus:outline-none';
const chipCls = 'rounded-lg border px-3 py-1.5 text-sm font-heading disabled:opacity-40';

interface Props {
  card: Card;
  board: Board;
  onClose: () => void;
  /** Reload the board; resolves to it (or null when that failed). */
  reload: () => Promise<Board | null>;
  /** The project's card buttons (automation.py): pressing one acts on this card. */
  buttons?: Rule[];
}

/** Who the card is for: people as chips (as saved), a select to add someone; each pick
 *  starts from `ids`, the draft, so a second pick before the first's answer keeps both. */
function Assignees({
  card,
  ids,
  disabled,
  onSave,
}: {
  card: Card;
  ids: (number | string)[];
  disabled: boolean;
  onSave: (ids: (number | string)[]) => void;
}) {
  const { people } = usePeople();
  const on = (card.assignees ?? []).filter((a) => ids.includes(a.id));
  return (
    <div className="mt-4">
      <p className="text-xs font-heading font-semibold text-bc-subtle">Assigned to</p>
      <div className="mt-1 flex flex-wrap items-center gap-1.5">
        {on.map((a) => (
          <span
            key={a.id}
            className="inline-flex items-center gap-1 rounded-full bg-bc-wash py-0.5 pl-0.5 pr-2 text-sm"
          >
            <Avatar person={a} size={20} />
            {a.name}
            {!disabled && (
              <button
                type="button"
                aria-label={`Unassign ${a.name}`}
                className="text-bc-faint hover:text-bc-ink"
                onClick={() => onSave(ids.filter((i) => i !== a.id))}
              >
                ×
              </button>
            )}
          </span>
        ))}
        {!disabled && (
          <select
            value=""
            aria-label="Assign someone"
            className="rounded-lg border border-bc-line bg-bc-canvas px-2 py-1 text-sm"
            onChange={(e) => {
              if (e.target.value) onSave([...ids, e.target.value === 'me' ? 'me' : Number(e.target.value)]);
            }}
          >
            <option value="">{on.length ? 'Add someone…' : 'Assign someone…'}</option>
            {people.length === 0 && <option value="me">Me</option>}
            {people
              .filter((p) => !ids.includes(p.id))
              .map((p) => (
                <option key={p.id} value={p.kind === 'me' ? 'me' : p.id}>
                  {p.name}
                  {p.kind === 'ai' ? ' (AI)' : ''}
                </option>
              ))}
          </select>
        )}
      </div>
    </div>
  );
}

/** The project's labels as toggles; typing a new name makes a new label. */
function Labels({
  on: draft,
  board,
  disabled,
  onEdit,
  onSave,
}: {
  /** The draft's labels: ids, and names not made yet. */
  on: (number | string)[];
  board: Board;
  disabled: boolean;
  /** Change the draft without saving. */
  onEdit: (ids: (number | string)[]) => void;
  /** Resolves to true once saved. */
  onSave: (ids: (number | string)[]) => Promise<boolean>;
}) {
  // A refused name left in the draft (opened again) is back in the box.
  const [name, setName] = useState(() => draft.find((x) => typeof x === 'string') ?? '');
  // A new label on its way: nothing else here changes until it is answered, so a pick cannot
  // drop it and the box still holds what was sent.
  const [sending, setSending] = useState(false);
  const busy = useRef(false);
  // A name still in the draft was refused (a saved one comes back as an id): the next pick
  // leaves it out. It stays in the box to be corrected.
  const on = draft.filter((x) => typeof x === 'number');
  const all = board.labels ?? [];
  return (
    <div className="mt-4">
      <p className="text-xs font-heading font-semibold text-bc-subtle">Labels</p>
      <div className="mt-1 flex flex-wrap items-center gap-1.5">
        {all.map((l) => (
          <button
            key={l.id}
            type="button"
            disabled={disabled || sending}
            aria-pressed={on.includes(l.id)}
            onClick={() => void onSave(on.includes(l.id) ? on.filter((i) => i !== l.id) : [...on, l.id])}
            className={`bc-c-${l.color} rounded px-2 py-0.5 text-sm font-semibold ${on.includes(l.id) ? 'text-white ring-2 ring-bc-ink' : 'text-white opacity-50'}`}
            style={{ background: 'var(--c)' }}
          >
            {l.name || l.color}
          </button>
        ))}
        {!disabled && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const sent = name.trim();
              if (!sent || busy.current) return;
              // Cleared only once it is made.
              busy.current = true;
              setSending(true);
              void onSave([...on, sent])
                .then((ok) => ok && setName(''))
                .finally(() => {
                  busy.current = false;
                  setSending(false);
                });
            }}
          >
            <input
              value={name}
              readOnly={sending}
              onChange={(e) => {
                setName(e.target.value);
                // A refused name follows the box: Try again sends what is there now, and an
                // emptied box drops it.
                const now = e.target.value.trim();
                if (on.length < draft.length) onEdit(now ? [...on, now] : on);
              }}
              placeholder="+ New label"
              aria-label="New label"
              maxLength={100}
              className="w-28 rounded-lg border border-bc-line bg-bc-canvas px-2 py-0.5 text-sm"
            />
          </form>
        )}
      </div>
    </div>
  );
}

interface CardForm {
  title: string;
  notes: string;
  starts_on: string;
  due_date: string;
  assignee_ids: (number | string)[];
  labels: (number | string)[];
  cover: string;
  repeat: string;
  on_hold: boolean;
}

const cardForm = (c: Card): CardForm => ({
  title: c.title,
  notes: c.notes,
  starts_on: c.starts_on ?? '',
  due_date: c.due_date ?? '',
  assignee_ids: (c.assignees ?? []).map((a) => a.id),
  labels: (c.labels ?? []).map((l) => l.id),
  cover: c.cover ?? '',
  repeat: c.repeat ?? '',
  on_hold: !!c.on_hold,
});

const cardPayload = (f: CardForm) => ({
  title: f.title.trim() || undefined,
  notes: f.notes,
  starts_on: f.starts_on || null,
  due_date: f.due_date || null,
  assignee_ids: f.assignee_ids,
  labels: f.labels,
  cover: f.cover,
  repeat: f.repeat || null,
  on_hold: f.on_hold,
});

export function CardSheet({ card: opened, board, onClose, reload, buttons = [] }: Props) {
  const key = `card:${opened.id}`;
  // The card's own draft and its subtasks' and checklists': what an action saves first.
  const group = key;
  const d = useDraft<Card, CardForm>(key, {
    record: opened,
    open: cardForm,
    payload: cardPayload,
    write: (fields, latest) => updateCard(latest.id, { ...fields, version: latest.version }),
    // Finds an archived card too, which the board does not have.
    reload: (latest) => getCard(latest.id),
    text: () => ['title', 'notes'],
    // The server names each person and label by id (a new label's name becomes one).
    settle: (_, sent) => ['assignee_ids', 'labels'].filter((k) => k in sent),
    group,
    // The board behind shows each write; not awaited, so the next save does not wait for it.
    onSaved: () => void reload(),
  });
  const card = d.latest;
  const form = d.draft;
  const [note, setNote] = useState('');
  const titleId = useId();
  const notesId = useId();
  const dueId = useId();
  const archived = card.status === 'archived';
  // From an action (Done, a move, archive, a copy, a card button, a subtask check-off) until its
  // answer: a repeating card makes its next one from what is saved as it lands in Done, so what
  // is typed is saved first and nothing more can be typed until then.
  const [locked, setLocked] = useState(false);
  const busy = useRef(false);
  const first: First = async (act) => {
    if (busy.current) return false;
    busy.current = true;
    setLocked(true);
    setNote('');
    try {
      if (await flushDrafts(group)) return await act();
      setNote(
        'That wasn’t done: an edit on this card isn’t saved yet. Finish it first (a subtask’s Edit opens it again).',
      );
      return false;
    } finally {
      busy.current = false;
      setLocked(false);
    }
  };
  /** First save what is typed, then this action in turn. */
  const act = (action: (latest: Card) => Promise<Card>) => first(() => d.run(action));

  // The subtasks' and checklists' drafts too: one left unsaved would hold every action on the
  // card later, from the board as well.
  const close = async () => {
    if (busy.current) return;
    setNote('');
    if (await flushDrafts(group)) onClose();
    else if (await d.close()) setNote('A subtask or checklist edit isn’t saved yet. Finish it first.');
  };
  const closeRef = useRef(close);
  useEffect(() => {
    closeRef.current = close;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) void closeRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  /** A pick (people, labels, cover, repeat, on hold) saves at once. */
  const pick = (patch: Partial<CardForm>) => {
    d.edit(patch);
    void d.save(...Object.keys(patch));
  };
  const move = (columnId: number, position?: Position) =>
    act((latest) => moveCard(latest.id, columnId, position, undefined, latest.version));

  const column = board.columns.find((c) => c.id === card.column_id);
  const index = column?.cards.findIndex((c) => c.id === card.id) ?? -1;
  const by = card.source === 'agent' ? card.source_client || 'an AI tool' : 'you';
  const age = formatAge(card.created_at);

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center"
      onClick={() => void close()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="max-h-[92vh] w-full overflow-y-auto rounded-t-2xl bg-bc-canvas p-4 text-bc-ink shadow-xl sm:max-w-2xl sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <fieldset disabled={locked} className="min-w-0">
          {form.cover && (
            <div
              className={`bc-c-${form.cover} -mx-4 -mt-4 mb-3 h-8 rounded-t-2xl`}
              style={{ background: 'var(--c)' }}
            />
          )}
          <div className="flex items-start gap-2">
            {!archived && (
              <input
                type="checkbox"
                className="bc-checkbox mt-2.5"
                checked={!!card.completed}
                aria-label={card.completed ? 'Completed: re-open it' : 'Mark complete (moves it to Done)'}
                onChange={() =>
                  void act((latest) => updateCard(latest.id, { completed: !latest.completed, version: latest.version }))
                }
              />
            )}
            <label htmlFor={titleId} className="sr-only">
              Title
            </label>
            <input
              id={titleId}
              value={form.title}
              maxLength={500}
              disabled={archived}
              onChange={(e) => d.edit({ title: e.target.value })}
              onBlur={(e) => d.leave(e, 'title')}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur();
              }}
              className="min-w-0 flex-1 rounded-lg bg-transparent px-1 py-1 font-heading text-lg font-bold text-bc-ink focus:bg-bc-wash focus:outline-none"
            />
            <button
              type="button"
              onClick={() => void close()}
              aria-label="Close"
              className="rounded-lg px-2 py-1 text-xl leading-none text-bc-subtle hover:text-bc-ink"
            >
              &times;
            </button>
          </div>
          <p className="px-1 text-xs text-bc-subtle">
            {archived ? 'Archived' : `In ${card.column_name}`} &middot; added by {by}{' '}
            {age === 'today' ? 'today' : `${age} ago`}
          </p>
          {d.conflict && <ConflictNote onUseTheirs={d.useTheirs} onKeepMine={d.keepMine} />}

          {!archived && (
            <div className="mt-4">
              <p className="text-xs font-heading font-semibold text-bc-subtle">Move along to…</p>
              <div className="mt-1 flex flex-wrap gap-2">
                {board.columns.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    disabled={c.id === card.column_id}
                    onClick={() => void move(c.id)}
                    className={`${chipCls} ${
                      c.id === card.column_id
                        ? 'border-bc-blue bg-bc-wash text-bc-ink'
                        : 'border-bc-line bg-bc-canvas text-bc-ink hover:bg-bc-wash'
                    }`}
                  >
                    {c.name}
                  </button>
                ))}
                {/* Through a wormhole: to a column of another project; the card leaves this table. */}
                {board.wormholes?.map((w) => (
                  <button
                    key={`w${w.id}`}
                    type="button"
                    onClick={() =>
                      void move(w.column_id).then((ok) => {
                        if (ok) onClose();
                      })
                    }
                    className={`${chipCls} border-dashed border-bc-line bg-bc-canvas text-bc-ink hover:bg-bc-wash`}
                  >
                    🌀 {w.project_name} › {w.column_name}
                  </button>
                ))}
              </div>
              <div className="mt-2 flex gap-2">
                <button
                  type="button"
                  disabled={index <= 0}
                  onClick={() => void move(card.column_id, 'top')}
                  className={`${chipCls} border-bc-line bg-bc-canvas text-bc-ink`}
                >
                  To the top
                </button>
                <button
                  type="button"
                  disabled={index < 0 || index >= (column?.cards.length ?? 0) - 1}
                  onClick={() => void move(card.column_id, 'bottom')}
                  className={`${chipCls} border-bc-line bg-bc-canvas text-bc-ink`}
                >
                  To the bottom
                </button>
                {column?.has_on_hold && (
                  <button
                    type="button"
                    onClick={() => pick({ on_hold: !form.on_hold })}
                    aria-pressed={form.on_hold}
                    className={`${chipCls} ${form.on_hold ? 'border-bc-blue bg-bc-today' : 'border-bc-line bg-bc-canvas'} text-bc-ink`}
                  >
                    {form.on_hold ? 'On hold: take it off' : 'Put on hold'}
                  </button>
                )}
              </div>
            </div>
          )}

          {!archived && buttons.length > 0 && (
            <div className="mt-3 flex flex-wrap gap-2" aria-label="Card buttons">
              {buttons.map((b) => (
                <button
                  key={b.id}
                  type="button"
                  className={`${chipCls} border-bc-blue bg-bc-canvas text-bc-ink hover:bg-bc-wash`}
                  onClick={() =>
                    void act(async (latest) => {
                      await pressRule(b.id, latest.id);
                      return getCard(latest.id);
                    })
                  }
                >
                  ▶ {b.name}
                </button>
              ))}
            </div>
          )}

          <Assignees
            card={card}
            ids={form.assignee_ids}
            disabled={archived}
            onSave={(ids) => pick({ assignee_ids: ids })}
          />

          <div className="mt-4 flex flex-wrap gap-4">
            {/* Saved on leaving: a date input reports a whole date after each digit of the year. */}
            <div>
              <label htmlFor={`${dueId}-start`} className="block text-xs font-heading font-semibold text-bc-subtle">
                Starts
              </label>
              <input
                id={`${dueId}-start`}
                type="date"
                value={form.starts_on}
                disabled={archived}
                onChange={(e) => d.edit({ starts_on: e.target.value })}
                onBlur={(e) => d.leave(e, 'starts_on')}
                className={`${fieldCls} mt-1 max-w-[12rem]`}
              />
            </div>
            <div>
              <label htmlFor={dueId} className="block text-xs font-heading font-semibold text-bc-subtle">
                Due
              </label>
              <input
                id={dueId}
                type="date"
                value={form.due_date}
                disabled={archived}
                onChange={(e) => d.edit({ due_date: e.target.value })}
                onBlur={(e) => d.leave(e, 'due_date')}
                className={`${fieldCls} mt-1 max-w-[12rem]`}
              />
            </div>
          </div>

          {!archived && (
            <div className="mt-4">
              <label className="block text-xs font-heading font-semibold text-bc-subtle">
                Repeats
                <select
                  value={form.repeat}
                  onChange={(e) => pick({ repeat: e.target.value })}
                  className={`${fieldCls} mt-1 max-w-[14rem]`}
                >
                  {REPEATS.map(([v, l]) => (
                    <option key={v} value={v}>
                      {l}
                    </option>
                  ))}
                </select>
              </label>
              {form.repeat && (
                <p className="mt-1 text-xs text-bc-subtle">Finishing it adds the next one where it is now.</p>
              )}
            </div>
          )}

          <Labels
            on={form.labels}
            board={board}
            disabled={archived}
            onEdit={(ids) => d.edit({ labels: ids })}
            onSave={(ids) => {
              d.edit({ labels: ids });
              return d.save('labels');
            }}
          />

          {!archived && (
            <details className="mt-4">
              <summary className="cursor-pointer text-xs font-heading font-semibold text-bc-subtle">
                Cover colour
              </summary>
              <div className="mt-2">
                <ColorPicker value={form.cover} onChange={(c) => pick({ cover: c })} />
              </div>
            </details>
          )}

          <label htmlFor={notesId} className="mt-4 block text-xs font-heading font-semibold text-bc-subtle">
            Notes
          </label>
          <textarea
            id={notesId}
            value={form.notes}
            rows={8}
            maxLength={20000}
            disabled={archived}
            onChange={(e) => d.edit({ notes: e.target.value })}
            onBlur={(e) => d.leave(e, 'notes')}
            placeholder="Details, links, the plan. Your AI adds its updates here too."
            className={`${fieldCls} mt-1 font-mono text-[13px] leading-relaxed`}
          />

          {note && (
            <p role="alert" className="mt-2 text-sm text-bc-unread">
              {note}
            </p>
          )}

          {!archived && (
            <CardTools
              card={card}
              board={board}
              first={first}
              run={d.run}
              onMirrored={setNote}
              onGone={() => {
                void reload();
                onClose();
              }}
              onChanged={(msg) => {
                setNote(msg);
                void reload().then((b) => {
                  const fresh = b?.columns.flatMap((c) => c.cards).find((c) => c.id === card.id);
                  if (fresh) takeDraft(key, fresh);
                });
              }}
            />
          )}

          <CardThread card={card} position={index} group={group} first={first} onCardsChanged={reload} />

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() =>
                void act((latest) =>
                  updateCard(latest.id, { status: archived ? 'active' : 'archived', version: latest.version }),
                ).then((ok) => {
                  if (ok && !archived) onClose();
                })
              }
              className={`${chipCls} border-bc-line bg-bc-canvas text-bc-subtle hover:text-bc-ink`}
            >
              {archived ? 'Restore card' : 'Archive card'}
            </button>
            <SaveStatus
              status={d.status}
              errorMessage={d.error}
              className="ml-auto"
              onRetry={d.retry ? () => void d.save() : undefined}
              onDiscard={() => {
                d.discard();
                onClose();
              }}
            />
            <button
              type="button"
              onClick={() => void close()}
              className={`${chipCls} border-transparent bg-bc-blue text-white hover:opacity-90`}
            >
              Close
            </button>
          </div>
        </fieldset>
      </div>
    </div>
  );
}
