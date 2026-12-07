// The suite's GitHub repo, asked for quietly: one line under Connect your AI's green status
// (hosted only, until the person stars or closes it; session.star_nudge), and a standing
// note at the foot of the Settings menu.
import { useState } from 'react';
import { starNudgeDone } from '../api';
import { updateSession, useSession } from '../session';

export const GITHUB_URL = 'https://github.com/wwilson1017/gtd-suite';

function StarIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" fill="currentColor" className="h-3.5 w-3.5">
      <path d="M8 .25a.75.75 0 0 1 .67.42l1.88 3.8 4.2.61a.75.75 0 0 1 .41 1.28l-3.04 2.96.72 4.18a.75.75 0 0 1-1.09.79L8 12.31l-3.75 1.98a.75.75 0 0 1-1.09-.79l.72-4.18L.84 6.36a.75.75 0 0 1 .41-1.28l4.2-.61L7.33.67A.75.75 0 0 1 8 .25z" />
    </svg>
  );
}

/** Shown once an AI has connected. Either button ends it for the account, on every browser. */
export function StarNudge() {
  const show = useSession().session?.star_nudge;
  const [thanks, setThanks] = useState(false);
  const done = (starred: boolean) => {
    setThanks(starred);
    updateSession({ star_nudge: false });
    // A failed stamp only means the line comes back on the next load.
    starNudgeDone().catch(() => {});
  };
  if (thanks) return <p className="px-1 text-sm text-muted">Thank you ♥</p>;
  if (!show) return null;
  return (
    <div
      role="note"
      className="flex flex-wrap items-center gap-3 rounded-xl border border-line-faint bg-cream py-2.5 pl-4 pr-2.5 text-sm text-muted sm:flex-nowrap"
    >
      <p className="min-w-0 basis-full sm:basis-auto sm:flex-1">
        <strong className="font-semibold text-charcoal">GTD Suite is open source.</strong> If it’s useful, a star on
        GitHub helps others find it.
      </p>
      <a
        href={GITHUB_URL}
        target="_blank"
        rel="noopener noreferrer"
        onClick={() => done(true)}
        // A middle-click opens the repo in a new tab without a click event.
        onAuxClick={(e) => {
          if (e.button === 1) done(true);
        }}
        className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-line bg-sand px-3 py-1.5 font-heading text-[13px] font-bold text-charcoal hover:border-brand hover:text-brand-ink"
      >
        <StarIcon />
        Star on GitHub
      </a>
      <button
        type="button"
        aria-label="Don’t show this again"
        onClick={() => done(false)}
        className="rounded-md px-2 py-1 text-lg leading-none text-muted hover:bg-charcoal/5 hover:text-charcoal"
      >
        ×
      </button>
    </div>
  );
}

/** The foot of the Settings menu, in every app and on every server. */
export function OpenSourceNote() {
  return (
    <div className="mx-2.5 mt-5 border-t border-line-faint pt-3 text-xs leading-relaxed text-muted">
      GTD Suite is open source (MIT).
      <br />
      <a
        href={GITHUB_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="font-semibold underline-offset-2 hover:text-brand-ink hover:underline"
      >
        ★ Star on GitHub
      </a>
    </div>
  );
}
