// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubNavigation } from '../todo-gtd/stubNavigation';
import { moveCard, exportBoard, importTrello, slimTrello } from './api';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('board export', () => {
  it.each(['json', 'csv'] as const)('downloads the %s response as a blob', async (format) => {
    vi.useFakeTimers();
    const blob = new Blob(['contents']);
    const fetch = vi.fn(async () => ({ ok: true, blob: async () => blob }));
    vi.stubGlobal('fetch', fetch);
    const createObjectURL = vi.fn(() => 'blob:download');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await exportBoard(7, format, 'My board');
    expect(fetch).toHaveBeenCalledWith(`/api/app/boards/7/export?format=${format}`, expect.anything());
    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(clicked.mock.contexts[0]).toHaveProperty('download', `my-board.${format}`);
    vi.runAllTimers();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:download');
  });

  it('handles a refusal the way every app call does: a list change reloads', async () => {
    const nav = stubNavigation();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ detail: { list_changed: true } }), { status: 409 })),
    );
    await expect(exportBoard(1, 'csv', 'Kitchen')).rejects.toThrow('409');
    expect(nav.reload).toHaveBeenCalledTimes(1);
  });
});

describe('Trello upload', () => {
  it('refuses more than 100 MB before reading the file', async () => {
    const file = new File([], 'large.json');
    const text = vi.fn();
    Object.defineProperties(file, { size: { value: 100 * 1024 * 1024 + 1 }, text: { value: text } });
    await expect(importTrello(file)).rejects.toThrow('100 MB');
    expect(text).not.toHaveBeenCalled();
  });

  it('projects only imported fields and comment history', () => {
    const result = slimTrello({
      name: 'Board',
      desc: 'Data',
      secret: 'discard',
      lists: [{ id: 'l', name: 'Work', unused: true }],
      cards: [
        { id: 'c', idList: 'l', attachments: ['large'], cover: { color: 'red', url: 'discard' }, idMembers: ['m', {}] },
      ],
      checklists: [{ idCard: 'c', checkItems: [{ name: 'Step', state: 'complete', unused: true }] }],
      actions: [
        { type: 'moveCard', data: 'large' },
        {
          type: 'commentCard',
          data: { text: 'Hello', card: { id: 'c', name: 'discard' } },
          memberCreator: { fullName: 'Alex', avatarUrl: 'discard' },
        },
      ],
    });
    expect(result).not.toHaveProperty('secret');
    expect(result.lists[0]).not.toHaveProperty('unused');
    expect(result.cards[0]).not.toHaveProperty('attachments');
    expect(result.cards[0].cover).toEqual({ color: 'red' });
    expect(result.cards[0].idMembers).toEqual(['m']);
    expect(result.checklists[0].checkItems[0]).not.toHaveProperty('unused');
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0].data).toEqual({ text: 'Hello', card: { id: 'c' } });
    expect(result.actions[0].memberCreator).toEqual({ fullName: 'Alex' });
  });

  it('guards every nested collection and object', () => {
    const result = slimTrello({
      lists: [],
      cards: [{ cover: null, idLabels: {} }],
      checklists: [{ checkItems: 'bad' }],
      members: 'bad',
      actions: [{ type: 'commentCard', data: null }],
    });
    expect(result.lists).toEqual([]);
    expect(result.cards[0].idLabels).toEqual([]);
    expect(result.checklists[0].checkItems).toEqual([]);
    expect(result.members).toEqual([]);
    expect(result.actions[0].data.card.id).toBeUndefined();
  });

  it('refuses files that are not board exports', () => {
    for (const value of [
      null,
      [],
      {},
      { lists: [], cards: 'bad' },
      { lists: [null, 7, []], cards: [] },
      { lists: [], cards: [null] },
    ]) {
      expect(() => slimTrello(value)).toThrow("That file isn't a Trello JSON export.");
    }
  });
});

describe('moveCard', () => {
  it('names the version only when given one: a plain move is sent as it always was', async () => {
    const sent: [string, unknown][] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        sent.push([url, JSON.parse(String(init.body))]);
        return { ok: true, status: 200, json: async () => ({}) };
      }),
    );

    await moveCard(7, 3);
    await moveCard(7, 3, 'top', true);
    await moveCard(7, 3, undefined, false, 12);

    expect(sent).toEqual([
      ['/api/app/cards/7/move', { column_id: 3 }],
      ['/api/app/cards/7/move', { column_id: 3, position: 'top', on_hold: true }],
      ['/api/app/cards/7/move', { column_id: 3, on_hold: false, version: 12 }],
    ]);
  });
});
