import { BASE } from '../../core/app';
import { mayLockPage, showsViews, shortNameLabel } from '../../plans/features';
// Simple Sites — the home page: the account's pages and short links, a box to
// publish a page (pasted, or from a file) and one to make a short link. Agents do
// most publishing through the agent link; this is where the person sees it all,
// takes things down, and deletes (the one place anything is deleted).
import { useCallback, useEffect, useId, useRef, useState, type FocusEvent } from 'react';
import { SITE_MAX_BYTES } from './types';
import { apiErrorMessage } from '../../core/api/client';
import { SaveStatus } from '../../shared/autosave/SaveStatus';
import { discardDraft, flushDrafts, useDraft } from '../../shared/autosave/useDraft';
import { CopyButton } from '../todo-gtd/components/CopyButton';
import { ExtensionCard } from '../../plans/offers';
import { useSession } from '../todo-gtd/session';
import {
  checkShortName,
  copySite,
  createLink,
  createPage,
  deleteSite,
  downloadZip,
  listSites,
  updateSite,
} from './api';
import { SitesData } from './SitesData';
import { SitesHistory } from './SitesHistory';
import { SitesViews } from './SitesViews';
import { SitesShell } from './SitesShell';
import type { Site, SiteCaps } from './types';

function sizeLabel(bytes: number) {
  if (bytes === 0) return '0 KB';
  if (bytes < 1_000_000) return `${Math.max(1, Math.round(bytes / 1000))} KB`;
  if (bytes < 1_000_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
}

const inputCls =
  'min-w-0 rounded-lg border border-line bg-cream px-3 py-2 text-base sm:text-sm text-charcoal focus:border-brand focus:outline-none';
const btnCls =
  'shrink-0 rounded-lg bg-brand-dark px-4 py-2 font-heading text-sm text-white hover:bg-brand-deep disabled:opacity-40';
const smallBtn =
  'rounded-lg border border-line bg-cream px-3 py-1.5 text-sm font-heading text-charcoal hover:bg-sand disabled:opacity-40';
const NAME_HINT = 'Optional: up to 20 lowercase letters, digits or hyphens, shown in the address';

// Every folder's name, for the folder fields' suggestions (one <datalist> on the page).
const FOLDERS_LIST = 'site-folders';

/** Only what was filled in, so an empty form sends neither. */
function filed(note: string, folder: string): { note?: string; folder?: string } {
  return { ...(note.trim() ? { note } : {}), ...(folder.trim() ? { folder } : {}) };
}

/** A page's or link's private note and folder, as form fields. With `onLeave`, the folder is
 *  saved on leaving it or on Enter (a saved row's details). */
function Filing({
  note,
  folder,
  onNote,
  onFolder,
  onLeave,
  onFolderEnter,
}: {
  note: string;
  folder: string;
  onNote: (v: string) => void;
  onFolder: (v: string) => void;
  onLeave?: (e: FocusEvent, key: 'note' | 'folder') => void;
  onFolderEnter?: () => void;
}) {
  const ids = { note: useId(), folder: useId() };
  return (
    <div className="mt-2 grid gap-2 sm:grid-cols-[1fr_12rem]">
      <div>
        <label htmlFor={ids.note} className="block text-sm text-charcoal">
          Note <span className="text-muted">(only you see it)</span>
        </label>
        <input
          id={ids.note}
          value={note}
          onChange={(e) => onNote(e.target.value)}
          onBlur={(e) => onLeave?.(e, 'note')}
          maxLength={500}
          placeholder="Who it is for"
          className={`${inputCls} mt-1 w-full`}
        />
      </div>
      <div>
        <label htmlFor={ids.folder} className="block text-sm text-charcoal">
          Folder
        </label>
        <input
          id={ids.folder}
          value={folder}
          onChange={(e) => onFolder(e.target.value)}
          onBlur={(e) => onLeave?.(e, 'folder')}
          onKeyDown={(e) => {
            if (!onFolderEnter || e.key !== 'Enter' || e.nativeEvent.isComposing) return;
            e.preventDefault();
            onFolderEnter();
          }}
          maxLength={60}
          list={FOLDERS_LIST}
          placeholder="None"
          className={`${inputCls} mt-1 w-full`}
        />
      </div>
    </div>
  );
}

/** The Super Short URL panel: a made-up name already in the box, a live answer on whether
 * the name is free, and the claim. It opens under the card's buttons, like the password box. */
function SuperShortPanel({
  site,
  host,
  used,
  cap,
  busy,
  onClaim,
  onClose,
}: {
  site: Site;
  host: string;
  used: number;
  cap?: number;
  busy: boolean;
  onClaim: (name: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const [name, setName] = useState('');
  const [hint, setHint] = useState<{ name: string; free: boolean; why?: string } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const asked = useRef(0);
  // Only the newest answer counts, so a slow reply for an older name never shows.
  const ask = useCallback(
    (wanted?: string) => {
      const n = ++asked.current;
      checkShortName(site.id, wanted).then(
        (r) => {
          if (n !== asked.current) return;
          if (wanted === undefined) setName(r.name);
          setHint(r);
        },
        (e) => {
          if (n !== asked.current) return;
          if (wanted === undefined) setName(''); // a failed suggestion: the box empties and says why
          setHint({ name: wanted ?? '', free: false, why: apiErrorMessage(e, 'Could not check it.') });
        },
      );
    },
    [site.id],
  );
  const shuffle = () => {
    setHint(null);
    ask();
    input.current?.focus();
  };
  useEffect(() => {
    ask();
    input.current?.focus();
  }, [ask]);
  const type = (raw: string) => {
    const next = raw.toLowerCase().replace(/[^a-z0-9-]/g, '');
    setName(next);
    setHint(null);
    ++asked.current;
    // From three: the server says which short words are reserved (app, api, mcp).
    if (next.length >= 3 && next !== site.short_name) ask(next);
  };
  const local = name.length < 4 ? 'At least 4 characters' : name === site.short_name ? 'This is its name now' : null;
  const answer = hint?.name === name ? hint : null;
  const free = !local && !!answer?.free;
  // A refusal (the account's limit, a failed request) shows even over an empty box.
  const message = answer && !answer.free ? answer.why : (local ?? (answer ? '✓ Available' : 'Checking…'));

  return (
    <form
      className="mt-2 rounded-xl border border-brand bg-sand/40 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (free && !busy) {
          const n = asked.current;
          void onClaim(name).then((ok) => {
            // Taken meanwhile, or refused: ask again, so the hint says why, unless a newer name was typed.
            if (!ok && n === asked.current) {
              setHint(null);
              ask(name);
            }
          });
        }
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
    >
      <p className="font-heading text-sm font-bold text-charcoal">
        {site.short_name ? 'Change the Super Short URL' : 'Get a Super Short URL'}
      </p>
      <div className="mt-2 flex max-w-md items-stretch overflow-hidden rounded-lg border border-line bg-cream focus-within:border-brand">
        <span className="py-2 pr-0.5 pl-3 font-mono text-lg font-semibold text-muted select-none">{host}</span>
        <input
          ref={input}
          value={name}
          onChange={(e) => type(e.target.value)}
          maxLength={30}
          autoComplete="off"
          spellCheck={false}
          aria-label="Short name"
          className="min-w-0 flex-1 bg-transparent py-2 pr-2 font-mono text-lg font-semibold text-charcoal focus:outline-none"
        />
        <button
          type="button"
          onClick={shuffle}
          title="Another made-up name"
          aria-label="Another made-up name"
          className="border-l border-line px-3 text-lg hover:bg-sand"
        >
          🎲
        </button>
      </div>
      <p
        role="status"
        className={`mt-1 min-h-5 text-sm ${free ? 'text-green-700' : local ? 'text-muted' : 'text-brand-ink'}`}
      >
        {message}
      </p>
      <p className="mt-1 text-xs text-muted">
        ⚠︎ Short names can be guessed. Use one for pages you want people to find, not private ones.
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button type="submit" disabled={busy || !free} className={btnCls}>
          Claim it
        </button>
        <button type="button" className={smallBtn} onClick={onClose}>
          Cancel
        </button>
        {!!cap && (
          <span className="ml-auto text-xs text-muted">
            {used} of {cap} used
          </span>
        )}
      </div>
    </form>
  );
}

/** A saved row's note and folder, saved as you go: the note after a pause, the folder on
 *  leaving it or Enter, both at Close or when the page is left. Filing never moves a page up
 *  the recent list. */
function Details({ site, onSaved, onClose }: { site: Site; onSaved: (site: Site) => void; onClose: () => void }) {
  const d = useDraft(`site:${site.id}`, {
    record: site,
    open: (s: Site) => ({ note: s.note ?? '', folder: s.folder ?? '' }),
    // As the server stores them: a note trimmed, a folder on one line with single spaces.
    payload: (v) => ({ note: v.note.trim(), folder: v.folder.split(/\s+/).filter(Boolean).join(' ') }),
    write: (fields, latest) => updateSite(latest.id, fields),
    text: () => ['note'],
    group: `site:${site.id}`,
    onSaved,
  });
  const close = async () => {
    if (await d.close()) onClose();
  };
  return (
    <div className="mt-2">
      <Filing
        note={d.draft.note}
        folder={d.draft.folder}
        onNote={(note) => d.edit({ note })}
        onFolder={(folder) => d.edit({ folder })}
        onLeave={(e, key) => d.leave(e, key)}
        onFolderEnter={() => void d.save('folder')}
      />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button type="button" className={btnCls} onClick={() => void close()}>
          Close
        </button>
        <SaveStatus
          status={d.status}
          errorMessage={d.error}
          onRetry={d.retry ? () => void d.save() : undefined}
          onDiscard={() => {
            d.discard();
            onClose();
          }}
        />
      </div>
    </div>
  );
}

function Row({
  now,
  site,
  shortUsed,
  shortCap,
  maxBytes = SITE_MAX_BYTES,
  onMade,
  onChanged,
  onError,
  editing,
  setEditing,
  onSaved,
}: {
  now: number;
  site: Site;
  shortUsed: number;
  shortCap?: number;
  maxBytes?: number;
  onMade: (site: Site) => void;
  onChanged: () => void;
  onError: (message: string) => void;
  /** Its note and folder are open: it stays on screen whatever the filter says. */
  editing: boolean;
  setEditing: (on: boolean) => void;
  /** Its note or folder was saved: the row takes the answer, nothing else reloads. */
  onSaved: (site: Site) => void;
}) {
  const [busy, setBusy] = useState(false);
  const expiry = site.owner_expires_at;
  const expired = !!expiry && Date.parse(expiry) <= now;
  const live = site.status === 'published' && !expired;
  const when = expiry ? new Date(expiry).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
  // The account may add locks; taking a lock off is always allowed.
  const session = useSession().session;
  const canLock = site.kind === 'page' && mayLockPage(session);

  /** True when the action went through. */
  const run = async <T,>(
    action: () => Promise<T>,
    failed: string,
    onSuccess: (result: T) => void = onChanged,
  ): Promise<boolean> => {
    setBusy(true);
    onError('');
    let ok = false;
    try {
      onSuccess(await action());
      ok = true;
    } catch (e) {
      onError(apiErrorMessage(e, failed));
    }
    setBusy(false);
    return ok;
  };
  const remove = () => {
    const what = site.kind === 'page' ? 'page' : 'short link';
    if (
      !window.confirm(
        `Delete this ${what} for good?\n\n${site.address} stops working, and ` +
          'it cannot be brought back. Take it down instead to keep it.',
      )
    )
      return;
    void run(async () => {
      await deleteSite(site.id);
      discardDraft(`site:${site.id}`); // a note that failed to save has nothing left to save into
    }, 'Could not delete it — try again.');
  };
  const [shortening, setShortening] = useState(false);
  // The name the owner is freeing: a confirmation never carries over to a newly claimed one.
  const [freeing, setFreeing] = useState<string | null>(null);
  // A link's own address is its short one; a page's is beside it.
  const shortUrl = site.kind === 'page' ? site.short_address : site.address;
  const shortHost = `${new URL(shortUrl ?? site.address).host}/`;
  const claim = async (name: string) => {
    const ok = await run(() => updateSite(site.id, { short_name: name }), 'Could not get that Super Short URL.');
    if (ok) setShortening(false);
    return ok;
  };
  const free = async () => {
    if (await run(() => updateSite(site.id, { short_name: '' }), 'Could not free it — try again.')) setFreeing(null);
  };
  // A masked field, not window.prompt: the password never shows on screen.
  const [locking, setLocking] = useState(false);
  // Not for a synced folder of files: new content would replace every file with one body.
  const canReplace = site.kind === 'page' && site.layout !== 'files';
  const [replacing, setReplacing] = useState(false);
  const replace = async (content: string, format: Format) => {
    const ok = await run(() => updateSite(site.id, { content, format }), 'Could not replace it — try again.');
    if (ok) setReplacing(false);
    return ok;
  };
  const [password, setPassword] = useState('');
  const lock = async () => {
    // Kept on a failure (busy, refused, offline), so the owner can simply try again.
    if (await run(() => updateSite(site.id, { password }), 'Could not lock it — try again.')) {
      setLocking(false);
      setPassword('');
    }
  };

  return (
    <li className="rounded-xl border border-line-faint bg-cream p-3">
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="font-heading font-bold text-charcoal">{site.title || 'Untitled'}</span>
        <span className="text-xs text-muted">
          {site.suspended_at
            ? 'Taken down by the operator'
            : live
              ? 'Live'
              : expired
                ? `Expired ${when}`
                : 'Taken down'}
          {site.kind === 'page' && ` · ${sizeLabel(site.size ?? site.bytes ?? 0)}`}
          {site.layout === 'files' && ` · ${site.file_count} files`}
          {` · ${site.updated_at.slice(0, 10)}`}
          {showsViews(site) && ` · ${site.views} ${site.views === 1 ? 'view' : 'views'}`}
          {site.locked && ' · 🔒 Password'}
          {live && expiry && ` · Expires ${when}`}
        </span>
        {site.folder && (
          <span className="rounded-full bg-sand px-2 py-0.5 text-xs text-charcoal">📁 {site.folder}</span>
        )}
      </div>
      {site.expires_at && (
        <p className="mt-1 text-sm text-brand-ink">
          {Date.parse(site.expires_at) <= now
            ? 'This site is down'
            : `Comes down in ${Math.ceil((Date.parse(site.expires_at) - now) / 86_400_000)} days`}
          :{' '}
          <a href={BASE + '/app/connect/email'} className="underline">
            confirm your email
          </a>
          .
        </p>
      )}
      {site.note && <p className="mt-1 text-sm text-muted">{site.note}</p>}
      {site.kind === 'link' && <p className="mt-1 truncate text-xs text-muted">Goes to {site.target}</p>}
      {site.short_name && shortUrl && (
        <div className="mt-2 inline-flex max-w-full flex-wrap items-center gap-2 rounded-lg border border-line bg-sand/60 px-3 py-1.5">
          <span className="text-[11px] font-bold tracking-wide text-brand-ink uppercase">Super short</span>
          <a
            href={shortUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={`min-w-0 truncate font-mono text-lg font-semibold ${live ? 'text-brand-ink' : 'text-muted line-through'}`}
          >
            {shortUrl.replace(/^https?:\/\//, '')}
          </a>
          <CopyButton text={() => shortUrl} label="Copy the Super Short URL" />
          {freeing === site.short_name ? (
            <span className="flex flex-wrap items-center gap-2 text-xs text-charcoal">
              It stops working, and anyone may take it.
              <button type="button" disabled={busy} className={smallBtn} onClick={() => void free()}>
                Free it
              </button>
              <button type="button" className={smallBtn} onClick={() => setFreeing(null)}>
                Keep it
              </button>
            </span>
          ) : (
            <button
              type="button"
              disabled={busy}
              className="text-xs text-muted underline"
              onClick={() => setFreeing(site.short_name ?? null)}
            >
              Free
            </button>
          )}
        </div>
      )}
      {!(site.kind === 'link' && site.short_name) && (
        <div className="mt-2 flex items-center gap-2">
          <a
            href={site.address}
            target="_blank"
            rel="noopener noreferrer"
            className={`min-w-0 truncate text-sm underline ${live ? 'text-brand-ink' : 'text-muted line-through'}`}
          >
            {site.address}
          </a>
          <CopyButton text={() => site.address} label="Copy the address" />
        </div>
      )}
      {site.short_address && !site.short_name && (
        <div className="mt-1 flex items-center gap-2">
          <span className="min-w-0 truncate text-xs text-muted">Short: {site.short_address}</span>
          <CopyButton text={() => site.short_address ?? ''} label="Copy the short address" />
        </div>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy}
          className={smallBtn}
          onClick={() =>
            void run(
              () => updateSite(site.id, { status: live ? 'unpublished' : 'published' }),
              'Could not change it — try again.',
            )
          }
        >
          {live ? 'Take down' : 'Put back up'}
        </button>
        {live && (
          <select
            aria-label="Expiry"
            disabled={busy}
            value=""
            className={smallBtn}
            onChange={(e) => {
              const value = e.target.value;
              if (value)
                void run(
                  () => updateSite(site.id, { expires: value === 'never' ? '' : value }),
                  'Could not set the expiry. Try again.',
                );
            }}
          >
            <option value="">{expiry ? 'Change expiry…' : 'Expires…'}</option>
            {expiry && <option value="never">Never</option>}
            <option value="1h">In 1 hour</option>
            <option value="1d">In 1 day</option>
            <option value="7d">In 7 days</option>
            <option value="30d">In 30 days</option>
          </select>
        )}
        {canReplace && !replacing && (
          <button type="button" disabled={busy} className={smallBtn} onClick={() => setReplacing(true)}>
            Replace content
          </button>
        )}
        {site.kind === 'page' && (
          <button
            type="button"
            disabled={busy}
            className={smallBtn}
            onClick={() => void run(() => downloadZip(site.id), 'Could not download the zip.')}
          >
            Download zip
          </button>
        )}
        {canLock && !locking && (
          <button type="button" disabled={busy} className={smallBtn} onClick={() => setLocking(true)}>
            {site.locked ? 'Change password' : 'Lock with a password'}
          </button>
        )}
        {site.locked && (
          <button
            type="button"
            disabled={busy}
            className={smallBtn}
            onClick={() => void run(() => updateSite(site.id, { password: '' }), 'Could not unlock it — try again.')}
          >
            Remove password
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          aria-expanded={shortening}
          className={shortening ? smallBtn.replace('border-line bg-cream', 'border-brand bg-sand') : smallBtn}
          onClick={() => {
            setShortening(!shortening);
            setFreeing(null);
          }}
        >
          {site.short_name ? 'Change Super Short URL' : 'Super Short URL'}
          <span aria-hidden className={`ml-1.5 inline-block transition-transform ${shortening ? 'rotate-180' : ''}`}>
            ▾
          </span>
        </button>
        {!editing && (
          <button type="button" disabled={busy} className={smallBtn} onClick={() => setEditing(true)}>
            Note &amp; folder
          </button>
        )}
        {site.kind === 'page' && !site.suspended_at && (
          <button
            type="button"
            disabled={busy}
            className={smallBtn}
            onClick={() =>
              void run(
                async () => {
                  // A copy is of what is saved: a note or folder on its way lands first.
                  if (!(await flushDrafts(`site:${site.id}`)))
                    throw new Error('That wasn’t done: the note isn’t saved yet. Finish it first.');
                  return copySite(site.id);
                },
                'Could not duplicate it — try again.',
                onMade,
              )
            }
          >
            Duplicate
          </button>
        )}
        <button type="button" disabled={busy} className={smallBtn} onClick={remove}>
          Delete
        </button>
      </div>
      {shortening && (
        <SuperShortPanel
          site={site}
          host={shortHost}
          used={shortUsed}
          cap={shortCap}
          busy={busy}
          onClaim={claim}
          onClose={() => setShortening(false)}
        />
      )}
      {replacing && canReplace && (
        <ReplaceContent
          site={site}
          maxBytes={maxBytes}
          busy={busy}
          onReplace={replace}
          onClose={() => setReplacing(false)}
        />
      )}
      <SitesViews site={site} />
      {site.kind === 'page' && <SitesData site={site} onChanged={onChanged} />}
      {site.kind === 'page' && <SitesHistory site={site} onChanged={onChanged} />}
      {editing && <Details site={site} onSaved={onSaved} onClose={() => setEditing(false)} />}
      {locking && (
        <form
          className="mt-2 flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void lock();
          }}
        >
          <input
            type="password"
            autoComplete="new-password"
            autoFocus
            required
            minLength={4}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            aria-label="Password for this page"
            placeholder="4 to 200 characters"
            className={`${inputCls} w-56`}
          />
          <button type="submit" disabled={busy || password.length < 4} className={btnCls}>
            Save
          </button>
          <button
            type="button"
            className={smallBtn}
            onClick={() => {
              setLocking(false);
              setPassword('');
            }}
          >
            Cancel
          </button>
          <p className="basis-full text-xs text-muted">
            Visitors type it once per device. Changing it asks everyone again.
          </p>
        </form>
      )}
    </li>
  );
}

type Format = 'markdown' | 'html';

/** A page's body as form fields: pasted or from a file, with its format. Calls onBusy while
 * a file is read, so its form can hold until the text is in the box. */
function ContentFields({
  content,
  format,
  maxBytes,
  label,
  onContent,
  onFormat,
  onBusy,
  onError,
}: {
  content: string;
  format: Format;
  maxBytes: number;
  label: string;
  onContent: (v: string) => void;
  onFormat: (v: Format) => void;
  onBusy: (reading: boolean) => void;
  onError: (message: string) => void;
}) {
  const ids = { content: useId(), format: useId() };
  const fromFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > maxBytes) {
      onError(`A page is at most ${maxBytes / 1_000_000} MB.`);
      return;
    }
    onError('');
    onBusy(true);
    const text = await file.text().catch(() => null);
    onBusy(false);
    if (text === null) {
      onError('Could not read that file.');
      return;
    }
    onContent(text);
    onFormat(/\.html?$/i.test(file.name) ? 'html' : 'markdown');
  };
  return (
    <>
      <label htmlFor={ids.content} className="mt-2 block text-sm text-charcoal">
        {label}
      </label>
      <textarea
        id={ids.content}
        value={content}
        onChange={(e) => onContent(e.target.value)}
        rows={6}
        className={`${inputCls} mt-1 w-full font-mono`}
        placeholder="# My page"
      />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          type="file"
          accept=".md,.markdown,.txt,.html,.htm"
          aria-label="Pick a file"
          onChange={(e) => {
            // Taken into the box, then cleared, so the same file can be picked again.
            void fromFile(e.target.files?.[0]);
            e.target.value = '';
          }}
          className="text-sm text-muted"
        />
        <label htmlFor={ids.format} className="sr-only">
          Format
        </label>
        <select
          id={ids.format}
          value={format}
          onChange={(e) => onFormat(e.target.value as Format)}
          className={inputCls}
        >
          <option value="markdown">Markdown</option>
          <option value="html">HTML</option>
        </select>
      </div>
    </>
  );
}

/** New content for a page: the address, title, name, password and data stay as they are. */
function ReplaceContent({
  site,
  maxBytes,
  busy,
  onReplace,
  onClose,
}: {
  site: Site;
  maxBytes: number;
  busy: boolean;
  onReplace: (content: string, format: Format) => Promise<boolean>;
  onClose: () => void;
}) {
  const [content, setContent] = useState('');
  const [format, setFormat] = useState<Format>(site.format === 'html' ? 'html' : 'markdown');
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');
  return (
    <form
      className="mt-2 rounded-xl border border-brand bg-sand/40 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        void onReplace(content, format);
      }}
    >
      <fieldset disabled={busy || reading}>
        <p className="font-heading text-sm font-bold text-charcoal">Replace content</p>
        <ContentFields
          content={content}
          format={format}
          maxBytes={maxBytes}
          label="Paste the new Markdown or HTML, or pick a file"
          onContent={setContent}
          onFormat={setFormat}
          onBusy={setReading}
          onError={setError}
        />
        <p className="mt-1 text-xs text-muted">
          The address stays the same, so anyone with the link sees the new version on their next load.
        </p>
        <div className="mt-2 flex gap-2">
          <button type="submit" disabled={!content.trim()} className={btnCls}>
            {busy ? 'Replacing…' : 'Replace'}
          </button>
          <button type="button" className={smallBtn} onClick={onClose}>
            Cancel
          </button>
        </div>
      </fieldset>
      {error && (
        <p role="alert" className="mt-2 text-sm text-brand-ink">
          {error}
        </p>
      )}
    </form>
  );
}

function NewPage({ maxBytes = SITE_MAX_BYTES, onMade }: { maxBytes?: number; onMade: (site: Site) => void }) {
  const ids = { name: useId() };
  const [content, setContent] = useState('');
  const [format, setFormat] = useState<Format>('markdown');
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [folder, setFolder] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // The form is held while a file is read, so nothing can be published, typed or
  // picked before its text is in the box.
  const [reading, setReading] = useState(false);

  const publish = async () => {
    setBusy(true);
    setError('');
    try {
      onMade(
        await createPage({ content, format, name: name.trim().toLowerCase() || undefined, ...filed(note, folder) }),
      );
      setContent('');
      setName('');
      setNote('');
    } catch (e) {
      setError(apiErrorMessage(e, 'Could not publish it — try again.'));
    }
    setBusy(false);
  };

  return (
    <form
      className="rounded-xl border border-line-faint bg-cream p-4"
      onSubmit={(e) => {
        e.preventDefault();
        void publish();
      }}
    >
      {/* Held while publishing, so nothing typed meanwhile is cleared by the success. */}
      <fieldset disabled={busy || reading}>
        <h2 className="font-heading text-base font-bold text-charcoal">New page</h2>
        <ContentFields
          content={content}
          format={format}
          maxBytes={maxBytes}
          label="Paste Markdown or HTML, or pick a file"
          onContent={setContent}
          onFormat={setFormat}
          onBusy={setReading}
          onError={setError}
        />
        <label htmlFor={ids.name} className="mt-2 block text-sm text-charcoal">
          Name
        </label>
        <input
          id={ids.name}
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={20}
          placeholder="menu"
          title={NAME_HINT}
          className={`${inputCls} mt-1 w-40`}
        />
        <p className="mt-1 text-xs text-muted">{NAME_HINT}.</p>
        <Filing note={note} folder={folder} onNote={setNote} onFolder={setFolder} />
        <button type="submit" disabled={!content.trim()} className={`${btnCls} mt-3`}>
          {busy ? 'Publishing…' : 'Publish'}
        </button>
      </fieldset>
      {error && (
        <p role="alert" className="mt-2 text-sm text-brand-ink">
          {error}
        </p>
      )}
    </form>
  );
}

// The server's cap decides: 0 on a hosted account until its email is confirmed, and
// never 0 on a one-list self-host. Undefined while the list loads.
function NewLink({ cap, onMade }: { cap: number | undefined; onMade: (site: Site) => void }) {
  const session = useSession().session;
  const mail = session?.mail === true;
  const ids = { url: useId(), name: useId(), short: useId() };
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [shortName, setShortName] = useState('');
  const [note, setNote] = useState('');
  const [folder, setFolder] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const make = async () => {
    setBusy(true);
    setError('');
    try {
      onMade(
        await createLink({
          url: url.trim(),
          name: name.trim().toLowerCase() || undefined,
          ...(shortName.trim() ? { short_name: shortName.trim() } : {}),
          ...filed(note, folder),
        }),
      );
      setUrl('');
      setName('');
      setShortName('');
      setNote('');
    } catch (e) {
      setError(apiErrorMessage(e, 'Could not make it — try again.'));
    }
    setBusy(false);
  };

  return (
    <form
      className="rounded-xl border border-line-faint bg-cream p-4"
      onSubmit={(e) => {
        e.preventDefault();
        void make();
      }}
    >
      <fieldset disabled={busy || !cap}>
        <h2 className="font-heading text-base font-bold text-charcoal">New short link</h2>
        {cap === 0 && (
          <p className="mt-1 text-sm text-muted">
            {mail
              ? 'Short links need a confirmed email. Add one in Settings.'
              : 'Short links need a confirmed email, and this server sends no mail, so they are off here.'}
          </p>
        )}
        <label htmlFor={ids.url} className="mt-2 block text-sm text-charcoal">
          Goes to
        </label>
        <input
          id={ids.url}
          type="url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://…"
          className={`${inputCls} mt-1 w-full`}
        />
        <label htmlFor={ids.name} className="mt-2 block text-sm text-charcoal">
          Name
        </label>
        <input
          id={ids.name}
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={20}
          placeholder="docs"
          title={NAME_HINT}
          className={`${inputCls} mt-1 w-40`}
        />
        <label htmlFor={ids.short} className="mt-2 block text-sm text-charcoal">
          {shortNameLabel()}
        </label>
        <input
          id={ids.short}
          value={shortName}
          onChange={(e) => setShortName(e.target.value)}
          minLength={4}
          maxLength={30}
          pattern="[a-z0-9-]{4,30}"
          placeholder="vancouver"
          className={`${inputCls} mt-1 w-full`}
        />
        <Filing note={note} folder={folder} onNote={setNote} onFolder={setFolder} />
        <button type="submit" disabled={!url.trim()} className={`${btnCls} mt-3 block`}>
          {busy ? 'Making…' : 'Make a short link'}
        </button>
      </fieldset>
      {error && (
        <p role="alert" className="mt-2 text-sm text-brand-ink">
          {error}
        </p>
      )}
    </form>
  );
}

export function SitesPage() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const sessionCaps = useSession().session?.caps;
  const [sites, setSites] = useState<Site[] | null>(null);
  const [caps, setCaps] = useState<SiteCaps | null>(null);
  const storageQuota = caps?.storage ?? sessionCaps?.storage;
  const storageUsed = caps?.storage_used ?? sessionCaps?.storage_used ?? 0;
  const [made, setMade] = useState<Site | null>(null);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const latest = useRef(0);

  const load = useCallback(() => {
    // Only the newest answer counts, failed or not: an older one arriving last would
    // bring back a deleted row, hide a new one, or show an error already put right.
    const asked = ++latest.current;
    listSites().then(
      (r) => {
        if (asked !== latest.current) return;
        setSites(r.sites);
        setCaps(r.caps);
        setLoadError('');
      },
      (e) => {
        if (asked === latest.current) setLoadError(apiErrorMessage(e, 'Could not load your sites.'));
      },
    );
  }, []);
  useEffect(load, [load]);
  const onMade = (site: Site) => {
    setMade(site);
    load();
  };
  // A row's action starts ('') or fails: a "made" note from an earlier action is no longer
  // what just happened, and its banner remounts for the next one.
  const onRowError = (message: string) => {
    setError(message);
    setMade(null);
  };
  // A row changed: the "made" note may now point at something taken down or deleted.
  const onChanged = () => {
    setMade(null);
    load();
  };
  // Rows whose note and folder are open: kept on screen until closed, though an edit may
  // take them out of the filter; the list reloads at Close.
  const [open, setOpen] = useState<Set<number>>(new Set());
  const setEditing = (id: number, on: boolean) => {
    setOpen((was) => {
      const next = new Set(was);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
    if (!on) load();
  };
  // Only what filing saved: a late answer must not bring back an older password or status.
  const onSaved = (site: Site) =>
    setSites((all) => all?.map((s) => (s.id === site.id ? { ...s, note: site.note, folder: site.folder } : s)) ?? all);

  // Filtered here, over the whole list (at most a few hundred rows): instant, and the
  // "x of cap" counts stay the account's.
  const [query, setQuery] = useState('');
  const [folder, setFolder] = useState<string | null>(null); // null: all; '': in none
  const folders = [...new Set((sites ?? []).map((s) => s.folder ?? '').filter(Boolean))].sort((a, b) =>
    a.localeCompare(b),
  );
  // As the server's casefold(): up then down, then the two letters that still differ (ß, final ς).
  const fold = (t: string) => t.toUpperCase().toLowerCase().replace(/ß/g, 'ss').replace(/ς/g, 'σ');
  const words = fold(query).split(/\s+/).filter(Boolean);
  const shown = (s: Site) =>
    (folder === null || (s.folder ?? '') === folder) &&
    words.every((w) =>
      [s.title, s.note, s.folder, s.name, s.code, s.target, s.address, s.short_address].some((f) =>
        fold(f ?? '').includes(w),
      ),
    );
  const pages = sites?.filter((s) => s.kind === 'page') ?? [];
  const links = sites?.filter((s) => s.kind === 'link') ?? [];
  const filtering = folder !== null || words.length > 0;
  const shortUsed = sites?.filter((s) => s.short_name).length ?? 0;
  const section = (title: string, all: Site[], cap: number | undefined, empty: string) => {
    const rows = all.filter((s) => shown(s) || open.has(s.id));
    return (
      <section>
        <h2 className="font-heading text-lg font-bold text-charcoal">
          {title}
          {!!cap && (
            <span className="ml-2 text-sm font-normal text-muted">
              {all.length} of {cap}
            </span>
          )}
        </h2>
        {sites && rows.length === 0 && (
          <p className="mt-1 text-sm text-muted">{filtering && all.length ? 'None match.' : empty}</p>
        )}
        <ul className="mt-2 space-y-2">
          {rows.map((site) => (
            <Row
              key={site.id}
              now={now}
              site={site}
              shortUsed={shortUsed}
              shortCap={caps?.short_names}
              maxBytes={caps?.page_bytes}
              onMade={onMade}
              onChanged={onChanged}
              onError={onRowError}
              editing={open.has(site.id)}
              setEditing={(on) => setEditing(site.id, on)}
              onSaved={onSaved}
            />
          ))}
        </ul>
      </section>
    );
  };

  return (
    <SitesShell>
      <div className="mx-auto max-w-shell space-y-6">
        <p className="text-sm text-muted">
          Ask your AI to publish a page: it gets a short address to hand you. Pages are unlisted (only people with the
          address can open them) and can be taken down any time.
        </p>
        <ExtensionCard />
        {storageQuota !== undefined && (
          <div className="text-xs text-muted">
            <label htmlFor="site-storage">
              Storage: {sizeLabel(storageUsed)} of {sizeLabel(storageQuota)} · shared with Brain files
            </label>
            <meter
              id="site-storage"
              min={0}
              max={storageQuota}
              value={storageUsed}
              className="mt-1 block h-2 w-full accent-brand"
            />
          </div>
        )}
        {loadError && (
          <p role="alert" className="text-sm text-brand-ink">
            {loadError}
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-brand-ink">
            {error}
          </p>
        )}
        {made && (
          <p
            role="status"
            className="flex flex-wrap items-center gap-2 rounded-xl border border-line-faint bg-cream p-3 text-sm text-charcoal"
          >
            {made.kind === 'link'
              ? 'Made a short link:'
              : made.status === 'published'
                ? 'Published at'
                : 'Copied, taken down:'}
            <a href={made.address} target="_blank" rel="noopener noreferrer" className="text-brand-ink underline">
              {made.address}
            </a>
            <CopyButton text={() => made.address} label="Copy the address" />
          </p>
        )}
        <datalist id={FOLDERS_LIST}>
          {folders.map((f) => (
            <option key={f} value={f} />
          ))}
        </datalist>
        {!!sites?.length && (
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Search pages and links"
              placeholder="Search titles, notes, addresses"
              className={`${inputCls} min-w-0 flex-1`}
            />
            <select
              aria-label="Folder"
              value={folder ?? '\u0000all'}
              className={inputCls}
              onChange={(e) => setFolder(e.target.value === '\u0000all' ? null : e.target.value)}
            >
              <option value={'\u0000all'}>All folders</option>
              {folders.map((f) => (
                <option key={f} value={f}>
                  📁 {f}
                </option>
              ))}
              <option value="">No folder</option>
            </select>
          </div>
        )}
        {section('Pages', pages, caps?.pages, 'No pages yet.')}
        {section('Short links', links, caps?.links, 'No short links yet.')}
        <NewPage maxBytes={caps?.page_bytes} onMade={onMade} />
        <NewLink cap={caps?.links} onMade={onMade} />
      </div>
    </SitesShell>
  );
}
