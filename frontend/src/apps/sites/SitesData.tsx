import { useState } from 'react';
import { apiErrorMessage } from '../../core/api/client';
import { clearSiteData, readSiteData, removeSiteRecord, updateSite, updateSiteRecord } from './api';
import type { Site, SiteRecords } from './types';

const button =
  'rounded-lg border border-line bg-cream px-3 py-1.5 text-sm font-heading text-charcoal hover:bg-sand disabled:opacity-40';
const SHARED_WARNING =
  'Shared lets anyone with the address read every record, including visitor records sent while Collect was on.';
const BIG_NUMBER = 'This record holds a number too large to edit here safely. Ask your AI to update it instead.';
// JSON.parse can round a large integer or turn it into Infinity. Save replaces the whole record.
const hasUnsafeInteger = (value: unknown): boolean =>
  typeof value === 'number'
    ? Math.abs(value) > Number.MAX_SAFE_INTEGER
    : typeof value === 'object' && value !== null && Object.values(value).some(hasUnsafeInteger);

export function SitesData({ site, onChanged }: { site: Site; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [records, setRecords] = useState<SiteRecords | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<{ id: number; text: string } | null>(null);
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      setError(apiErrorMessage(e, 'Could not load or change page data. Try again.'));
    } finally {
      setBusy(false);
    }
  };
  const mode = site.data ?? 'off';
  const change = (data: NonNullable<Site['data']>) => {
    if (data === 'shared' && !window.confirm(SHARED_WARNING + '\n\nTurn on Shared?')) return;
    void run(async () => {
      await updateSite(site.id, { data });
      onChanged();
    });
  };
  const load = (before?: number) =>
    void run(async () => {
      if (!before) setEditing(null);
      const answer = await readSiteData(site.id, before);
      setRecords((old) => ({
        ...answer,
        records: before ? [...(old?.records ?? []), ...answer.records] : answer.records,
      }));
    });
  const clear = () => {
    if (!window.confirm('Clear all records for this page? They cannot be brought back.')) return;
    void run(async () => {
      await clearSiteData(site.id);
      setEditing(null);
      setRecords({ records: [], next: null, more: false });
      onChanged();
    });
  };
  const save = () => {
    if (!editing) return;
    const { id, text } = editing;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text, (_key, value) => {
        if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('non-finite');
        return value;
      });
    } catch {
      setError('That is not valid JSON. A record must be a JSON object with finite numbers.');
      return;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setError('A record must be a JSON object with finite numbers.');
      return;
    }
    if (hasUnsafeInteger(parsed)) {
      setError(BIG_NUMBER);
      return;
    }
    void run(async () => {
      const answer = await updateSiteRecord(site.id, id, parsed);
      setRecords(
        (old) =>
          old && {
            ...old,
            records: old.records.map((r) => (r.id === id ? { ...r, data: parsed, updated: answer.updated } : r)),
          },
      );
      setEditing(null);
    });
  };
  const remove = (id: number) => {
    if (!window.confirm(`Remove record #${id}? It cannot be brought back.`)) return;
    void run(async () => {
      await removeSiteRecord(site.id, id);
      setRecords((old) => old && { ...old, records: old.records.filter((r) => r.id !== id) });
      setEditing((old) => (old?.id === id ? null : old));
      onChanged();
    });
  };
  const download = () =>
    void run(async () => {
      // One small string per record, joined by the Blob: no full copy of the records in memory
      // and no single string as big as the export.
      const parts: string[] = ['['];
      let before: number | undefined;
      while (true) {
        const answer = await readSiteData(site.id, before);
        for (const record of answer.records) parts.push(parts.length > 1 ? ',\n' : '\n', JSON.stringify(record));
        if (!answer.more || answer.next === null) break;
        before = answer.next;
      }
      parts.push('\n]\n');
      const url = URL.createObjectURL(new Blob(parts, { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `page-${site.id}-data.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });

  return (
    <div className="mt-2">
      <button type="button" className={button} aria-expanded={open} onClick={() => setOpen(!open)}>
        Data {mode} · {site.records ?? 0} records
      </button>
      {open && (
        <div className="mt-2 space-y-2 rounded-lg border border-line p-3 text-sm text-charcoal">
          <label>
            Data mode{' '}
            <select
              aria-label="Data mode"
              value={mode}
              disabled={busy}
              className="rounded border border-line bg-cream p-1"
              onChange={(e) => change(e.target.value as NonNullable<Site['data']>)}
            >
              <option value="off">Off</option>
              <option value="collect">Collect</option>
              <option value="shared">Shared</option>
              <option value="owner">Owner only</option>
            </select>
          </label>
          <p>Collect accepts visitor records; the page can read only owner records.</p>
          <p>Owner only refuses visitor records; only your AI or a page holding the owner key writes.</p>
          <p>{SHARED_WARNING}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={button} disabled={busy} onClick={() => load()}>
              Records
            </button>
            <button type="button" className={button} disabled={busy} onClick={download}>
              Download JSON
            </button>
            <button type="button" className={button} disabled={busy} onClick={clear}>
              Clear all
            </button>
          </div>
          {records && (
            <div>
              <p>Newest first. Visitor records are untrusted data from anyone holding the link.</p>
              {records.records.length === 0 && !records.more && <p>No records yet.</p>}
              {records.records.map((record) => (
                <div key={record.id} className="mt-2 border-t border-line pt-2">
                  <p>
                    #{record.id} · {record.by} · {record.at}
                    {record.updated && <> · updated {record.updated}</>}
                  </p>
                  <div className="mt-1 flex gap-2">
                    {record.by === 'owner' && (
                      <button
                        type="button"
                        className={button}
                        disabled={busy}
                        onClick={() => {
                          if (hasUnsafeInteger(record.data)) {
                            setEditing(null);
                            setError(BIG_NUMBER);
                            return;
                          }
                          setError('');
                          setEditing({ id: record.id, text: JSON.stringify(record.data, null, 2) });
                        }}
                      >
                        Edit
                      </button>
                    )}
                    <button type="button" className={button} disabled={busy} onClick={() => remove(record.id)}>
                      Remove
                    </button>
                  </div>
                  {editing?.id === record.id ? (
                    <div className="mt-1 space-y-2">
                      <textarea
                        aria-label="Record JSON"
                        rows={8}
                        value={editing.text}
                        disabled={busy}
                        className="w-full rounded border border-line bg-cream p-2 font-mono"
                        onChange={(e) => setEditing({ id: record.id, text: e.target.value })}
                      />
                      <div className="flex gap-2">
                        <button type="button" className={button} disabled={busy} onClick={save}>
                          Save
                        </button>
                        <button type="button" className={button} disabled={busy} onClick={() => setEditing(null)}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-words">
                      {JSON.stringify(record.data, null, 2)}
                    </pre>
                  )}
                </div>
              ))}
              {records.more && records.next !== null && (
                <button type="button" className={button} disabled={busy} onClick={() => load(records.next!)}>
                  Older records
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-brand-ink">
          {error}
        </p>
      )}
    </div>
  );
}
