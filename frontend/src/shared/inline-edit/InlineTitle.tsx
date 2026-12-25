// Click-to-rename title.
//
// It owns the editing and its draft (shared/autosave/useDraft) and hands a validated title
// back through `onSave`, so the CALLER keeps one busy/error surface for every write on its
// card; or, with `source`, it saves one field of a record through that record's own draft.
// Enter or leaving saves; a body with `pauseSaves` also saves after a typing pause.
//
// The `body` VARIANT is the same control over a multi-line free-text field (a project's
// notes). The two differ in what Enter and Escape do and whether empty is allowed, and share
// every hard part: the closed/refocus state machine, the IME guard, the refuse-and-stay-open
// path and the post-refusal focus recovery.
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../../core/api/client';
import { useDraft } from '../autosave/useDraft';

// Neither alias below is exported: no consumer annotates with one (both reach a caller as an
// inferred literal), and an export nobody imports reads as proven API.

/**
 * Which kind of field this is. It decides the three things a title and a body disagree about
 * and nothing else:
 *
 *   * `title` — Enter saves (Shift+Enter is the newline escape hatch), and an emptied value is
 *     a slip that never reaches the caller.
 *   * `body` — Enter inserts a newline like any textarea, so blur and Escape (which saves)
 *     are the only exits, and an emptied value is a legitimate save: clearing a notes field is something a
 *     user means, not a mistake, and a field that cannot be emptied is broken.
 */
type InlineEditVariant = 'title' | 'body';

/** Why the editor closed with nothing written — see `onCancel`. */
type InlineEditCancelReason = 'escape' | 'blank' | 'unchanged';

/** The record a field belongs to, for an editor whose draft must outlive it (a failed save
 *  is kept for the next open) and whose saves should not each refresh the page. */
interface InlineSource<R> {
  /** The draft's key, one per field: `project:12:notes`. */
  key: string;
  record: R;
  field: keyof R & string;
  /** The server call alone; resolve to the saved record, throw on failure. */
  write: (latest: R, fields: Record<string, unknown>) => Promise<R>;
  /** A save landed: the page takes it in. */
  onSaved?: (record: R) => void;
}

interface Props<R> {
  title: string;
  /**
   * Accessible name for the editor. A PROP rather than the hardcoded "Todo title" this
   * carried in todo-gtd: two apps now render it and the control has to say which record it
   * renames ("Todo title", "Request title").
   */
  label: string;
  /** Typography of the static text — the editor mirrors it so nothing jumps. */
  className?: string;
  disabled?: boolean;
  variant?: InlineEditVariant;
  /**
   * What the trigger shows while the value is empty, so an empty field is still something to
   * click. Without it an empty value renders a zero-width button nobody can hit — which is
   * why Todo GTD's project notes did not render AT ALL when blank before the placeholder was added.
   */
  placeholder?: string;
  /** Persist the edit; resolves false if the write failed. An unchanged value never reaches
   * it, and neither does a blank one unless `variant="body"`. Not used with `source`. */
  onSave?: (value: string) => Promise<boolean>;
  /** Instead of `onSave`: the field of a record, saved through its own draft. */
  source?: InlineSource<R>;
  /** The body also saves after a typing pause, and stays open. */
  pauseSaves?: boolean;
  /**
   * The editor closed WITHOUT saving, and WHY.
   *
   * Exists so a caller holding a failure banner can clear it: a refused save leaves this
   * control open with the typed text, and pressing Escape from there used to close the
   * editor while the caller's "could not save" line stayed on screen under the restored
   * title, with no gesture left that would dismiss it.
   *
   * The reason lets the caller ensure that a blank name is REFUSED VISIBLY
   * rather than reverting in silence. The caller cannot work that out for itself — it never
   * sees the draft — and the argument is optional to receive, so the zero-parameter handlers
   * that predate it still type-check and still behave identically.
   */
  onCancel?: (reason: InlineEditCancelReason) => void;
}

/** A refusal from `onSave`, so the draft holds it as a refused value rather than a lost connection. */
const notSaved = () => new ApiError(400, null, 'Not saved');

export function InlineTitle<R extends object = object>(props: Props<R>) {
  const { title, label, className = '', disabled = false, variant = 'title', placeholder } = props;
  const [editing, setEditing] = useState(false);
  // Only a KEYBOARD finish returns focus. On blur the user has already clicked
  // somewhere else, and stealing focus back mid-click can eat that click.
  const refocus = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (editing || !refocus.current) return;
    refocus.current = false;
    triggerRef.current?.focus();
  }, [editing]);

  if (editing) {
    return (
      <Editor
        {...props}
        onClosed={(keyboard) => {
          refocus.current = keyboard;
          setEditing(false);
        }}
      />
    );
  }

  return (
    <button
      ref={triggerRef}
      type="button"
      disabled={disabled}
      // No tooltip while disabled — "Click to rename" on a control that cannot rename is a
      // lie the user only discovers by trying it.
      title={disabled ? undefined : variant === 'title' ? 'Click to rename' : 'Click to edit'}
      // The visible text names this control, as it always has. The fallback is for the one
      // case that leaves nothing to read — an empty value with no placeholder — where the
      // button previously had no accessible name at all. It is NOT applied alongside a
      // placeholder: that would make the name differ from the visible words (WCAG 2.5.3).
      aria-label={title || placeholder ? undefined : label}
      onClick={() => !disabled && setEditing(true)}
      // Hug the text — the blank space beside a title isn't a rename target.
      // `break-words` so a pasted URL wraps instead of widening the card.
      className={`${className} inline-block max-w-full break-words rounded border border-transparent px-1 py-0.5 text-left hover:border-line disabled:opacity-50`}
    >
      {title || (placeholder && <span className="italic opacity-80">{placeholder}</span>)}
    </button>
  );
}

/** The open editor, on a draft (shared/autosave/useDraft): it mounts when editing starts. */
function Editor<R extends object>({
  title,
  label,
  className = '',
  variant = 'title',
  onSave,
  source,
  pauseSaves = false,
  onCancel,
  onClosed,
}: Props<R> & { onClosed: (keyboard: boolean) => void }) {
  // The two variant-driven behaviours, named once so the branches below read as intent.
  const commitsOnEnter = variant === 'title';
  const d = useDraft<R | string, { value: string }>(source?.key ?? null, {
    record: source ? source.record : title,
    open: (r) => ({ value: typeof r === 'string' ? r : String(r[source!.field] ?? '') }),
    // A TITLE is trimmed on the way out, and a blank one is a slip that is never sent. A BODY
    // is not trimmed: the field stores free text verbatim, so trimming would drop the indent
    // on a list's first line and every trailing newline. One ENTIRELY of whitespace still
    // becomes empty, because a trigger rendering three spaces is an invisible control. The
    // baseline goes through the same rule, so opening and leaving sends nothing.
    payload: ({ value }) => ({
      value: commitsOnEnter ? value.trim() || undefined : value.trim() ? value : '',
    }),
    write: async (fields, latest) => {
      const value = fields.value as string;
      if (source) return source.write(latest as R, { [source.field]: value });
      if (!(await onSave?.(value))) throw notSaved();
      return value;
    },
    text: pauseSaves ? () => ['value'] : undefined,
    onSaved: source?.onSaved ? (r) => source.onSaved?.(r as R) : undefined,
  });
  const [closing, setClosing] = useState(false);
  // Enter and Escape both close the editor, and closing blurs it — this keeps
  // the trailing blur from re-running (or undoing) the decision already made.
  const closed = useRef(false);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  // Set when a save is REFUSED, consumed by the effect below.
  const recoverFocus = useRef(false);

  // Stable identity so React runs it once on mount — a per-render callback
  // would re-place the caret on every keystroke.
  const focusEnd = useCallback((el: HTMLTextAreaElement | null) => {
    editorRef.current = el;
    if (!el) return;
    el.focus();
    // Caret at the end: clicking in to amend a title is the common case.
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  /*
   * Put focus BACK in the editor after a refused save.
   *
   * The closing save disables the textarea, and the browser answers that by blurring it to
   * `<body>`. Staying open with the typed text is then only half the promise: the next Escape
   * would reach whatever owns the page's Escape stack instead (inside `DetailModal`, closing
   * the whole overlay). An EFFECT, because the textarea is still disabled until React
   * re-renders.
   */
  useEffect(() => {
    if (closing || !recoverFocus.current) return;
    recoverFocus.current = false;
    editorRef.current?.focus();
  }, [closing]);

  /** `commit` false: Escape on a title, which abandons the edit. */
  const finish = async (commit: boolean, keyboard = false) => {
    if (closed.current) return;
    closed.current = true;
    const blank = commitsOnEnter && !d.draft.value.trim();
    // Escape wins the label when both apply: the user asked to abandon the edit, so telling
    // them the draft they discarded was also blank would be noise.
    const cancel = !commit ? 'escape' : blank ? 'blank' : d.status === 'saved' ? 'unchanged' : null;
    if (cancel && cancel !== 'unchanged') d.discard();
    if (cancel) {
      onCancel?.(cancel);
      onClosed(keyboard);
      return;
    }
    // Only the closing save disables the textarea: disabling drops the keyboard focus.
    setClosing(true);
    // `save` first: it sends a refused value again, which `close` never does.
    const ok = (await d.save()) && (await d.close()) !== null;
    setClosing(false);
    if (ok) {
      onClosed(keyboard);
      return;
    }
    // The write failed. Stay open with the text intact — discarding what the user just typed
    // loses their work, and a rename is usually the whole reason they opened the card.
    closed.current = false;
    recoverFocus.current = true;
  };

  return (
    <>
      <textarea
        ref={focusEnd}
        rows={commitsOnEnter ? 2 : 4}
        value={d.draft.value}
        disabled={closing}
        aria-label={label}
        onChange={(e) => d.edit({ value: e.target.value })}
        onBlur={() => void finish(true)}
        onKeyDown={(e) => {
          // Both keys carry the IME guard, not just Enter: Escape is how a
          // Japanese / Chinese / Korean writer dismisses an active conversion CANDIDATE.
          if (e.nativeEvent.isComposing) return;
          // Swallow ONLY the two keys this editor actually claims: inside
          // `shared/overlay/DetailModal` the focus trap is a React onKeyDown on the panel, so
          // stopping every key would let Shift+Tab walk out of the modal. A `body` field's
          // Enter is an ordinary newline.
          if (e.key !== 'Escape' && !(e.key === 'Enter' && commitsOnEnter)) return;
          // The card and the page above it have their own Escape handling.
          e.stopPropagation();
          if (e.key === 'Escape') {
            e.preventDefault();
            // A title's Escape abandons the edit; a body's saves it and closes, unless its
            // save was refused: then Escape is the way out, abandoning the refused value.
            void finish(!commitsOnEnter && d.status !== 'error', true);
          } else if (e.key === 'Enter' && !e.shiftKey) {
            // Shift+Enter stays the newline escape hatch. (The Enter that COMMITS an IME
            // candidate reaches this handler too — the guard above stops it saving a
            // half-converted title mid-word.)
            e.preventDefault();
            void finish(true, true);
          }
        }}
        className={`${className} w-full resize-y rounded border border-brand bg-cream px-1 py-0.5 focus:outline-none`}
      />
      {/* A caller with `onSave` shows its own failure line; a source's is shown here. */}
      {source && d.error && (
        <p role="alert" className="mt-1 text-sm text-red-600 dark:text-red-400">
          {d.error}
        </p>
      )}
    </>
  );
}
