// A write sent when the tab was hidden can still be on its way back, even
// after its editor has closed.
let saving = 0;
/** Requests have no timeout of their own: past this a stuck save no longer holds up a refresh. */
const MAX_SAVE_MS = 10_000;
export function trackSave<T>(write: Promise<T>) {
  saving++;
  let counted = true;
  const done = () => {
    if (counted) saving--;
    counted = false;
  };
  const timer = setTimeout(done, MAX_SAVE_MS);
  return write.finally(() => {
    clearTimeout(timer);
    done();
  });
}

// Check again when a pull's or a return's read answers: an edit can start while it is away.
export function editing() {
  if (saving) return true;
  const spent = (el: Element | null) => !!el?.closest('[data-spent]');
  const focused = document.activeElement;
  const el = spent(focused) ? null : focused;
  if (el instanceof HTMLInputElement && el.type !== 'checkbox' && el.value !== '') return true;
  if (el instanceof HTMLTextAreaElement || (el instanceof HTMLElement && el.isContentEditable)) return true;
  // # simplification: treat an open textarea as an edit. If more pages get
  // permanent boxes, mark their drafts as the Inbox does.
  // InlineTitle keeps its textarea mounted through the closing save. The Inbox
  // notes box is always there and marks its own unsaved changes.
  // An Inbox card already filed holds nothing up, even if its own reload failed.
  return [...document.querySelectorAll('[data-hold-refresh], textarea:not([data-triage-notes])')].some(
    (e) => !spent(e),
  );
}
