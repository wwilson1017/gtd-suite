import { useEffect, useState } from 'react';
import { apiErrorMessage } from '../../core/api/client';
import { getSiteVersion, listSiteVersions, restoreSiteVersion } from './api';
import type { Site, SiteVersion } from './types';

const button =
  'rounded-lg border border-line bg-cream px-3 py-1.5 text-sm font-heading text-charcoal hover:bg-sand disabled:opacity-40';

export function SitesHistory({ site, onChanged }: { site: Site; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-2">
      <button type="button" className={button} aria-expanded={open} onClick={() => setOpen(!open)}>
        History · v{site.version ?? 1}
      </button>
      {/* A folder's first upload keeps version 1, so its file count counts too. */}
      {open && <Versions key={`${site.version}-${site.file_count}`} id={site.id} onChanged={onChanged} />}
    </div>
  );
}

function Versions({ id, onChanged }: { id: number; onChanged: () => void }) {
  const [versions, setVersions] = useState<SiteVersion[] | null>(null);
  const [source, setSource] = useState<SiteVersion | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      setError(apiErrorMessage(e, 'Could not load or restore page history. Try again.'));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    let active = true;
    void listSiteVersions(id).then(
      (answer) => {
        if (active) setVersions(answer.versions);
      },
      (e: unknown) => {
        if (active) setError(apiErrorMessage(e, 'Could not load page history. Try again.'));
      },
    );
    return () => {
      active = false;
    };
  }, [id]);
  const restore = (version: number) => {
    if (
      !window.confirm(
        `Bring version ${version} back? This replaces the page content and title now. The current version stays in history. A page that's down stays down.`,
      )
    )
      return;
    void run(async () => {
      await restoreSiteVersion(id, version);
      setSource(null);
      onChanged();
    });
  };

  return (
    <div className="mt-2 space-y-2 rounded-lg border border-line p-3 text-sm text-charcoal">
      {versions === null && !error && <p>Loading history…</p>}
      {versions?.length === 0 && <p>Nothing published yet.</p>}
      {versions?.map((version) => (
        <div key={version.version}>
          <p className="break-words">
            v{version.version} · {version.title || 'Untitled'} · {version.by} ·{' '}
            {version.at.slice(0, 16).replace('T', ' ')} UTC · {version.bytes} bytes
            {version.layout === 'files' && ` · ${version.file_count} ${version.file_count === 1 ? 'file' : 'files'}`}
            {!version.available && ' · files no longer kept'}
            {version.current && ' · current'}
          </p>
          {!version.current && version.available && (
            <div className="flex flex-wrap gap-2">
              {version.layout === 'body' && (
                <button
                  type="button"
                  className={button}
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      setSource(await getSiteVersion(id, version.version));
                    })
                  }
                >
                  View source
                </button>
              )}
              <button type="button" className={button} disabled={busy} onClick={() => restore(version.version)}>
                Restore
              </button>
            </div>
          )}
          {/* Source stays text so a page's script never runs with the session. */}
          {source?.version === version.version && (
            <pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-words">{source.content}</pre>
          )}
        </div>
      ))}
      <p>Keeps the newest 20 earlier versions, up to 6 MB a page.</p>
      {error && (
        <p role="alert" className="text-brand-ink">
          {error}
        </p>
      )}
    </div>
  );
}
