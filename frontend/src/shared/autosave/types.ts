/**
 * Where a record-editing surface sits in the auto-save cycle.
 *
 * `idle` ("nothing has happened on this record yet") and `saved` ("your edit landed") are
 * distinct STATES but deliberately share one message — a freshly loaded record genuinely has
 * all changes saved, and Google Docs says so on open too. They stay separate because the
 * machine needs them to: only `dirty` may settle back to `saved`.
 */
export type AutoSaveStatus = 'idle' | 'dirty' | 'saving' | 'saved' | 'held' | 'conflict' | 'error';

export interface SaveStatusProps {
  status: AutoSaveStatus;
  errorMessage?: string | null;
  /** Extra classes for the caller's layout; the status colour is owned here. */
  className?: string;
  /** On an error: offer "Try again". */
  onRetry?: () => void;
  /** On an error: offer "Close without saving". */
  onDiscard?: () => void;
}
