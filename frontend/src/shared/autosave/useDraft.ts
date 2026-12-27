// One editor's draft of one record, kept in a module-level store (the undo queue's and the
// toasts' pattern) so it outlives the screen: leaving saves it, a failed save keeps it for
// the next open, and every write to the record goes out one at a time.
//
// The draft is a form (`open(record)`); `payload(form)` is what each field would send, with
// `undefined` for "nothing sendable" (a blank title). A field's payload keys are its draft
// keys. `base` is the JSON of what the server holds for each key as far as we know.
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { ApiError, apiErrorMessage } from '../../core/api/client';
import { toast } from '../toast/toast';
import type { AutoSaveStatus } from './types';

type Fields = Record<string, unknown>;

export interface DraftOptions<R, D> {
  /** The record as the screen has it. A newer one passed later is taken in when the draft is settled. */
  record: R;
  /** The record as the form edits it. */
  open: (record: R) => D;
  /** What each key would send; `undefined` sends nothing for that key. */
  payload: (draft: D) => Fields;
  /** Write these fields; resolve to the saved record, throw on failure. */
  write: (fields: Fields, latest: R, opened: R) => Promise<R>;
  /** The draft without differences in spelling alone, for telling whether it is saved. */
  same?: (draft: D) => D;
  /** The record `write` gets as `opened`, once a copy from elsewhere (`now`) replaced `was`. */
  rebase?: (opened: R, was: R, now: R) => R;
  /** Read the record again after a 409. Without it the record has no conflicts. */
  reload?: (latest: R) => Promise<R>;
  /** Keys typed into: sent after a pause and when the tab is hidden. */
  text?: () => string[];
  /** Keys sent only on close. */
  held?: string[];
  /** Sent keys whose answer replaces what was typed (the server rewrote them). */
  settle?: (next: R, sent: Fields) => string[];
  /** Which drafts `flushDrafts(group)` closes. */
  group?: string;
  /** A write of ours landed. */
  onSaved?: (record: R) => void;
}

export interface Draft<R, D> {
  draft: D;
  latest: R;
  status: AutoSaveStatus;
  error: string | null;
  /** The error is a failed save of the draft, which `save()` sends again; an action's is not. */
  retry: boolean;
  /** Their copy, while it clashes with ours. */
  conflict: R | null;
  edit: (patch: Partial<D>) => void;
  /** Send these keys now (all but the held ones when none are named). */
  save: (...keys: string[]) => Promise<boolean>;
  /** A field lost focus: send it, unless only the window did or focus went to Close without saving. */
  leave: (event: { currentTarget: EventTarget | null; relatedTarget?: EventTarget | null }, ...keys: string[]) => void;
  /** Send everything, held keys too; the saved record, or null if it could not be saved. */
  close: () => Promise<R | null>;
  /** An action in turn with the writes, given the latest record. */
  run: (action: (latest: R) => Promise<R>) => Promise<boolean>;
  useTheirs: () => void;
  keepMine: () => void;
  discard: () => void;
}

interface Snap<R, D> {
  draft: D;
  latest: R;
  status: AutoSaveStatus;
  error: string | null;
  retry: boolean;
  conflict: R | null;
}

interface Entry<R, D> {
  key: string;
  /** The newest mounted editor's options. */
  opts: DraftOptions<R, D>;
  /** Each mounted editor's options, in mount order. */
  editors: Map<object, DraftOptions<R, D>>;
  draft: D;
  latest: R;
  opened: R;
  base: Map<string, string | undefined>;
  /** When each key was last typed in, against `edits`. */
  stamp: Map<string, number>;
  edits: number;
  error: string | null;
  /** The keys of a failed write, each with the value it sent. */
  errorKeys: Map<string, string | undefined>;
  /** A write failed with no answer (offline, 5xx): it may have landed. Nothing more is sent
   *  until Try again has read the record back. */
  uncertain: boolean;
  conflict: R | null;
  chain: Promise<unknown>;
  out: number;
  failures: number;
  discards: number;
  timer?: ReturnType<typeof setTimeout>;
  closing: Promise<R | null> | null;
  /** Left behind after a failed close: nothing sends it until it is opened again. */
  left: boolean;
  savedAt: number;
  snap: Snap<R, D>;
}

/** A request: its values, copied when made. */
interface Req<R> {
  fields: Fields;
  write: (fields: Fields, latest: R, opened: R) => Promise<R>;
  at: number;
  discards: number;
}

const PAUSE_MS = 1500;
const RECENT_MS = 30_000;

// Entries of every record type live in one map.
type AnyEntry = Entry<unknown, object>;
const drafts = new Map<string, AnyEntry>();
const listeners = new Map<string, Set<() => void>>();
/** Records saved just before their draft closed, for the 30-second rule. */
const recent = new Map<string, { record: unknown; at: number }>();

const json = (v: unknown): string | undefined => (v === undefined ? undefined : JSON.stringify(v));

function sendable<R, D>(e: Entry<R, D>, d: D): Map<string, string | undefined> {
  return new Map(Object.entries(e.opts.payload(d)).map(([k, v]) => [k, json(v)]));
}

function unsaved<R, D>(e: Entry<R, D>, keys?: Iterable<string>): string[] {
  const now = sendable(e, e.draft);
  return [...(keys ?? now.keys())].filter((k) => now.get(k) !== undefined && now.get(k) !== e.base.get(k));
}

const stamp = (r: unknown, f: string): unknown => (r as Record<string, unknown>)[f];

/** Is `a` a later copy than `b`? By version, then rev, then updated_at. */
function newer(a: unknown, b: unknown): boolean {
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return a !== b;
  for (const f of ['version', 'rev']) {
    const x = stamp(a, f);
    const y = stamp(b, f);
    if (typeof x === 'number' && typeof y === 'number') return x > y;
  }
  const x = stamp(a, 'updated_at');
  const y = stamp(b, 'updated_at');
  return typeof x === 'string' && typeof y === 'string' && x > y;
}

const versionOf = (r: unknown): number | undefined => {
  const v = typeof r === 'object' && r !== null ? stamp(r, 'version') : undefined;
  return typeof v === 'number' ? v : undefined;
};

function statusOf<R, D>(e: Entry<R, D>): AutoSaveStatus {
  if (e.conflict) return 'conflict';
  if (e.error) return 'error';
  if (e.out) return 'saving';
  const keys = unsaved(e);
  if (!keys.length) return 'saved';
  return keys.every((k) => e.opts.held?.includes(k)) ? 'held' : 'dirty';
}

function changed<R, D>(e: Entry<R, D>) {
  // A refused value the server now holds (a reload, Try again) is no longer an error.
  if (!e.uncertain && e.errorKeys.size && !unsaved(e, e.errorKeys.keys()).length) {
    e.error = null;
    e.errorKeys = new Map();
  }
  e.snap = {
    draft: e.draft,
    latest: e.latest,
    status: statusOf(e),
    error: e.error,
    retry: e.errorKeys.size > 0,
    conflict: e.conflict,
  };
  listeners.get(e.key)?.forEach((l) => l());
}

function create<R, D>(key: string, opts: DraftOptions<R, D>): Entry<R, D> {
  let record = opts.record;
  const kept = recent.get(key);
  if (kept && Date.now() - kept.at < RECENT_MS && !newer(record, kept.record)) record = kept.record as R;
  const draft = opts.open(record);
  const e: Entry<R, D> = {
    key,
    opts,
    editors: new Map(),
    draft,
    latest: record,
    opened: record,
    base: new Map(),
    stamp: new Map(),
    edits: 0,
    error: null,
    errorKeys: new Map(),
    uncertain: false,
    conflict: null,
    chain: Promise.resolve(),
    out: 0,
    failures: 0,
    discards: 0,
    closing: null,
    left: false,
    savedAt: 0,
    snap: undefined as unknown as Snap<R, D>,
  };
  e.base = sendable(e, draft);
  e.snap = { draft, latest: record, status: 'saved', error: null, retry: false, conflict: null };
  drafts.set(key, e as unknown as AnyEntry);
  return e;
}

function queue<R, D, T>(e: Entry<R, D>, job: () => Promise<T>): Promise<T> {
  e.out++;
  changed(e);
  const p = e.chain.then(job).finally(() => {
    e.out--;
    changed(e);
  });
  e.chain = p.catch(() => undefined);
  return p;
}

/**
 * Take in the server's answer to our own write or action (`sent`: what it sent, `{}` for an
 * action), or its copy after a 409 or by Try again (`sent` null; `ours` false). Sent keys keep
 * what was sent (rule 8); every other key follows the copy unless it is unsaved. An unsaved key
 * the server moved to something else is a conflict. Copies from elsewhere go to `takeDraft`.
 */
function takeIn<R, D>(e: Entry<R, D>, next: R, sent: Fields | null, req: Req<R> | null, ours: boolean) {
  const form = e.opts.open(next) as Record<string, unknown>;
  const theirs = sendable(e, form as D);
  const mine = sendable(e, e.draft);
  const draft = { ...e.draft } as Record<string, unknown>;
  const base = new Map(e.base);
  const was = versionOf(e.latest);
  const now = versionOf(next);
  const jump = sent !== null && was !== undefined && now !== undefined && now > was + 1;
  const settle = new Set(sent ? (e.opts.settle?.(next, sent) ?? []) : []);
  let clash = false;
  for (const [k, t] of theirs) {
    const m = mine.get(k);
    const b = e.base.get(k);
    if (sent && k in sent) {
      const s = json(sent[k]);
      if (t !== s && (jump || settle.has(k))) {
        // Someone wrote this key after us, or the server rewrote it: show theirs, unless typed
        // in since (then a rewrite is sent again, and someone's edit clashes).
        const typed = req !== null && (e.stamp.get(k) ?? 0) > req.at;
        if (!typed) draft[k] = form[k];
        else if (!settle.has(k)) clash = true;
        base.set(k, t);
      } else base.set(k, s);
    } else if (m === undefined || m === b) {
      // Saved: follows the copy where it moved. What is on screen but not sendable yet (a blank
      // title, "red, " in the tags) stays.
      if (m !== undefined && t !== b) draft[k] = form[k];
      base.set(k, t);
    } else if (t === m || now === undefined) base.set(k, t);
    else if (t !== b) clash = true;
  }
  e.draft = draft as D;
  e.base = base;
  if (clash) {
    e.conflict = next;
    e.failures++;
    return;
  }
  e.conflict = null;
  e.latest = next;
  if (ours) {
    e.savedAt = Date.now();
    // A later success ends an action's error; a failed write's ends when its keys are saved (changed).
    if (sent && !e.errorKeys.size) e.error = null;
    if (e.editors.size) e.opts.onSaved?.(next);
  }
}

/** A 409 a reload can answer (not a list switched or a brain gone). */
function stale(err: unknown): boolean {
  if (!(err instanceof ApiError) || err.status !== 409) return false;
  const d = err.detail;
  return !(d && typeof d === 'object' && ('list_changed' in d || 'brain_gone' in d));
}

/** What the status line says about a failure: never a validation error's raw JSON, which
 *  a screen reader would announce. */
function readable(err: unknown): string {
  if (!(err instanceof ApiError)) return 'Could not reach the server.';
  const raw = typeof err.detail === 'object' && err.detail !== null;
  return raw && err.status < 500 ? 'the server rejected those values.' : apiErrorMessage(err, 'Could not save.');
}

/** `at`: the edit count when the failed request was made. */
function fail<R, D>(e: Entry<R, D>, err: unknown, fields: Fields, at = e.edits) {
  const definite = err instanceof ApiError && err.status < 500;
  // A refusal holds only while the screen is what was sent (the server may refuse a mix of
  // fields): after any edit, what is there now is sent as usual.
  if (definite && e.edits !== at) return;
  const keys = Object.keys(fields);
  e.error = readable(err);
  e.failures++;
  // An action's failure (no keys) leaves a failed write's keys, and its Try again, as they are.
  if (!keys.length) return;
  e.errorKeys = new Map(keys.map((k) => [k, json(fields[k])]));
  if (!definite) e.uncertain = true;
}

/** The request's values still worth sending: not saved already, and still in the draft. */
function pick<R, D>(e: Entry<R, D>, req: Req<R>): Fields | null {
  const now = sendable(e, e.draft);
  const out: Fields = {};
  for (const [k, v] of Object.entries(req.fields)) {
    const j = json(v);
    if (j !== e.base.get(k) && j === now.get(k)) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

async function attempt<R, D>(e: Entry<R, D>, req: Req<R>): Promise<boolean> {
  let retried = false;
  for (;;) {
    const fields = pick(e, req);
    if (!fields) return true;
    try {
      const next = await req.write(fields, e.latest, e.opened);
      // Discarded while out: the answer is what is saved, nothing to keep of ours.
      if (e.discards !== req.discards) takeIn(e, next, null, null, true);
      else takeIn(e, next, fields, req, true);
      return true;
    } catch (err) {
      // Discarded while out (Close without saving, the record deleted): nothing of it is kept.
      if (e.discards !== req.discards) return false;
      if (stale(err) && e.opts.reload && !retried) {
        retried = true;
        try {
          takeIn(e, await e.opts.reload(e.latest), null, null, false);
        } catch (again) {
          fail(e, again, fields, req.at);
          return false;
        }
        if (e.conflict) return false;
        continue;
      }
      fail(e, err, fields, req.at);
      return false;
    }
  }
}

function request<R, D>(e: Entry<R, D>, keys: string[]): Req<R> | null {
  const values = e.opts.payload(e.draft);
  const fields: Fields = {};
  // With a write out, `base` may still move (A, B, back to A): its turn decides (pick).
  for (const k of e.out ? keys.filter((k) => values[k] !== undefined) : unsaved(e, keys)) fields[k] = values[k];
  if (!Object.keys(fields).length) return null;
  return { fields, write: e.opts.write, at: e.edits, discards: e.discards };
}

function send<R, D>(e: Entry<R, D>, keys: string[]): Promise<boolean> {
  const req = request(e, keys);
  if (!req) return Promise.resolve(true);
  return queue(e, () =>
    e.conflict || e.uncertain || e.discards !== req.discards ? Promise.resolve(false) : attempt(e, req),
  );
}

/** Try again after an uncertain failure: read the record back first, then send what still differs. */
function retry<R, D>(e: Entry<R, D>, keys: string[]): Promise<boolean> {
  e.error = null;
  return queue(e, async () => {
    let next: R | null = null;
    try {
      if (e.opts.reload) next = await e.opts.reload(e.latest);
    } catch (err) {
      fail(e, err, {});
      return false;
    }
    // Each key the failed write sent, whatever the draft shows now: the server holds what we
    // sent (it landed: saved), what was saved before (it did not: sent again), or something
    // else (someone else's: a conflict). Without a reload nothing is known: sent again.
    const theirs = next === null ? null : sendable(e, e.opts.open(next));
    let clash = false;
    for (const [k, s] of e.errorKeys) {
      const t = theirs?.get(k);
      if (!theirs) e.base.set(k, undefined);
      else if (t === s) e.base.set(k, s);
      else if (t !== e.base.get(k)) clash = true;
    }
    e.uncertain = false;
    e.errorKeys = new Map();
    if (clash && next !== null) {
      e.conflict = next;
      e.failures++;
      return false;
    }
    if (next !== null) takeIn(e, next, null, null, false);
    const req = request(e, keys);
    return e.conflict ? false : req ? attempt(e, req) : true;
  });
}

const allBut = <R, D>(e: Entry<R, D>) => [...sendable(e, e.draft).keys()].filter((k) => !e.opts.held?.includes(k));
const textKeys = <R, D>(e: Entry<R, D>) => e.opts.text?.() ?? [];

function close<R, D>(e: Entry<R, D>): Promise<R | null> {
  // Also when Close is already under way: typing meanwhile set a timer, and close sends it.
  clearTimeout(e.timer);
  if (e.closing) return e.closing;
  const p = (async () => {
    for (;;) {
      if (e.out) {
        await e.chain;
        continue;
      }
      // A failed write is never sent again by Close: only Try again, or an edit of it, does.
      if (e.conflict || e.uncertain || e.errorKeys.size) return null;
      const keys = unsaved(e);
      if (!keys.length) return e.latest;
      // A failure that leaves nothing standing (a refusal of a value since changed) goes round again.
      await send(e, keys);
    }
  })();
  e.closing = p;
  void p.finally(() => {
    e.closing = null;
  });
  return p;
}

function release<R, D>(e: Entry<R, D>, editor: object) {
  e.editors.delete(editor);
  const newest = [...e.editors.values()].at(-1);
  if (newest) e.opts = newest;
  // A microtask, so StrictMode's remount (or a second editor) keeps the draft.
  queueMicrotask(() => {
    if (e.editors.size || drafts.get(e.key) !== (e as unknown)) return;
    void close(e).then((saved) => {
      if (e.editors.size || drafts.get(e.key) !== (e as unknown)) return;
      if (saved === null) {
        const title = stamp(e.draft, 'title') || stamp(e.latest, 'title');
        const name = typeof title === 'string' && title.trim() ? `“${title.trim()}”` : 'Your edit';
        // A draft without a key (useId) can never be opened again: kept, it would only make
        // every sign-out warn. Said plainly and dropped.
        if (e.key.startsWith('~')) {
          drafts.delete(e.key);
          toast.error(`${name} wasn’t saved.`);
          return;
        }
        // simplification: kept until the tab closes or reloads; localStorage is the way up.
        e.left = true;
        toast.error(`${name} wasn’t saved. Open it again to finish.`);
        return;
      }
      drafts.delete(e.key);
      for (const [k, r] of recent) if (Date.now() - r.at >= RECENT_MS) recent.delete(k);
      if (e.savedAt && Date.now() - e.savedAt < RECENT_MS) recent.set(e.key, { record: saved, at: e.savedAt });
    });
  });
}

function entry<R, D>(key: string): Entry<R, D> | undefined {
  return drafts.get(key) as Entry<R, D> | undefined;
}

function actions<R, D>(key: string) {
  const with_ =
    <A extends unknown[], T>(fn: (e: Entry<R, D>, ...a: A) => T, none: T) =>
    (...a: A): T => {
      const e = entry<R, D>(key);
      return e ? fn(e, ...a) : none;
    };
  return {
    edit: with_((e, patch: Partial<D>) => {
      e.draft = { ...e.draft, ...patch };
      e.edits++;
      for (const k of Object.keys(patch)) {
        e.stamp.set(k, e.edits);
      }
      // Any edit ends a refusal: the server may have refused the fields together (a title or a body).
      if (e.errorKeys.size && !e.uncertain) {
        e.error = null;
        e.errorKeys = new Map();
      }
      clearTimeout(e.timer);
      if (textKeys(e).length) e.timer = setTimeout(() => void send(e, textKeys(e)), PAUSE_MS);
      changed(e);
    }, undefined),
    save: with_((e, ...keys: string[]) => {
      const named = keys.length ? keys : allBut(e);
      if (e.uncertain) return retry(e, named);
      if (e.error && !e.errorKeys.size && !unsaved(e, named).length) {
        // An action's error: nothing of the draft to try again.
        e.error = null;
        changed(e);
      }
      return send(e, named);
    }, Promise.resolve(false)),
    leave: with_(
      (e, event: { currentTarget: EventTarget | null; relatedTarget?: EventTarget | null }, ...keys: string[]) => {
        // The window lost focus, not the field.
        if (typeof document !== 'undefined' && document.activeElement === event.currentTarget) return;
        // On the way to Close without saving: what is being thrown away is not sent.
        if (event.relatedTarget instanceof Element && event.relatedTarget.closest('[data-discard]')) return;
        void send(e, keys);
      },
      undefined,
    ),
    close: with_((e) => close(e), Promise.resolve(null)),
    run: with_((e, action: (latest: R) => Promise<R>) => {
      const { failures, discards } = e;
      return queue(e, async () => {
        // Uncertain: Try again comes first, or a reload here could replace what is on screen.
        if (e.conflict || e.uncertain || e.failures !== failures || e.discards !== discards) return false;
        try {
          takeIn(e, await action(e.latest), {}, null, true);
          return true;
        } catch (err) {
          if (stale(err) && e.opts.reload) {
            try {
              takeIn(e, await e.opts.reload(e.latest), null, null, false);
            } catch {
              // The message below still holds.
            }
            fail(e, err, {});
            e.error = 'It changed somewhere else, so that wasn’t done. Try again.';
          } else fail(e, err, {});
          return false;
        }
      });
    }, Promise.resolve(false)),
    useTheirs: with_((e) => {
      const theirs = e.conflict ?? e.latest;
      e.latest = theirs;
      reset(e);
    }, undefined),
    keepMine: with_((e) => {
      const theirs = e.conflict;
      if (!theirs) return;
      // What is on screen is sent over their version.
      e.latest = theirs;
      e.base = sendable(e, e.opts.open(theirs));
      e.conflict = null;
      e.error = null;
      e.errorKeys = new Map();
      e.uncertain = false;
      changed(e);
      void send(e, allBut(e));
    }, undefined),
    discard: with_((e) => {
      if (e.conflict) e.latest = e.conflict;
      reset(e);
    }, undefined),
  };
}

/** The draft back to `latest`; queued requests are dropped. */
function reset<R, D>(e: Entry<R, D>) {
  e.conflict = null;
  e.draft = e.opts.open(e.latest);
  e.base = sendable(e, e.draft);
  e.error = null;
  e.errorKeys = new Map();
  e.uncertain = false;
  e.discards++;
  clearTimeout(e.timer);
  changed(e);
}

/**
 * The draft of one record, shared by every editor open on `key` (`null`: this editor's own).
 */
export function useDraft<R, D extends object>(key: string | null, options: DraftOptions<R, D>): Draft<R, D> {
  const own = useId();
  const k = key ?? `~${own}`;
  const snap = useSyncExternalStore(
    useMemo(
      () => (listener: () => void) => {
        const set = listeners.get(k) ?? new Set();
        listeners.set(k, set);
        set.add(listener);
        return () => {
          set.delete(listener);
        };
      },
      [k],
    ),
    () => (entry<R, D>(k) ?? create(k, options)).snap,
  );
  const act = useMemo(() => actions<R, D>(k), [k]);
  const latestOptions = useRef(options);
  const [me] = useState(() => ({}));

  useEffect(() => {
    latestOptions.current = options;
    const e = entry<R, D>(k);
    if (!e?.editors.has(me)) return;
    e.editors.set(me, options);
    if ([...e.editors.keys()].at(-1) === me) e.opts = options;
  });
  useEffect(() => {
    const e = entry<R, D>(k) ?? create(k, latestOptions.current);
    e.editors.set(me, latestOptions.current);
    e.opts = latestOptions.current;
    e.left = false;
    return () => release(e, me);
  }, [k, me]);
  const { record } = options;
  useEffect(() => takeDraft(k, record), [k, record]);

  return { ...snap, ...act };
}

/** A copy of the record from elsewhere (a poll, a list, a window focus): taken in whole if it
 *  is newer and the draft is settled (nothing unsaved or out, no error, no conflict); otherwise
 *  ignored, and a clash shows only when our own write is refused with a 409. */
export function takeDraft<R>(key: string, record: R) {
  const e = entry<R, object>(key);
  if (!e || !newer(record, e.latest) || e.out || e.error || e.conflict || e.uncertain) return;
  // The screen is exactly the record: nothing unsaved, no blank title, no space just typed.
  if (json(e.opts.same?.(e.draft) ?? e.draft) !== json(e.opts.open(e.latest))) return;
  e.opened = e.opts.rebase?.(e.opened, e.latest, record) ?? e.opened;
  e.latest = record;
  e.draft = e.opts.open(record);
  e.base = sendable(e, e.draft);
  changed(e);
}

/** A write to the record from outside its editor (an undo): it waits its turn. With no editor,
 *  its answer replaces the copy kept for the 30-second rule. */
export async function inTurn<T>(key: string, write: () => Promise<T>): Promise<T> {
  const e = entry<T, object>(key);
  if (!e) {
    const next = await write();
    if (recent.has(key)) recent.set(key, { record: next, at: Date.now() });
    return next;
  }
  return queue(e, async () => {
    const next = await write();
    takeIn(e, next, {}, null, false);
    e.opened = next;
    return next;
  });
}

/** Throw away a record's draft, open or left behind after a failed save (its record was archived). */
export function discardDraft(key: string) {
  const e = entry(key);
  if (!e) return;
  reset(e);
  if (!e.editors.size) drafts.delete(key);
}

/** The newest copy of a record the store has: its draft's, or one saved just before its draft closed. */
export function savedRecord<R>(key: string): R | undefined {
  return (entry<R, object>(key)?.latest ?? recent.get(key)?.record) as R | undefined;
}

/** Close every draft (of one group): true when everything is saved. */
export async function flushDrafts(group?: string): Promise<boolean> {
  const all = [...drafts.values()].filter((e) => group === undefined || e.opts.group === group);
  const saved = await Promise.all(all.map((e) => (e.left ? false : close(e).then((r) => r !== null))));
  return saved.every(Boolean);
}

/** Forget every draft. For tests: the store is module state. */
export function resetDrafts() {
  drafts.forEach((e) => clearTimeout(e.timer));
  drafts.clear();
  recent.clear();
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    drafts.forEach((e) => {
      if (!e.left) void close(e);
    });
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return;
    drafts.forEach((e) => {
      if (e.editors.size && !e.left) void send(e, textKeys(e));
    });
  });
}

/** Unsaved work outside the store (a note still being created) that sign-out waits for. */
const others = new Set<() => Promise<boolean>>();

/** `check` settles what it can (never by sending again): true when nothing is left unsaved. */
export function waitBeforeSignOut(check: () => Promise<boolean>) {
  others.add(check);
}

/** Before signing out: save every draft, waiting at most 3 seconds, and ask when
 *  something could not be saved. True to go ahead. */
export async function flushBeforeSignOut(): Promise<boolean> {
  const late = new Promise<boolean>((done) => setTimeout(() => done(false), 3000));
  const all = Promise.all([flushDrafts(), ...[...others].map((check) => check())]).then((r) => r.every(Boolean));
  if (await Promise.race([all, late])) return true;
  return window.confirm('Some changes could not be saved. Sign out anyway?');
}
