// Todo GTD — shared meta (status counts, contexts, tags, projects, time zone).
//
// The app uses flat sibling routes (no in-app Outlet layout), so the shell
// unmounts on every tab switch. A module-level stale-while-revalidate cache
// keeps the tab badges and dropdowns from flashing empty on each switch:
// cached meta renders instantly, a background refetch follows, and every
// mutation calls refreshMeta() to keep the inbox badge honest.
//
// The cache is keyed by the list's owner — the list id the session pinned — so a
// snapshot fetched for one list can never be served for another, even as a flash.
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { editing } from './refreshGuard';
import { getFilters, listProjects } from './api';
import { useSession } from './session';
import { setUndoOwner } from './undoQueue';
import type { TodoFilters, TodoProject } from './types';

export interface TodoMeta {
  filters: TodoFilters | null;
  projects: TodoProject[];
  loaded: boolean;
}

const EMPTY: TodoMeta = { filters: null, projects: [], loaded: false };
let cache: TodoMeta = EMPTY;
let cacheOwner = '';
const listeners = new Set<(m: TodoMeta) => void>();
let inflight: Promise<void> | null = null;
let inflightOwner = '';
// At most one follow-up requested in the same turn.
let queued: Promise<void> | null = null;

let sequence = 0;
let accepted = 0;
async function fetchMeta(owner: string, yields: boolean): Promise<void> {
  try {
    const id = ++sequence;
    const [filters, projects] = await Promise.all([getFilters(), listProjects()]);
    // Commit only if the owner hasn't changed mid-flight: a late response
    // fetched for a PREVIOUS list must neither overwrite the new owner's cache
    // nor be shown to them. A pull or a return also gives way to an edit started since.
    if (cacheOwner === owner && id > accepted && !(yields && editing())) {
      accepted = id;
      cache = { filters, projects, loaded: true };
      listeners.forEach((l) => l(cache));
    }
  } catch {
    // stale-while-revalidate: keep the last good snapshot on a failed refresh
  }
}

function startFetch(yields = false): Promise<void> {
  const owner = cacheOwner;
  inflightOwner = owner;
  const p: Promise<void> = fetchMeta(owner, yields).then(() => {
    if (inflight === p) inflight = null;
  });
  inflight = p;
  return p;
}

// A write needs a fresh pair of reads: one of the running pair may already
// have answered before the write. Combine calls made in the same turn, but
// never wait for the older request. It may be stuck.
export function refreshMeta(reason?: 'pull' | 'return'): Promise<void> {
  // A return or pull must get past a stuck read, including a queued follow-up.
  if (reason) {
    queued = null;
    return startFetch(true);
  }
  if (inflight && inflightOwner === cacheOwner) {
    if (!queued) {
      const next: Promise<void> = Promise.resolve().then(() => {
        if (queued !== next) return;
        queued = null;
        return startFetch();
      });
      queued = next;
    }
    return queued;
  }
  return startFetch();
}

/** Which list this is: the id the session bootstrap pinned ('' before it has).
 *  ONE definition, because the meta cache and the undo queue must agree about
 *  which list a row belongs to. */
export function useTodoOwner(): string {
  return String(useSession().session?.list_id ?? '');
}

function subscribeMeta(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** The list's IANA time zone (undefined until the first filters payload lands).
 *  "Today" is a property of the LIST, not of whichever browser is looking at it:
 *  the server, the web app and AI tools must agree on it. Subscribes to the meta
 *  cache without triggering a fetch — the shell on every page already does that. */
export function useListTz(): string | undefined {
  return useSyncExternalStore(
    subscribeMeta,
    () => cache.filters?.tz,
    () => undefined,
  );
}

/** The filters payload (people, areas, contexts…), on the same no-fetch
 *  subscription — for components inside a page, like the edit sheet. */
export function useListFilters(): TodoFilters | null {
  return useSyncExternalStore(
    subscribeMeta,
    () => cache.filters,
    () => null,
  );
}

export function useTodoMeta(): TodoMeta & { refreshMeta: () => Promise<void> } {
  const owner = useTodoOwner();
  // Snapshot carries the owner it was built for; the render-time guard below
  // refuses to serve a mismatched snapshot, so no effect-time setState is
  // needed to blank stale data — it simply never renders.
  const [snap, setSnap] = useState<{ owner: string; meta: TodoMeta }>(() => ({ owner: cacheOwner, meta: cache }));

  useEffect(() => {
    const listener = (m: TodoMeta) => setSnap({ owner: cacheOwner, meta: m });
    listeners.add(listener);
    if (cacheOwner !== owner) {
      // A different list than the cache was built for: drop the module cache
      // before revalidating.
      cache = EMPTY;
      cacheOwner = owner;
      // ...and the pending undo rows with it. They are module state for the
      // same reason this cache is, so a row queued under another list must go
      // rather than linger as a button whose revert the server would refuse.
      setUndoOwner(owner);
    }
    void refreshMeta(); // render cached instantly, revalidate in background
    return () => {
      listeners.delete(listener);
    };
  }, [owner]);

  const refresh = useCallback(() => refreshMeta(), []);
  const meta = snap.owner === owner ? snap.meta : EMPTY;
  return { ...meta, refreshMeta: refresh };
}
