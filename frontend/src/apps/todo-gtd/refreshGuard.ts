// A write sent when the tab was hidden can still be on its way back, even
// after its editor has closed.
let saving = 0;
export function trackSave<T>(write: Promise<T>) {
  saving++;
  return write.finally(() => {
    saving--;
  });
}

// Check again when a quiet read answers: an edit can start while it is away.
export function editing() {
  if (saving) return true;
  const el = document.activeElement;
  if (el instanceof HTMLInputElement && el.type !== 'checkbox' && el.value !== '') return true;
  if (el instanceof HTMLTextAreaElement || (el instanceof HTMLElement && el.isContentEditable)) return true;
  // # simplification: treat an open textarea as an edit. If more pages get
  // permanent boxes, mark their drafts as the Inbox does.
  // InlineTitle keeps its textarea mounted through the closing save. The Inbox
  // notes box is always there and marks its own unsaved changes.
  return !!document.querySelector('[data-hold-refresh], textarea:not([data-triage-notes])');
}
