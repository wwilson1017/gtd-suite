// Projects GTD — a card mirrored onto another project's Card Table: a placement
// of the one card, always read from its home. Removing a mirror archives the placement.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { apiErrorMessage } from '../../core/api/client';
import { inTurn } from '../../shared/autosave/useDraft';
import { mirrorCard } from './api';
import type { First, Run } from './CardSheet';
import type { Board, BoardSummary, Card, Column } from './types';
import { day, dueTone, Menu } from './ui';

function mirrorTargets(projects: BoardSummary[], card: Card): BoardSummary[] {
  return projects.filter((p) => p.id !== card.board_id && !card.mirrors?.some((m) => m.project_id === p.id));
}

// simplification: a mirror moves by its menu; drag and drop, selection and the Table view are the column's own cards only
export function MirrorList({
  mirrors,
  column,
  board,
  today,
  reload,
  setError,
}: {
  mirrors: Card[];
  column: Column;
  board: Board;
  today: string;
  reload: () => Promise<unknown>;
  setError: (error: string) => void;
}) {
  if (!mirrors.length) return null;
  const change = async (card: Card, to: { column_id?: number; remove?: boolean }) => {
    try {
      // The sheet keeps a copy of a card just saved, and a mirror leaves the card's version alone.
      await inTurn(`card:${card.id}`, () => mirrorCard(card.id, { project_id: board.id, ...to }));
    } catch (e) {
      setError(apiErrorMessage(e, 'Could not change the mirror.'));
    }
    await reload();
  };
  return (
    <ul className="mt-2 flex flex-col gap-2" aria-label="Mirrored cards">
      {mirrors.map((card) => (
        <li key={card.id} className="rounded-lg border border-dashed border-bc-line bg-bc-canvas p-3 shadow-sm">
          <div className="flex items-start gap-1">
            <Link to={`/p/${card.board_id}/cards?card=${card.id}`} className="min-w-0 flex-1 text-[15px]">
              <span
                className={`block break-words ${card.completed ? 'text-bc-subtle line-through decoration-bc-faint' : ''}`}
              >
                {card.title}
              </span>
              {card.due_date && (
                <span
                  className={`mt-2 inline-block rounded px-1.5 py-0.5 text-xs font-semibold ${dueTone(card.due_date, !!card.completed, today)}`}
                >
                  {day(card.due_date)}
                </span>
              )}
              <span className="mt-2 block text-xs text-bc-subtle">
                🪞 {card.board_name} › {card.column_name}
              </span>
            </Link>
            {board.status === 'active' && (
              <Menu
                label={`Mirror of ${card.title} options`}
                items={[
                  ...board.columns
                    .filter((c) => c.id !== column.id && c.kind !== 'done')
                    .map((c) => ({
                      label: `Move to ${c.name}`,
                      onClick: () => void change(card, { column_id: c.id }),
                    })),
                  { label: 'Remove from this board', danger: true, onClick: () => void change(card, { remove: true }) },
                ]}
              />
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}

export function MirrorTools({
  card,
  projects,
  first,
  run,
  onChanged,
}: {
  card: Card;
  projects: BoardSummary[];
  first: First;
  run: Run;
  onChanged: (note: string) => void;
}) {
  const [project, setProject] = useState('');
  const [column, setColumn] = useState('');
  const columns = projects.find((p) => String(p.id) === project)?.columns ?? [];
  const change = (to: Parameters<typeof mirrorCard>[1]) => first(() => run((latest) => mirrorCard(latest.id, to)));
  const add = async () => {
    if (await change({ project_id: Number(project), column_id: column ? Number(column) : undefined })) {
      onChanged('The card now appears on both boards.');
      setProject('');
      setColumn('');
    }
  };
  const remove = async (project_id: number) => {
    if (await change({ project_id, remove: true })) onChanged('The mirror is off that board.');
  };
  return (
    <div className="space-y-2">
      {(card.mirrors ?? []).map((m) => (
        <div key={m.project_id} className="flex flex-wrap items-center gap-2">
          <span>
            Also on {m.project_name} › {m.column_name}
          </span>
          <button type="button" className="bc-btn" onClick={() => void remove(m.project_id)}>
            Remove
          </button>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="Mirror on project"
          className="bc-input w-auto"
          value={project}
          onChange={(e) => {
            setProject(e.target.value);
            setColumn('');
          }}
        >
          <option value="">Mirror on another project…</option>
          {mirrorTargets(projects, card).map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        {project && (
          <select
            aria-label="Mirror column"
            className="bc-input w-auto"
            value={column}
            onChange={(e) => setColumn(e.target.value)}
          >
            <option value="">{columns.find((c) => c.kind === 'triage')?.name ?? 'Triage'}</option>
            {columns
              .filter((c) => c.kind !== 'done' && c.kind !== 'triage')
              .map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
          </select>
        )}
        <button type="button" className="bc-btn" disabled={!project} onClick={() => void add()}>
          Mirror it there
        </button>
      </div>
    </div>
  );
}
