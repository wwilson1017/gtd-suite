// @vitest-environment jsdom
// A write sent while the page is hidden or closing must outlive the page.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { todoFetch } from './api';

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, 'visibilityState');
  window.dispatchEvent(new Event('pageshow'));
});

async function keepaliveOf(options: RequestInit): Promise<boolean | undefined> {
  const fetch = vi.fn(async () => ({ ok: true, status: 204 }));
  vi.stubGlobal('fetch', fetch);
  await todoFetch('/notes/1', options);
  return (fetch.mock.calls[0] as unknown as [string, RequestInit])[1].keepalive;
}

describe('keepalive', () => {
  it('is set on a write while the page closes, until it is shown again', async () => {
    const put = { method: 'PUT', body: JSON.stringify({ body: 'Pack' }) };
    expect(await keepaliveOf(put)).toBeUndefined();
    window.dispatchEvent(new Event('pagehide'));
    expect(await keepaliveOf(put)).toBe(true);
    expect(await keepaliveOf({})).toBeUndefined();
    expect(await keepaliveOf({ method: 'PUT', body: JSON.stringify({ body: 'x'.repeat(60_000) }) })).toBeUndefined();
    window.dispatchEvent(new Event('pageshow'));
    expect(await keepaliveOf(put)).toBeUndefined();
  });

  it('is set on a write while the page is hidden', async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    expect(await keepaliveOf({ method: 'POST', body: '{}' })).toBe(true);
  });
});
