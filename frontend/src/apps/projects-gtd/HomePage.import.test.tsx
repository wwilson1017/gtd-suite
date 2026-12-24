// @vitest-environment jsdom
//
// A Trello import adds people, so its success reloads the shared people list as well as
// Home: the board it opens can then filter by and assign those people.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

const reloadPeople = vi.hoisted(() => vi.fn());
const importTrello = vi.hoisted(() =>
  vi.fn(() =>
    Promise.resolve({
      project: { id: 7, name: 'Kitchen' },
      imported: { columns: 4, cards: 1, labels: 0, subtasks: 0, comments: 0, people: 1 },
      skipped: { archived_lists: 0, archived_cards: 0, labels: 0, assignments: 0, authors: 0 },
    }),
  ),
);
vi.mock('./api', () => ({
  importTrello,
  count: (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`,
  leftOut: () => '',
  createBoard: vi.fn(),
  getHome: vi.fn(() => Promise.resolve({ projects: [], activity: [], assignments: [] })),
  getTemplates: vi.fn(() => Promise.resolve([])),
  listBoards: vi.fn(() => Promise.resolve([])),
  startFromTemplate: vi.fn(),
  updateBoard: vi.fn(),
}));
vi.mock('./ProjectsShell', () => ({
  ProjectsShell: ({ children }: { children: ReactNode }) => children,
  usePeople: () => ({ people: [], me: null, reload: reloadPeople }),
}));
vi.mock('./SampleData', () => ({ ownProjectMade: vi.fn(), useSamplesOnHome: vi.fn() }));

import { HomePage } from './HomePage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('reloads people after a successful import', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <MemoryRouter>
        <HomePage />
      </MemoryRouter>,
    );
  });
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, 'files', { value: [new File(['{}'], 'board.json')] });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(importTrello).toHaveBeenCalledOnce();
  expect(reloadPeople).toHaveBeenCalledOnce();
  expect(host.textContent).toContain('Open Kitchen');
  act(() => root.unmount());
  host.remove();
});
