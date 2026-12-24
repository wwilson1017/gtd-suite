// Projects GTD — a project's capture link (Trello's email-to-board): the account's
// write-only capture link with `?board=<id>`, so whatever is sent there becomes a card in
// this project's Triage. It is the same token as Todo GTD's inbox capture link, so
// regenerating it replaces that link and every project's capture link too.
import { getCaptureLink, regenerateCaptureLink } from '../todo-gtd/api';
import { LinkCard } from '../todo-gtd/components/LinkCard';

const forBoard = (boardId: number) => (link: { url: string }) => ({ url: `${link.url}?board=${boardId}` });

export function CaptureLinkPanel({ boardId, onClose }: { boardId: number; onClose: () => void }) {
  return (
    <section className="mt-4 max-w-xl">
      <LinkCard
        title="Capture link — write-only"
        accent="border-line-faint bg-cream"
        blurb={
          <>
            Sends a card straight to this project’s <strong>Triage</strong>: the first line is its title, the rest its
            notes. Anyone holding it can add a card but <strong>never read</strong> the project. It is your account’s
            one capture link with this project named on it, so whoever holds it can also add to your inbox and your
            other projects: keep it for yourself, and share a board’s Share link instead.
          </>
        }
        load={() => getCaptureLink().then(forBoard(boardId))}
        regenerate={() => regenerateCaptureLink().then(forBoard(boardId))}
        regenerateConfirm={
          'Regenerate the capture link? It is one link for your inbox and every project: all the old ones stop working immediately.'
        }
        copyLabel="Copy this project’s capture link"
        qrHint="Scan with your phone, then add the page to your home screen."
      />
      <button type="button" className="mt-2 text-sm text-bc-blue underline" onClick={onClose}>
        Close
      </button>
    </section>
  );
}
