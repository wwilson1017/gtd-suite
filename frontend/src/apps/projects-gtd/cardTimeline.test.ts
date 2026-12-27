import { describe, expect, it } from 'vitest';
import { cardSpan, dayIndex, shiftYmd, windowFor, ZOOMS } from './CardTimelineView';
import { parseYmd, ymd } from './ui';

it.each([
  ['2026-11-01', '2026-11-04', ['2026-11-01', '2026-11-04']],
  [null, '2026-11-04', ['2026-11-04', '2026-11-04']],
  ['2026-11-01', null, ['2026-11-01', '2026-11-01']],
  [null, null, null],
  ['2026-11-04', '2026-11-01', ['2026-11-04', '2026-11-01']],
] as const)('keeps the supplied span (%s, %s)', (starts_on, due_date, expected) => {
  expect(cardSpan({ starts_on, due_date })).toEqual(expected);
});
it.each([
  ['2026-04-30', 1, '2026-05-01'],
  ['2026-12-31', 1, '2027-01-01'],
  ['2024-02-28', 1, '2024-02-29'],
  ['2024-02-29', 1, '2024-03-01'],
  ['2027-01-01', -1, '2026-12-31'],
] as const)('shifts %s by %s calendar days', (date, days, expected) => {
  expect(shiftYmd(date, days)).toBe(expected);
});
describe('local calendar days across DST', () => {
  // vitest.config.ts pins the runner to America/Chicago.
  it.each([
    ['2026-03-08', '2026-03-09', 23],
    ['2026-11-01', '2026-11-02', 25],
  ] as const)('counts %s to %s as one day', (a, b, hours) => {
    const from = parseYmd(a),
      to = parseYmd(b);
    expect((to.getTime() - from.getTime()) / 3_600_000).toBe(hours);
    expect(dayIndex(from, to)).toBe(1);
    expect(dayIndex(to, from)).toBe(-1);
    expect(shiftYmd(a, 1)).toBe(b);
  });
});
it.each(Object.keys(ZOOMS) as (keyof typeof ZOOMS)[])('%s contains the centre and excludes its end', (zoom) => {
  const center = parseYmd('2026-11-11');
  const { start, end, ticks } = windowFor(zoom, center);
  expect(start <= center && center < end).toBe(true);
  expect(ticks).toHaveLength(ZOOMS[zoom].count);
  expect(ticks[0]).toEqual(start);
  expect(ticks.every((tick) => tick >= start && tick < end)).toBe(true);
  if (zoom === 'year') {
    expect(ticks.every((tick) => tick.getDate() === 1)).toBe(true);
    expect(ymd(start)).toBe('2026-05-01');
    expect(ymd(end)).toBe('2027-05-01');
    expect(dayIndex(ticks[1], ticks[2])).toBe(30);
    expect(dayIndex(ticks[0], ticks[1])).toBe(31);
  } else {
    expect(dayIndex(start, end)).toBe(zoom === 'weeks' ? 14 : 91);
    expect(dayIndex(ticks.at(-1)!, end)).toBe(ZOOMS[zoom].days);
  }
  expect(ymd(center)).toBe('2026-11-11');
});
