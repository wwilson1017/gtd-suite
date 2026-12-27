// Projects GTD — Trello's Timeline view: cards by start and due date, grouped
// by column, with zoom, an unscheduled list and dragging to shift their dates.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { apiErrorMessage } from '../../core/api/client';
import { savedRecord } from '../../shared/autosave/useDraft';
import { updateCard } from './api';
import type { Board, Card } from './types';
import { parseYmd, savedFirst, ymd } from './ui';

export function cardSpan(card: Pick<Card, 'starts_on' | 'due_date'>): [string, string] | null {
  const start = card.starts_on ?? card.due_date;
  const end = card.due_date ?? card.starts_on;
  return start && end ? [start, end] : null;
}

export function dayIndex(from: Date, to: Date): number {
  const utc = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return (utc(to) - utc(from)) / 86_400_000;
}

const addDays = (date: Date, days: number) => {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
};

export function shiftYmd(date: string, days: number): string {
  return ymd(addDays(parseYmd(date), days));
}

export const ZOOMS = {
  weeks: { label: 'Weeks', count: 14, days: 1 },
  months: { label: 'Months', count: 13, days: 7 },
  year: { label: 'Year', count: 12, days: null },
} as const;
type Zoom = keyof typeof ZOOMS;

export function windowFor(zoom: Zoom, center: Date): { start: Date; end: Date; ticks: Date[] } {
  const { count, days } = ZOOMS[zoom];
  if (days === null) {
    const start = new Date(center.getFullYear(), center.getMonth() - 6, 1);
    const month = (n: number) => new Date(start.getFullYear(), start.getMonth() + n, 1);
    return { start, end: month(count), ticks: Array.from({ length: count }, (_, i) => month(i)) };
  }
  const start = new Date(
    center.getFullYear(),
    center.getMonth(),
    center.getDate() - (zoom === 'weeks' ? 7 : 42 + center.getDay()),
  );
  return {
    start,
    end: addDays(start, count * days),
    ticks: Array.from({ length: count }, (_, i) => addDays(start, i * days)),
  };
}

type Drag = { card: Card; bar: HTMLElement; pointerId: number; x: number; width: number; days: number; moved: boolean };
const dateLabel = (date: Date) => date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

export function CardTimelineView({
  board,
  cards,
  today,
  onOpen,
  reload,
  setError,
}: {
  board: Board;
  cards: Card[];
  today: string;
  onOpen: (card: Card) => void;
  reload: () => Promise<unknown>;
  setError: (msg: string) => void;
}) {
  const [zoom, setZoom] = useState<Zoom>('months');
  const [center, setCenter] = useState(() => parseYmd(today));
  const [preview, setPreview] = useState<{ id: number; days: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const inner = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const suppressClick = useRef(false);
  const { start, end, ticks } = useMemo(() => windowFor(zoom, center), [zoom, center]);
  const span = dayIndex(start, end);
  const pct = (date: string) => Math.max(0, Math.min(100, (dayIndex(start, parseYmd(date)) / span) * 100));
  const dated = cards.filter((c) => cardSpan(c));
  const undated = cards.filter((c) => !cardSpan(c));
  const visible = dated.filter((c) => {
    const [a, b] = cardSpan(c)!;
    return a < ymd(end) && b >= ymd(start);
  });
  const cancel = () => {
    if (drag.current) suppressClick.current = true;
    drag.current = null;
    setPreview(null);
  };
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') cancel();
    };
    // On the document: a bar taken off the page loses its capture there, not on itself.
    // A bar replaced by a newer press reports its loss late; that must not end the new drag.
    const lost = (e: PointerEvent) => {
      const d = drag.current;
      if (d?.pointerId === e.pointerId && (e.target === document || e.target === d.bar)) cancel();
    };
    document.addEventListener('keydown', escape);
    document.addEventListener('lostpointercapture', lost);
    return () => {
      document.removeEventListener('keydown', escape);
      document.removeEventListener('lostpointercapture', lost);
    };
  }, []);
  // A filter, reload or window change can remove the bar mid-drag, and its release with it.
  useLayoutEffect(() => {
    if (drag.current && !drag.current.bar.isConnected) cancel();
  });

  // A phone shows part of the window: bring today into view when the window changes or Today is pressed again.
  useEffect(() => {
    const el = scroller.current;
    if (!el || el.scrollWidth <= el.clientWidth) return;
    const at = Math.max(0, Math.min(1, dayIndex(start, parseYmd(today)) / span));
    el.scrollLeft = at * el.scrollWidth - el.clientWidth / 2;
  }, [start, span, today]);

  const save = async (card: Card, days: number) => {
    savingRef.current = true;
    setSaving(true);
    setError('');
    try {
      const key = `card:${card.id}`;
      await savedFirst(key);
      const saved = savedRecord<Card>(key);
      const current = saved && saved.version > card.version ? saved : card;
      // The sheet can archive or move a card before the board reloads: its bar is stale then.
      if (current.status !== 'active' || current.board_id !== board.id || !cardSpan(current)) return;
      await updateCard(card.id, {
        ...(current.starts_on ? { starts_on: shiftYmd(current.starts_on, days) } : {}),
        ...(current.due_date ? { due_date: shiftYmd(current.due_date, days) } : {}),
        version: current.version,
      });
    } catch (e) {
      setError(apiErrorMessage(e, 'Could not save that.'));
    } finally {
      await reload();
      savingRef.current = false;
      setSaving(false);
      setPreview(null);
    }
  };
  const move = (direction: number) => setCenter(addDays(center, direction * Math.round(span / 2)));

  return (
    <section className="mt-4" aria-label="Card timeline" aria-busy={saving}>
      <div className="flex flex-wrap items-center gap-2">
        {(Object.keys(ZOOMS) as Zoom[]).map((key) => (
          <button
            key={key}
            type="button"
            className={`bc-btn bc-btn-sm ${zoom === key ? 'border-bc-blue bg-bc-highlight' : ''}`}
            aria-pressed={zoom === key}
            onClick={() => setZoom(key)}
          >
            {ZOOMS[key].label}
          </button>
        ))}
        <button type="button" className="bc-btn bc-btn-sm" onClick={() => move(-1)}>
          ← Prev
        </button>
        <button type="button" className="bc-btn bc-btn-sm" onClick={() => setCenter(parseYmd(today))}>
          Today
        </button>
        <button type="button" className="bc-btn bc-btn-sm" onClick={() => move(1)}>
          Next →
        </button>
        <span className="text-sm text-bc-subtle">
          {dateLabel(start)} – {dateLabel(addDays(end, -1))}
        </span>
      </div>
      <div ref={scroller} className="relative mt-4 overflow-x-auto">
        <div ref={inner} className="relative min-w-[760px]" aria-label="Timeline dates">
          <div className="relative h-8 border-b border-bc-line">
            {ticks.map((tick) => (
              <span
                key={ymd(tick)}
                className="absolute border-l border-bc-line px-1 py-1 text-[12px] text-bc-subtle"
                style={{ left: `${pct(ymd(tick))}%` }}
              >
                {tick.toLocaleDateString(
                  'en-US',
                  zoom === 'year' ? { month: 'short' } : { month: 'short', day: 'numeric' },
                )}
              </span>
            ))}
          </div>
          {today >= ymd(start) && today < ymd(end) && (
            <div
              className="pointer-events-none absolute bottom-0 top-0 w-0.5 bg-bc-blue"
              style={{ left: `${pct(today)}%` }}
              aria-label="Today"
            />
          )}
          {board.columns.map((column) => {
            const rows = visible.filter((c) => c.column_id === column.id);
            if (!rows.length) return null;
            return (
              <section key={column.id} aria-label={column.name} className="py-2">
                <h3 className="sticky left-0 mb-1 w-fit text-sm font-bold text-bc-subtle">{column.name}</h3>
                {rows.map((card) => {
                  const dates = cardSpan(card)!;
                  const days = preview?.id === card.id ? preview.days : 0;
                  const a = shiftYmd(dates[0], days),
                    b = shiftYmd(dates[1], days);
                  const left = pct(a),
                    right = pct(shiftYmd(b, 1));
                  const color = card.labels?.[0]?.color || column.color;
                  const late = !!card.due_date && b < today && !card.completed;
                  const narrow = right - left < 10; // too short for its title: the title sits beside it
                  return (
                    <div key={card.id} className="relative h-9">
                      <button
                        type="button"
                        title={`${card.title}: ${a} – ${b}${late ? ' (late)' : ''}`}
                        className={`absolute top-0 h-8 touch-pan-y select-none truncate rounded border ${narrow ? '' : 'px-2'} text-left text-sm font-semibold hover:border-bc-ink ${color ? `bc-c-${color} text-black` : 'bg-bc-canvas shadow-sm'} ${card.completed ? 'line-through' : ''} ${late ? 'border-2 border-bc-unread' : 'border-bc-line'}`}
                        style={{
                          left: `${left}%`,
                          width: `${right - left}%`,
                          minWidth: `min(24px, ${100 - left}%)`,
                          background: color ? 'var(--c)' : undefined,
                        }}
                        onClick={(e) => {
                          if (!suppressClick.current || e.detail === 0) onOpen(card);
                          suppressClick.current = false;
                        }}
                        onPointerDown={(e) => {
                          if (e.button !== 0 || savingRef.current || board.status !== 'active') return;
                          // The same pointer pressing again means its last release never arrived.
                          if (drag.current && drag.current.pointerId !== e.pointerId) return;
                          const width = inner.current?.getBoundingClientRect().width ?? 0;
                          if (!width) return;
                          suppressClick.current = false;
                          const bar = e.currentTarget;
                          bar.setPointerCapture(e.pointerId);
                          drag.current = {
                            card,
                            bar,
                            pointerId: e.pointerId,
                            x: e.clientX,
                            width,
                            days: 0,
                            moved: false,
                          };
                        }}
                        onPointerMove={(e) => {
                          const d = drag.current;
                          if (!d || d.pointerId !== e.pointerId) return;
                          const dx = e.clientX - d.x;
                          if (Math.abs(dx) > 4) d.moved = true;
                          if (!d.moved) return;
                          d.days = Math.round(dx / (d.width / span));
                          setPreview({ id: d.card.id, days: d.days });
                        }}
                        onPointerUp={(e) => {
                          const d = drag.current;
                          if (!d || d.pointerId !== e.pointerId) return;
                          drag.current = null;
                          suppressClick.current = d.moved;
                          e.currentTarget.releasePointerCapture(e.pointerId);
                          if (d.moved && d.days !== 0 && board.status === 'active') void save(d.card, d.days);
                          else setPreview(null);
                        }}
                        onPointerCancel={(e) => {
                          if (drag.current?.pointerId === e.pointerId) cancel();
                        }}
                      >
                        <span className={narrow ? 'sr-only' : ''}>{card.title}</span>
                      </button>
                      {narrow && (
                        <span
                          aria-hidden
                          className={`pointer-events-none absolute top-0 h-8 truncate text-sm leading-8 font-semibold ${left > 75 ? 'left-0 pr-1.5 text-right' : 'right-0 pl-1.5'} ${card.completed ? 'line-through' : ''}`}
                          // Beside the bar, or before it near the right edge so it never runs off the end.
                          style={
                            left > 75 ? { right: `${100 - left}%` } : { left: `max(${right}%, calc(${left}% + 24px))` }
                          }
                        >
                          {card.title}
                        </span>
                      )}
                    </div>
                  );
                })}
              </section>
            );
          })}
        </div>
      </div>
      {!cards.length ? (
        <p className="py-6 text-center text-bc-subtle">No cards match.</p>
      ) : !dated.length ? (
        <p className="py-6 text-center text-bc-subtle">Give cards a start or due date to see them on the timeline.</p>
      ) : !visible.length ? (
        <p className="py-6 text-center text-bc-subtle">No dated cards in this range.</p>
      ) : null}
      {undated.length > 0 && (
        <>
          <h3 className="mt-4 text-sm font-bold text-bc-subtle">No dates ({undated.length})</h3>
          <ul className="mt-1 space-y-1">
            {undated.map((card) => (
              <li key={card.id}>
                <button type="button" className="text-sm font-semibold hover:underline" onClick={() => onOpen(card)}>
                  {card.title}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
