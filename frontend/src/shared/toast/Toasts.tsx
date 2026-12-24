import type { ReactNode } from 'react';

import { SwipeAway } from '../swipe/SwipeAway';
import { dismissToast, useToasts } from './toast';

/**
 * The toast stack every app shell renders at the bottom of the screen. `children` sit in the
 * same column (Todo's undo pill): two separately positioned fixed stacks would overlap on a
 * phone.
 *
 * `pointer-events-none` on the full-width wrapper is mandatory: without it an invisible bar
 * swallows clicks across the whole viewport. Each child opts back in. On a phone the stack
 * sits above the bottom bar.
 */
export function Toasts({ children }: { children?: ReactNode }) {
  const toasts = useToasts();
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-[calc(var(--bottom-bar)+1rem)] z-50 flex flex-col items-center gap-2 px-4">
      {toasts.map((t) => (
        <SwipeAway
          key={t.id}
          onDismiss={() => dismissToast(t.id)}
          role="status"
          className={`pointer-events-auto w-full max-w-sm rounded-xl border px-4 py-2.5 text-sm shadow-lg ${
            t.kind === 'error'
              ? 'border-red-300 bg-red-50 dark:border-red-800 dark:bg-red-950/80 text-charcoal'
              : 'border-line bg-cream text-charcoal'
          }`}
        >
          {t.text}
        </SwipeAway>
      ))}
      {children}
    </div>
  );
}
