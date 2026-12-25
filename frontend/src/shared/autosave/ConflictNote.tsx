/** Someone changed the record while it was being edited: the person picks whose text stays. */
export function ConflictNote({
  editedBy,
  onUseTheirs,
  onKeepMine,
}: {
  /** The AI tool behind their change, if one made it. */
  editedBy?: string | null;
  onUseTheirs: () => void;
  onKeepMine: () => void;
}) {
  const who = editedBy ? `by ${editedBy}` : 'in another window or device';
  return (
    <div role="alert" className="mt-2 rounded-lg border border-brand bg-cream p-3 text-sm text-charcoal">
      <p>Changed {who} while you were editing. Your text is still here.</p>
      <div className="mt-2 flex gap-2">
        <button
          type="button"
          onClick={onUseTheirs}
          className="rounded-lg border border-line bg-cream px-3 py-1.5 font-heading hover:bg-sand"
        >
          Use theirs
        </button>
        <button
          type="button"
          onClick={onKeepMine}
          className="rounded-lg bg-brand-dark px-3 py-1.5 font-heading text-white hover:bg-brand-deep"
        >
          Keep mine
        </button>
      </div>
    </div>
  );
}
