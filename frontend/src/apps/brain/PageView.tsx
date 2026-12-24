// Common Brain — one page: Markdown rendered (raw HTML skipped), or an HTML page in a
// sandbox with no access to this site (an opaque origin: no cookies, no app). Edit,
// history, Share to Sites, archive, forget. Editing saves as you go: a field when you leave
// it, the format when picked, everything at Close or Back (never on a pause: a half-typed
// page is not worth a version). A Markdown page's frontmatter shows as a
// properties box, and its [[links]] (wikilinks.ts) are resolved in one batch when it opens:
// a known one opens that page, an unknown one stays text with a dotted underline.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Components } from 'react-markdown';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ApiError, apiErrorMessage } from '../../core/api/client';
import { ConflictNote } from '../../shared/autosave/ConflictNote';
import { SaveStatus } from '../../shared/autosave/SaveStatus';
import { flushDrafts, savedRecord, useDraft } from '../../shared/autosave/useDraft';
import { Markdown } from '../notes-gtd/Markdown';
import { brainGeneration, selectedBrain } from '../todo-gtd/brainSelection';
import { useSession } from '../todo-gtd/session';
import { download, getPage, resolveLinks, sharePage, updatePage } from './api';
import { BrainShell } from './BrainShell';
import { MoveToBrain } from './MoveToBrain';
import { HistoryDialog } from './HistoryDialog';
import type { Page } from './types';
import { ago, removedNote, splitFront, who } from './util';
import { remarkWikilinks, WIKI_HREF, wikiTargets } from './wikilinks';

const PLUGINS = [remarkWikilinks];
type Links = Awaited<ReturnType<typeof resolveLinks>>;

/** Links in the page: a [[link]] in the app (or plain text when it leads nowhere), any other a new tab. */
const anchor =
  (links: Links): Components['a'] =>
  ({ node: _node, href, children, ...props }) => {
    void _node; // react-markdown metadata must not become a DOM attribute.
    if (!href?.startsWith(WIKI_HREF)) {
      return (
        <a {...props} href={href} target="_blank" rel="noopener noreferrer" className="text-brand-ink underline">
          {children}
        </a>
      );
    }
    let key = href.slice(WIKI_HREF.length);
    try {
      key = decodeURIComponent(key);
    } catch {
      /* a hand-written bad escape: unresolved */
    }
    const hit = Object.hasOwn(links, key) ? links[key] : undefined;
    if (hit?.kind === 'file') {
      const name = hit.path.slice(hit.path.lastIndexOf('/') + 1);
      return (
        <button
          type="button"
          className="text-brand-ink underline"
          onClick={() => void download(`/files/${hit.id}`, name).catch(() => {})}
        >
          {children}
        </button>
      );
    }
    return hit ? (
      <Link to={`/p/${hit.id}`} className="text-brand-ink underline">
        {children}
      </Link>
    ) : (
      <span className="cb-wiki-missing" title="Nothing in your brain by that name yet">
        {children}
      </span>
    );
  };

export function PageView() {
  const id = Number(useParams().id);
  const [params, setParams] = useSearchParams();
  const [page, setPage] = useState<Page | null>(null);
  const [error, setError] = useState('');
  const [history, setHistory] = useState(false);
  const [shared, setShared] = useState('');
  const [notice, setNotice] = useState('');
  const [links, setLinks] = useState<Links>({});
  const navigate = useNavigate();
  const sitesOn = useSession().session?.apps.includes('sites') ?? false;
  const editing = params.get('edit') === '1';

  const key = pageKey(id);

  const load = useCallback(() => {
    getPage(id).then(
      (p) => {
        // A read started before a save can answer after it: the newer copy stays.
        setPage((was) => (was?.id === p.id && was.version > p.version ? was : p));
        setError('');
      },
      (e) => setError(apiErrorMessage(e, 'Could not open the page.')),
    );
  }, [id]);
  useEffect(() => {
    let live = true;
    // Out of the editor (Close, or Back): show the page once its last save has landed.
    void (editing ? Promise.resolve() : flushDrafts(key)).then(() => {
      if (live) load();
    });
    return () => {
      live = false;
    };
  }, [editing, key, load]);
  const markdown = page?.format === 'markdown' ? page.body : '';
  const { props, rest } = useMemo(() => splitFront(markdown), [markdown]);
  useEffect(() => {
    const targets = wikiTargets(markdown);
    let live = true;
    if (targets.length)
      resolveLinks(targets).then(
        (l) => {
          if (live) setLinks(l);
        },
        () => {},
      );
    return () => {
      live = false;
    };
  }, [markdown]);
  const components = useMemo(() => ({ a: anchor(links) }), [links]);

  /** The page an action names: after the editor's last save, which may still be on its way. */
  const ready = async (): Promise<Page | null> => {
    if (!page) return null;
    if (!(await flushDrafts(key))) {
      setError('Your edit isn’t saved yet. Open Edit to finish it.');
      return null;
    }
    const saved = savedRecord<Page>(key);
    return saved && saved.version > page.version ? saved : page;
  };
  const archive = async () => {
    const latest = await ready();
    if (!latest) return;
    try {
      const status = latest.status === 'archived' ? 'active' : 'archived';
      setPage(await updatePage(latest.id, { status, version: latest.version }));
      setError('');
    } catch (e) {
      setError(
        e instanceof ApiError && e.status === 409
          ? 'It changed somewhere else, so that wasn’t done. Try again.'
          : apiErrorMessage(e, 'Could not save it.'),
      );
      if (e instanceof ApiError && e.status === 409) load();
    }
  };
  const share = async () => {
    // The server shares what it holds: the edit still on its way lands first.
    if (!(await ready())) return;
    try {
      setShared((await sharePage(id)).address);
    } catch (e) {
      setError(apiErrorMessage(e, 'Could not share it.'));
    }
  };

  return (
    <BrainShell title={page?.title}>
      <Link to="/" className="text-sm text-muted hover:text-white">
        ← Your brain
      </Link>
      {error && (
        <p role="alert" className="mt-3 text-sm text-[#ff9db0]">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mt-3 text-sm text-[#ffcf9d]">
          {notice}
        </p>
      )}
      {page && !editing && (
        <article className="mt-3">
          <p className="font-mono text-xs text-[#22d3ee]">
            {page.path}
            {page.format === 'html' ? ' · HTML' : ''}
          </p>
          <h1 className="mt-1 font-heading text-3xl font-bold tracking-tight text-white">{page.title}</h1>
          <p className="mt-1 text-xs text-muted">
            {who(page.updated_by)} changed it {ago(page.updated_at)} · version {page.version}
            {page.status === 'archived' && ' · archived'}
          </p>
          <div className="mt-3 flex flex-wrap gap-2 text-sm">
            <button type="button" onClick={() => setParams({ edit: '1' })} className="cb-btn px-4 py-1.5 text-sm">
              Edit
            </button>
            <MoveToBrain kind="page" id={id} path={page.path} ready={ready} onMoved={() => navigate('/')} />
            <button type="button" onClick={() => setHistory(true)} className="cb-btn-ghost">
              History
            </button>
            {sitesOn && (
              <button type="button" onClick={() => void share()} className="cb-btn-ghost">
                Share to Sites
              </button>
            )}
            <button type="button" onClick={() => void archive()} className="cb-btn-ghost">
              {page.status === 'archived' ? 'Bring back' : 'Archive'}
            </button>
            <button
              type="button"
              onClick={() => navigate(`/forget/page/${page.id}`)}
              className="cb-btn-ghost hover:text-[#ff9db0]"
            >
              Forget
            </button>
          </div>
          {shared && (
            <p role="status" className="mt-3 text-sm text-charcoal">
              Shared on Simple Sites:{' '}
              <a href={shared} target="_blank" rel="noopener noreferrer" className="text-[#22d3ee] underline break-all">
                {shared}
              </a>
            </p>
          )}
          {props.length > 0 && (
            <dl
              aria-label="Properties"
              className="cb-panel mt-5 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 px-5 py-3 text-sm"
            >
              {props.map(([k, v], i) => [
                <dt key={`k${i}`} className="font-mono text-xs leading-5 text-muted">
                  {k}
                </dt>,
                <dd key={`v${i}`} className="break-words text-charcoal">
                  {v}
                </dd>,
              ])}
            </dl>
          )}
          <div className="cb-panel mt-5 p-5">
            {page.format === 'html' ? (
              <iframe
                title={page.title}
                sandbox="allow-scripts"
                srcDoc={page.body}
                className="h-[70vh] w-full rounded-lg bg-white"
              />
            ) : rest.trim() ? (
              <Markdown
                body={rest}
                plugins={PLUGINS}
                components={components}
                className="cb-md text-[15px] leading-relaxed text-charcoal"
              />
            ) : (
              <p className="text-sm text-muted">This page is empty.</p>
            )}
          </div>
        </article>
      )}
      {page && editing && (
        <PageEditor page={page} onSaved={setPage} onNotice={setNotice} onClose={() => setParams({})} />
      )}
      {!page && !error && <p className="mt-4 text-sm text-muted">Loading…</p>}
      {history && <HistoryDialog kind="page" id={id} onClose={() => setHistory(false)} onRestored={load} />}
    </BrainShell>
  );
}

const pageKey = (id: number) => `brain-page:${id}`;
/** A page whose save would take `confidential: true` off: the version and body the server
 *  asked about (and its message), and the one the person said to save anyway (used up by one
 *  attempt). Any other answer, or another version, asks afresh. */
interface Asked {
  version: number;
  body: string;
  message: string;
}
const asked = new Map<number, Asked>();
const confirmed = new Map<number, Asked>();

function confidentialRemoved(e: unknown): string | null {
  if (!(e instanceof ApiError) || e.status !== 400 || typeof e.detail !== 'object' || e.detail === null) return null;
  const d = e.detail as { confidential_removed?: boolean; message?: string };
  return d.confidential_removed ? (d.message ?? 'This change makes the page visible to more keys.') : null;
}

function PageEditor({
  page,
  onSaved,
  onNotice,
  onClose,
}: {
  page: Page;
  onSaved: (page: Page) => void;
  onNotice: (notice: string) => void;
  onClose: () => void;
}) {
  // The brain it opened in: a save that lands after a brain switch still goes there.
  const [brain] = useState(selectedBrain);
  const d = useDraft(pageKey(page.id), {
    record: page,
    open: (p: Page) => ({ title: p.title, path: p.path, format: p.format, body: p.body }),
    payload: (v) => ({
      title: v.title.trim() || undefined,
      path: v.path.trim() || undefined,
      format: v.format,
      body: v.body,
    }),
    write: async (fields, latest) => {
      const yes = confirmed.get(latest.id);
      confirmed.delete(latest.id);
      asked.delete(latest.id);
      const allow = yes?.version === latest.version && yes.body === fields.body;
      try {
        return await updatePage(
          latest.id,
          { ...fields, version: latest.version, ...(allow ? { allow_visible: true } : {}) },
          brain,
        );
      } catch (e) {
        const message = confidentialRemoved(e);
        if (message === null || typeof fields.body !== 'string') throw e;
        asked.set(latest.id, { version: latest.version, body: fields.body, message });
        throw new ApiError(400, message, message);
      }
    },
    reload: (latest) => getPage(latest.id, brain),
    // The server blanks secrets out of the title and body: what it kept replaces what was typed.
    settle: (next, sent) => (['title', 'body'] as const).filter((k) => k in sent && next[k] !== sent[k]),
    group: pageKey(page.id),
    onSaved: (p) => {
      onSaved(p);
      onNotice(removedNote(p.removed));
    },
  });
  // A Close that lands after a brain switch, or after the editor went, leaves the screen alone.
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const close = async () => {
    const generation = brainGeneration();
    if ((await d.close()) && live.current && generation === brainGeneration()) onClose();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && !e.defaultPrevented) void close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  const ask = asked.get(page.id);
  const askedNow =
    d.status === 'error' && ask?.message === d.error && ask.version === d.latest.version && ask.body === d.draft.body;
  const field = 'w-full rounded-lg border border-line bg-sand px-3 py-2 text-base text-charcoal sm:text-sm';
  return (
    <div className="mt-3 space-y-3">
      <input
        value={d.draft.title}
        onChange={(e) => d.edit({ title: e.target.value })}
        onBlur={(e) => d.leave(e, 'title')}
        aria-label="Title"
        placeholder="Title"
        className={`${field} font-heading text-xl font-bold`}
      />
      <div className="flex flex-wrap gap-2">
        <input
          value={d.draft.path}
          onChange={(e) => d.edit({ path: e.target.value })}
          onBlur={(e) => d.leave(e, 'path')}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
            e.preventDefault();
            void d.save('path');
          }}
          aria-label="Path"
          className={`${field} min-w-0 flex-1 font-mono`}
        />
        <select
          value={d.draft.format}
          onChange={(e) => {
            d.edit({ format: e.target.value as Page['format'] });
            void d.save('format');
          }}
          aria-label="Format"
          className="rounded-lg border border-line bg-sand px-2 text-sm text-charcoal"
        >
          <option value="markdown">Markdown</option>
          <option value="html">HTML</option>
        </select>
      </div>
      {d.conflict && (
        <ConflictNote
          editedBy={d.conflict.updated_by === 'you' ? null : d.conflict.updated_by}
          onUseTheirs={d.useTheirs}
          onKeepMine={d.keepMine}
        />
      )}
      <textarea
        value={d.draft.body}
        onChange={(e) => d.edit({ body: e.target.value })}
        onBlur={(e) => d.leave(e, 'body')}
        aria-label="The page"
        rows={20}
        className={`${field} font-mono leading-relaxed`}
      />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => void close()} className="cb-btn px-5 py-2 text-sm">
          Close
        </button>
        {askedNow && (
          <button
            type="button"
            className="cb-btn-ghost text-sm"
            onClick={() => {
              if (ask) confirmed.set(page.id, ask);
              void d.save();
            }}
          >
            Save anyway
          </button>
        )}
        {/* While the conflict note asks, it is the one announcement: no second voice. */}
        {!d.conflict && (
          <SaveStatus
            status={d.status}
            errorMessage={d.error}
            onRetry={d.retry ? () => void d.save() : undefined}
            onDiscard={() => {
              d.discard();
              onClose();
            }}
          />
        )}
      </div>
    </div>
  );
}
