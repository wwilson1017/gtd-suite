import { useState } from 'react';
import { apiErrorMessage } from '../../core/api/client';
import { readSiteViews } from './api';
import type { Site, SiteViews } from './types';

const button =
  'rounded-lg border border-line bg-cream px-3 py-1.5 text-sm font-heading text-charcoal hover:bg-sand disabled:opacity-40';
const plural = (n: number) => `${n} ${n === 1 ? 'view' : 'views'}`;

export function SitesViews({ site }: { site: Site }) {
  const [views, setViews] = useState<SiteViews | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = async (days: number) => {
    setBusy(true);
    setError('');
    try {
      setViews(await readSiteViews(site.id, days));
    } catch (e) {
      setError(apiErrorMessage(e, 'Could not load the views. Try again.'));
    } finally {
      setBusy(false);
    }
  };
  const peak = Math.max(1, ...(views?.by_day.map((d) => d.views) ?? []));

  return (
    <div className="mt-2">
      <button
        type="button"
        className={button}
        aria-expanded={views !== null}
        disabled={busy}
        onClick={() => {
          if (views) {
            setViews(null);
            setError('');
          } else {
            void load(30);
          }
        }}
      >
        Views by day
      </button>
      {views && (
        <div className="mt-2 space-y-2 rounded-lg border border-line p-3 text-sm text-charcoal">
          <div className="flex flex-wrap items-center gap-2">
            {views.ranges.map((days) => (
              <button
                key={days}
                type="button"
                disabled={busy}
                aria-pressed={days === views.days}
                className={`${button} aria-pressed:bg-sand`}
                onClick={() => void load(days)}
              >
                {days === 365 ? 'A year' : `${days} days`}
              </button>
            ))}
          </div>
          <p>
            {plural(views.in_range)} in the last {views.days === 365 ? 'year' : `${views.days} days`}
            {typeof views.total === 'number' && ` · ${plural(views.total)} all time`}
          </p>
          {/* Omit gaps for a year so the bars fit on a phone. */}
          <div
            aria-hidden="true"
            className={`flex h-24 items-end border-b border-line ${views.by_day.length > 90 ? '' : 'gap-px'}`}
          >
            {views.by_day.map((d) => (
              <div
                key={d.day}
                title={`${d.day}: ${plural(d.views)}`}
                className="flex h-full min-w-0 flex-1 items-end hover:bg-sand/60"
              >
                <div
                  className="w-full rounded-t-sm bg-brand"
                  style={{ height: d.views ? `${Math.max(4, (d.views / peak) * 100)}%` : 0 }}
                />
              </div>
            ))}
          </div>
          <div className="flex justify-between text-xs text-muted">
            <span>{views.by_day[0]?.day}</span>
            <span>{views.by_day.at(-1)?.day}</span>
          </div>
          <table className="sr-only">
            <caption>Views by day</caption>
            <thead>
              <tr>
                <th>Day</th>
                <th>Views</th>
              </tr>
            </thead>
            <tbody>
              {views.by_day.map((d) => (
                <tr key={d.day}>
                  <td>{d.day}</td>
                  <td>{d.views}</td>
                </tr>
              ))}
            </tbody>
          </table>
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
