import { useMemo, useState } from 'react';
import { SearchFilterBar } from '../../shared/search';
import { listTodos } from './api';
import { TodoEditSheet } from './components/TodoEditSheet';
import { useListLoad, useRowActions } from './hooks';
import { EmptyState, LoadFailed, LoadingRows, TodoShell } from './TodoShell';
import { useTodoSort } from './TodoSort';
import type { Todo } from './types';
import { useTodoMeta } from './useTodoMeta';
import { formatAge, matchesFilter } from './util';

/** Waiting-for + delegated, each row carrying its context and its age — the
 * number that tells you a follow-up is overdue. One-click reactivate to Next.
 * These rows are hand-built rather than TodoRow (they carry the age chip and
 * the reactivate button instead of a done checkbox), which is why the context
 * chip TodoRow already renders has to be repeated here.
 *
 * Two fixed sections fed by two separate fetches, filtered through the shared
 * `SearchFilterBar`, page-owns-state. */
export function WaitingPage() {
  // Taken in together, so a todo that moved between the sections is never in both, or neither.
  const [lists, setLists] = useState<[Todo[], Todo[]] | null>(null);
  const { failed, reload } = useListLoad(
    () =>
      Promise.all([listTodos({ status: 'waiting_for', limit: 500 }), listTodos({ status: 'delegated', limit: 500 })]),
    setLists,
  );
  const [waiting, delegated] = lists ?? [null, null];
  const { setStatus, after } = useRowActions(reload);
  const { projects, filters } = useTodoMeta();
  const { sorted, sortControl } = useTodoSort('waiting');
  const [search, setSearch] = useState('');
  const [editTodo, setEditTodo] = useState<Todo | null>(null);

  const loading = lists === null;

  const memoWaiting = useMemo(() => (waiting ?? []).filter((t) => matchesFilter(t, search)), [waiting, search]);
  const memoDelegated = useMemo(() => (delegated ?? []).filter((t) => matchesFilter(t, search)), [delegated, search]);

  const section = (title: string, items: Todo[]) => (
    <section>
      <h2 className="mb-2 text-xs font-heading font-bold uppercase tracking-wide text-muted">
        {title} ({items.length})
      </h2>
      {items.length === 0 ? (
        <p className="text-sm text-muted">Nothing here.</p>
      ) : (
        <div className="space-y-2">
          {sorted(items).map((t) => (
            <div key={t.id} className="flex items-start gap-3 rounded-xl border border-line-faint bg-cream px-3 py-2.5">
              <button type="button" onClick={() => setEditTodo(t)} className="min-w-0 flex-1 text-left">
                {/* The title wraps in full; the notes stay a one-line preview,
                    which is what the age chip beside it is scanned against. */}
                <p className="text-sm break-words text-charcoal">{t.title}</p>
                {t.notes && <p className="truncate text-xs text-muted">{t.notes}</p>}
              </button>
              {t.context && (
                <span className="shrink-0 rounded-full bg-sand px-2 py-0.5 text-xs text-muted">{t.context}</span>
              )}
              <span
                className="shrink-0 rounded-full bg-sand px-2 py-0.5 text-xs text-muted"
                title="Time since last touched"
              >
                {formatAge(t.updated_at)}
              </span>
              <button
                type="button"
                onClick={() => void setStatus(t, 'next_action')}
                className="shrink-0 rounded-lg border border-line px-2.5 py-1.5 text-xs font-heading text-charcoal hover:bg-sand"
                title="Reactivate as a next action"
              >
                → Next
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );

  return (
    <TodoShell active="waiting" onAdded={reload}>
      <SearchFilterBar
        query={search}
        onQueryChange={setSearch}
        placeholder="Search list…"
        trailing={sortControl}
        visibleCount={memoWaiting.length + memoDelegated.length}
        totalCount={(waiting?.length ?? 0) + (delegated?.length ?? 0)}
        countNoun="item"
        active={search.trim() !== ''}
        activeFacetCount={0}
        onClear={() => setSearch('')}
      />
      {failed && <LoadFailed retry={reload} />}
      {!failed && loading && <LoadingRows />}
      {!failed && !loading && memoWaiting.length + memoDelegated.length === 0 && !search && (
        <EmptyState title="Nothing waiting" hint="Items blocked on someone else land here from triage." />
      )}
      {!failed && !loading && (
        <div className="space-y-6">
          {section('Waiting for', memoWaiting)}
          {section('Delegated', memoDelegated)}
        </div>
      )}
      {editTodo && (
        <TodoEditSheet
          todo={editTodo}
          projects={projects}
          contexts={filters?.contexts ?? []}
          onClose={() => setEditTodo(null)}
          onSaved={after}
        />
      )}
    </TodoShell>
  );
}
