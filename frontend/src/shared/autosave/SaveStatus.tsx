import type { SaveStatusProps } from './types';
import { STATUS_TONE, saveStatusText } from './statusText';

const BUTTON = 'ml-2 underline hover:no-underline';

/**
 * The ambient "All changes saved" line — the reassurance half of auto-save.
 *
 * It is the surface's ONE announcer: it carries `aria-live`, so a caller rendering its own
 * banner for the same failure must leave that banner silent, or every error is read twice.
 * On an error it offers Try again and Close without saving, when the caller passes them.
 */
export function SaveStatus({ status, errorMessage, className = '', onRetry, onDiscard }: SaveStatusProps) {
  const failed = status === 'error';
  return (
    <span className={`text-xs ${STATUS_TONE[status]} ${className}`.trim()}>
      <span aria-live="polite">{saveStatusText(status, errorMessage)}</span>
      {failed && onRetry && (
        <button type="button" onClick={onRetry} className={BUTTON}>
          Try again
        </button>
      )}
      {failed && onDiscard && (
        // data-discard: the field left for it is not saved (useDraft's leave); mousedown keeps
        // the focus where it is, for browsers that do not focus a clicked button.
        <button
          type="button"
          data-discard
          onMouseDown={(e) => e.preventDefault()}
          onClick={onDiscard}
          className={BUTTON}
        >
          Close without saving
        </button>
      )}
    </span>
  );
}
