import { describe, expect, it } from 'vitest';
import { leftOut } from './api';
import { byFolder } from './HomePage';
import type { TrelloImport } from './types';

describe('byFolder', () => {
  it('puts projects in no folder first, then each folder by name, keeping their order', () => {
    const groups = byFolder([
      { id: 1, folder: 'Clients' },
      { id: 2 },
      { id: 3, folder: 'Admin' },
      { id: 4, folder: 'Clients' },
    ]);
    expect([...groups.keys()]).toEqual(['', 'Admin', 'Clients']);
    expect(groups.get('Clients')!.map((p) => p.id)).toEqual([1, 4]);
    expect(groups.get('')!.map((p) => p.id)).toEqual([2]);
  });

  it('keeps a starred project at the top, whatever folder it is in', () => {
    const groups = byFolder([{ id: 1, folder: 'Clients', pinned: 1 }, { id: 2 }, { id: 3, folder: 'Clients' }]);
    expect(groups.get('')!.map((p) => p.id)).toEqual([1, 2]);
    expect(groups.get('Clients')!.map((p) => p.id)).toEqual([3]);
  });
});

describe('leftOut', () => {
  const report = (skipped: Partial<TrelloImport['skipped']>): TrelloImport => ({
    project: { id: 1, name: 'Kitchen' },
    imported: { columns: 4, cards: 2, labels: 1, subtasks: 0, comments: 0, people: 0 },
    skipped: { archived_lists: 0, archived_cards: 0, labels: 0, assignments: 0, authors: 0, ...skipped },
  });
  it('names only what was left out', () => {
    expect(leftOut(report({}))).toBe('');
    expect(leftOut(report({ archived_cards: 3, labels: 2 }))).toBe('3 archived cards, 2 labels past 30');
    expect(leftOut(report({ archived_lists: 1 }))).toBe('1 archived list');
  });
});
