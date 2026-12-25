// Notes GTD — one note, open: its title and markdown body, saved as you go (after
// a pause in typing, on leaving a field, on close, on Back). The draft lives in the
// shared draft store: writes run one at a time, each naming the version the last one
// returned, so a save never overwrites what an agent wrote meanwhile: that answer is a
// 409, and the person picks whose text stays. Their draft stays on screen until they do.
import { useEffect, useId, useState } from 'react';
import { ConflictNote } from '../../shared/autosave/ConflictNote';
import { SaveStatus } from '../../shared/autosave/SaveStatus';
import { useDraft } from '../../shared/autosave/useDraft';
import { getNote, updateNote } from './api';
import { ColorPicker, editedBy, NOTE_BG, quickCls } from './NoteCard';
import type { Note } from './types';

interface Props {
  note: Note;
  onClose: () => void;
  /** The note as the server now holds it, after each write. */
  onChanged: (note: Note) => void;
}

export function NoteEditor({ note: opened, onClose, onChanged }: Props) {
  // Every copy the editor takes from the server (a save, a reload) reaches the grid, also
  // one that lands after Back has closed the editor.
  const saved = (write: Promise<Note>) => write.then((n) => (onChanged(n), n));
  const d = useDraft(`note:${opened.id}`, {
    record: opened,
    open: (n: Note) => ({ title: n.title, body: n.body }),
    // The server trims a title; a body is kept as typed.
    payload: (v) => ({ title: v.title.trim(), body: v.body }),
    write: (fields, latest) => saved(updateNote(latest.id, { ...fields, version: latest.version })),
    reload: (latest) => saved(getNote(latest.id)),
    text: () => ['title', 'body'],
  });
  const note = d.latest;
  const [colors, setColors] = useState(false);
  const titleId = useId();

  const close = async () => {
    if (await d.close()) onClose();
  };
  const flag = (fields: Partial<Pick<Note, 'pinned' | 'color' | 'status'>>) =>
    d.run((latest) => saved(updateNote(latest.id, { ...fields, version: latest.version })));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) void close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const archived = note.status === 'archived';

  return (
    <div
      className="fixed inset-0 z-30 flex bg-black/40 sm:items-center sm:justify-center sm:p-4"
      onClick={() => void close()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`flex h-full w-full flex-col overflow-y-auto p-4 shadow-xl sm:h-auto sm:max-h-[90vh] sm:max-w-2xl sm:rounded-2xl ${NOTE_BG[note.color]}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-2">
          <input
            id={titleId}
            value={d.draft.title}
            maxLength={500}
            placeholder="Title"
            aria-label="Title"
            onChange={(e) => d.edit({ title: e.target.value })}
            onBlur={(e) => d.leave(e, 'title')}
            className="min-w-0 flex-1 rounded-lg bg-transparent px-1 py-1 font-heading text-lg font-bold text-charcoal focus:outline-none"
          />
          <button
            type="button"
            onClick={() => void close()}
            aria-label="Close"
            className="rounded-lg px-2 py-1 text-xl leading-none text-muted hover:text-charcoal"
          >
            &times;
          </button>
        </div>

        {d.conflict && (
          <ConflictNote editedBy={d.conflict.edited_by} onUseTheirs={d.useTheirs} onKeepMine={d.keepMine} />
        )}

        <textarea
          value={d.draft.body}
          onChange={(e) => d.edit({ body: e.target.value })}
          onBlur={(e) => d.leave(e, 'body')}
          aria-label="Note"
          maxLength={1_000_000}
          rows={14}
          placeholder="Markdown. - [ ] makes a checklist item; #words are tags."
          className="mt-2 min-h-[40vh] w-full flex-1 resize-y rounded-lg bg-transparent px-1 py-1 font-mono text-base leading-relaxed text-charcoal focus:outline-none sm:text-[13px]"
        />

        {colors && (
          <div className="mt-2">
            <ColorPicker
              value={note.color}
              onPick={(c) => {
                setColors(false);
                void flag({ color: c });
              }}
            />
          </div>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-1">
          {!archived && (
            <button
              type="button"
              className={quickCls}
              onClick={() => void d.run((l) => saved(updateNote(l.id, { pinned: !l.pinned, version: l.version })))}
            >
              {note.pinned ? 'Unpin' : 'Pin'}
            </button>
          )}
          <button type="button" className={quickCls} aria-expanded={colors} onClick={() => setColors(!colors)}>
            Colour
          </button>
          <button
            type="button"
            className={quickCls}
            onClick={async () => {
              // The text is saved first, so archiving never drops it.
              if (!(await d.close())) return;
              if ((await flag({ status: archived ? 'active' : 'archived' })) && !archived) onClose();
            }}
          >
            {archived ? 'Restore' : 'Archive'}
          </button>
          <span className="ml-auto flex flex-wrap items-center gap-x-2 text-xs text-muted">
            {/* While the conflict note asks, it is the one announcement: no second voice. */}
            {!d.conflict && (
              <SaveStatus
                status={d.status}
                errorMessage={d.error}
                // A failed Pin, Colour or Archive is pressed again; Try again only re-sends text.
                onRetry={d.retry ? () => void d.save() : undefined}
                onDiscard={() => {
                  d.discard();
                  onClose();
                }}
              />
            )}
            <span>{editedBy(note)}</span>
          </span>
        </div>
      </div>
    </div>
  );
}
