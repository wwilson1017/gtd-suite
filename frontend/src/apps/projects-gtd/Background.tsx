// A board's background is a palette colour or a gradient of two (backend/boards.py BACKGROUNDS).
import { COLORS } from './ui';

export const GRADIENTS = ['sunset', 'ocean', 'meadow', 'dusk'] as const;

// One queue per board, kept outside the page so leaving and coming back keeps the tap order.
// A board's saved filters have their own, `filters:<id>`.
// A queue is dropped once its newest save settles.
const queues = new Map<number | string, { saving: Promise<void>; latest: number }>();
let picks = 0;

/** Runs a board's saves one at a time in tap order. Resolves true when this was the board's
 * newest pick; only the newest pick's failure rejects. */
export function saveInOrder(boardId: number | string, write: () => Promise<void>): Promise<boolean> {
  const queue = queues.get(boardId) ?? { saving: Promise.resolve(), latest: 0 };
  queues.set(boardId, queue);
  const pick = (queue.latest = ++picks);
  const done = queue.saving.then(write);
  queue.saving = done.catch(() => undefined);
  const newest = () => {
    if (queue.latest !== pick) return false;
    queues.delete(boardId);
    return true;
  };
  return done.then(newest, (e: unknown) => {
    if (newest()) throw e;
    return false;
  });
}

/** Settles once every save queued for the board has (it never rejects). */
export function saved(boardId: number | string): Promise<void> {
  return queues.get(boardId)?.saving ?? Promise.resolve();
}

export function backgroundClass(bg: string | undefined): string {
  if (!bg) return '';
  return (GRADIENTS as readonly string[]).includes(bg) ? `bc-bg-${bg}` : `bc-c-${bg} bc-bg-fill`;
}

export function BackgroundPanel({
  value,
  onPick,
  onClose,
}: {
  value: string;
  onPick: (bg: string) => void;
  onClose: () => void;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Background"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation(); // the page's and the shell's shortcuts stay off while it is open
          if (e.key === 'Escape') onClose();
        }}
        className="w-full rounded-t-2xl bg-bc-canvas p-5 text-bc-ink shadow-xl sm:max-w-md sm:rounded-2xl"
      >
        <div className="flex items-center">
          <h2 className="text-xl font-bold">Background</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="ml-auto text-2xl leading-none text-bc-subtle"
          >
            &times;
          </button>
        </div>
        <div className="mt-4 grid grid-cols-5 gap-2" role="radiogroup" aria-label="Background">
          {[...COLORS, ...GRADIENTS].map((bg) => (
            <button
              key={bg || 'none'}
              type="button"
              role="radio"
              aria-checked={value === bg}
              autoFocus={value === bg} // focus in the dialog, so the board's shortcuts stay off
              aria-label={bg || 'None'}
              title={bg || 'None'}
              onClick={() => onPick(bg)}
              className={`${backgroundClass(bg) || 'bg-bc-wash'} h-12 rounded-lg border-2 ${value === bg ? 'border-bc-ink' : 'border-transparent'}`}
            >
              {!bg && 'None'}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
