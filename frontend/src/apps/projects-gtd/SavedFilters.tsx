import { useRef, useState } from 'react';
import { apiErrorMessage } from '../../core/api/client';
import { removeFilter, saveFilter } from './api';
import { saveInOrder } from './Background';
import type { Filter, SavedFilter } from './types';

function equal(a: Filter, b: Filter): boolean {
  return (
    a.text === b.text &&
    a.person === b.person &&
    a.label === b.label &&
    a.due === b.due &&
    (a.done ?? '') === (b.done ?? '')
  );
}

export function SavedFilters({
  boardId,
  saved,
  filter,
  canEdit,
  onApply,
  onSaved,
  onError,
}: {
  boardId: number;
  saved: SavedFilter[];
  filter: Filter;
  canEdit: boolean;
  onApply: (filter: Filter) => void;
  onSaved: (saved: SavedFilter[]) => void;
  onError: (message: string) => void;
}) {
  const [chosen, setChosen] = useState('');
  const [pending, setPending] = useState(false);
  const writing = useRef(false);
  const matching = saved.filter((entry) => equal(entry.filter, filter));
  const name = matching.find((entry) => entry.name === chosen)?.name ?? matching[0]?.name ?? '';
  const nonempty = Boolean(filter.text || filter.person || filter.label || filter.due || filter.done);

  async function write(save: boolean) {
    if (writing.current) return;
    const target = save ? window.prompt('Name this filter') : name;
    if (target === null) return;
    writing.current = true;
    setPending(true);
    onError(''); // an earlier failure is over once the person tries again
    try {
      // Queued outside the page, so leaving and coming back mid-write loads the board after it.
      await saveInOrder(`filters:${boardId}`, async () => {
        onSaved(await (save ? saveFilter(boardId, target, filter) : removeFilter(boardId, target)));
      });
      setChosen(save ? target.trim() : '');
    } catch (error) {
      onError(apiErrorMessage(error, 'Could not update saved filters'));
    } finally {
      writing.current = false;
      setPending(false);
    }
  }

  return (
    <>
      {saved.length > 0 && (
        <select
          className="bc-input w-auto max-w-52 py-1.5 text-[14px]"
          aria-label="Saved filters"
          value={name}
          disabled={pending}
          onChange={(event) => {
            const entry = saved.find((item) => item.name === event.target.value);
            if (entry) {
              setChosen(entry.name);
              onApply(entry.filter);
            }
          }}
        >
          <option value="">Saved filters…</option>
          {saved.map((entry) => (
            <option key={entry.name} value={entry.name}>
              {entry.name}
            </option>
          ))}
        </select>
      )}
      {canEdit && nonempty && (
        <button
          type="button"
          className="bc-btn bc-btn-sm text-[14px]"
          disabled={pending}
          onClick={() => void write(true)}
        >
          Save filter
        </button>
      )}
      {canEdit && name && (
        <button
          type="button"
          className="bc-btn bc-btn-sm text-[14px]"
          aria-label={`Remove saved filter ${name}`}
          disabled={pending}
          onClick={() => void write(false)}
        >
          Remove
        </button>
      )}
    </>
  );
}
