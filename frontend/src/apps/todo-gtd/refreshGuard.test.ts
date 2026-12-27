// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { todoFetch } from './api';
import { editing } from './refreshGuard';

let answer!: (res: Response) => void;
let fail!: (e: Error) => void;

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      () =>
        new Promise<Response>((resolve, reject) => {
          answer = resolve;
          fail = reject;
        }),
    ),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('holds a refresh back while a write is out, whether it works or fails, and never for a read', async () => {
  const saved = todoFetch('/todos/1', { method: 'PUT' });
  expect(editing()).toBe(true);
  answer(Response.json({}));
  await saved;
  expect(editing()).toBe(false);

  const failed = todoFetch('/todos/1', { method: 'PUT' });
  expect(editing()).toBe(true);
  fail(new Error('offline'));
  await expect(failed).rejects.toThrow('offline');
  expect(editing()).toBe(false);

  void todoFetch('/todos');
  expect(editing()).toBe(false);
});

it('stops waiting for a write that never answers, and counts a late answer once', async () => {
  vi.useFakeTimers();
  const stuck = todoFetch('/todos/1', { method: 'PUT' });
  const late = answer;
  vi.advanceTimersByTime(10_000);
  expect(editing()).toBe(false);
  late(Response.json({}));
  await stuck;
  const next = todoFetch('/todos/2', { method: 'PUT' });
  expect(editing()).toBe(true);
  answer(Response.json({}));
  await next;
  expect(editing()).toBe(false);
});
