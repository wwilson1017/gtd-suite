// Notes GTD — Keep's "Take a note…" box: tap it for a title and a body; closing it
// (Close, Escape, tapping away, or leaving the page) saves the note if anything was
// typed, and nothing at all if not.
import { useEffect, useRef, useState } from 'react';
import { apiErrorMessage } from '../../core/api/client';
import { waitBeforeSignOut } from '../../shared/autosave/useDraft';
import { toast } from '../../shared/toast/toast';
import { createNote } from './api';
import type { Note } from './types';

const fieldCls = 'w-full bg-transparent px-1 py-1 text-charcoal focus:outline-none';

interface Text {
  title: string;
  body: string;
}

/** Texts whose notes may not exist: each back in the box, one per opening.
 *  simplification: kept until the tab closes or reloads; localStorage is the way up. */
const kept: Text[] = [];

function keep(text: Text) {
  kept.push(text);
  toast.error('Your note may not have been saved. Its text is back in “Take a note…”.');
}

/** Fired on window by a create that lands after its box has gone: the grid showing active
 *  notes, if one is, loads again (never Archive, which the departed box's own callback would). */
export const NOTE_CREATED = 'notes:created';
const createdLate = () => window.dispatchEvent(new Event(NOTE_CREATED));

/** Creates still on their way. */
const creating = new Set<Promise<Note>>();

function create(text: Text): Promise<Note> {
  const p = createNote({ title: text.title.trim(), body: text.body });
  creating.add(p);
  const done = () => creating.delete(p);
  void p.then(done, done);
  return p;
}

// Sign-out waits for a create on its way, and asks while a failed note's text is kept.
waitBeforeSignOut(async () => {
  await Promise.allSettled([...creating]);
  return !kept.length;
});

export function Composer({ onCreated }: { onCreated: (note: Note) => void }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [error, setError] = useState('');
  const busy = useRef(false);
  // A create failed: the note may exist with only its answer lost, so nothing creates
  // it again by itself; only the person's Close does.
  const failed = useRef(false);
  const alive = useRef(true);
  const text = useRef<Text>({ title, body });
  const closing = useRef<() => Promise<void>>(async () => {});
  // Fields lock while the note is on its way, so nothing typed is left out of it.
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    text.current = { title, body };
  });

  // Closing the page (Back to another app, a full page load) never unmounts: it closes
  // the box like Close does, and the write goes out with keepalive. Never after a
  // failure; a create in flight, or one that landed (the box is then empty), is not repeated.
  useEffect(() => {
    const onHide = () => {
      if (!failed.current) void closing.current();
    };
    window.addEventListener('pagehide', onHide);
    return () => window.removeEventListener('pagehide', onHide);
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      // A microtask, so StrictMode's remount is not a leave.
      queueMicrotask(() => {
        const left = text.current;
        if (alive.current || busy.current || (!left.title.trim() && !left.body.trim())) return;
        if (failed.current) keep(left);
        else create(left).then(createdLate, () => keep(left));
      });
    };
  }, []);

  const close = async () => {
    if (busy.current) return;
    if (!title.trim() && !body.trim()) {
      // Emptied: whatever failed is gone, and the next note is a new one.
      failed.current = false;
      setError('');
      setOpen(false);
      return;
    }
    busy.current = true;
    setSaving(true);
    setError('');
    try {
      const made = await create({ title, body });
      if (alive.current) onCreated(made);
      else createdLate();
      failed.current = false;
      text.current = { title: '', body: '' };
      setTitle('');
      setBody('');
      setOpen(false);
    } catch (e) {
      failed.current = true;
      setError(apiErrorMessage(e, 'Could not save the note. Try again.'));
      if (!alive.current) keep({ title, body });
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };

  useEffect(() => {
    closing.current = close;
  });

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => {
          // A failed create's text, unless a note is started.
          const back = !title.trim() && !body.trim() ? kept.shift() : undefined;
          if (back) {
            setTitle(back.title);
            setBody(back.body);
            failed.current = true;
          }
          setOpen(true);
        }}
        className="block w-full rounded-xl border border-line bg-cream px-4 py-3 text-left text-muted shadow-sm hover:border-charcoal"
      >
        Take a note…
      </button>
    );
  }
  return (
    <div
      className="rounded-xl border border-line bg-cream p-3 shadow-sm"
      onBlur={(e) => {
        // After a failure only Close or Escape creates the note: tapping away leaves it open.
        if (!failed.current && !e.currentTarget.contains(e.relatedTarget as Node | null)) void close();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.nativeEvent.isComposing) void close();
      }}
    >
      <input
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        placeholder="Title"
        aria-label="Title"
        maxLength={500}
        readOnly={saving}
        className={`${fieldCls} font-heading font-bold`}
      />
      <textarea
        value={body}
        onChange={(e) => setBody(e.target.value)}
        autoFocus
        rows={4}
        placeholder="Take a note… (markdown; - [ ] for a checklist, #tags anywhere)"
        aria-label="Note"
        maxLength={1_000_000}
        readOnly={saving}
        className={`${fieldCls} resize-y text-base sm:text-sm`}
      />
      {error && (
        <p role="alert" className="mt-1 text-sm text-brand-ink">
          {error}
        </p>
      )}
      <div className="mt-1 flex justify-end">
        <button
          type="button"
          onClick={() => void close()}
          className="rounded-lg px-3 py-1.5 font-heading text-sm text-charcoal hover:bg-sand"
        >
          Close
        </button>
      </div>
    </div>
  );
}
