// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Filter, SavedFilter } from './types';

const api = vi.hoisted(() => ({
  saveFilter: vi.fn(),
  removeFilter: vi.fn(),
  getBoard: vi.fn(),
  updateItem: vi.fn(),
  getProject: async () => null,
  getRules: async () => [],
}));
vi.mock('./api', () => api);
vi.mock('./ProjectsShell', () => ({
  ProjectsShell: ({ children }: { children: ReactNode }) => children,
  usePeople: () => ({ people: [] }),
}));
import { BoardPage } from './BoardPage';
import { SavedFilters } from './SavedFilters';

const filter: Filter = { text: 'quotes', person: '', label: '', due: '' };
const saved = [
  { name: 'Quotes', filter },
  { name: 'Same', filter: { ...filter, done: '' as const } },
];
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const onApply = vi.fn();
const onSaved = vi.fn();
const onError = vi.fn();

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.resetAllMocks();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});
async function render(entries: SavedFilter[] = saved, current = filter, canEdit = true) {
  await act(async () =>
    root.render(
      <SavedFilters
        boardId={7}
        saved={entries}
        filter={current}
        canEdit={canEdit}
        onApply={onApply}
        onSaved={onSaved}
        onError={onError}
      />,
    ),
  );
}
const button = () => host.querySelector('button')!;
const remove = () => host.querySelector<HTMLButtonElement>('button[aria-label^="Remove saved filter"]');

it('applies a saved filter and keeps the chosen name when two filters are equal', async () => {
  await render();
  const select = host.querySelector('select')!;
  await act(async () => {
    select.value = 'Same';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(onApply).toHaveBeenCalledWith(saved[1].filter);
  expect(select.value).toBe('Same');
  expect(remove()?.getAttribute('aria-label')).toBe('Remove saved filter Same');
  api.removeFilter.mockResolvedValue([saved[0]]);
  await act(async () => remove()!.click());
  expect(api.removeFilter).toHaveBeenCalledWith(7, 'Same');
  expect(onSaved).toHaveBeenCalledWith([saved[0]]);
});

it('falls back to matching values and clears selection when the filter changes', async () => {
  await render();
  expect(host.querySelector('select')!.value).toBe('Quotes');
  await render(saved, { ...filter, text: 'new' });
  expect(host.querySelector('select')!.value).toBe('');
  expect(remove()).toBeNull();
  expect(button().textContent).toBe('Save filter');
  await render([], { text: '', person: '', label: '', due: '' });
  expect(host.querySelector('button')).toBeNull();
  expect(host.querySelector('select')).toBeNull();
});

it.each(['Another', 'SAME'])('can save a matching filter under %s', async (name) => {
  await render();
  expect(button().textContent).toBe('Save filter');
  expect(remove()).not.toBeNull();
  vi.spyOn(window, 'prompt').mockReturnValue(name);
  const next = [saved[0], { name, filter }];
  api.saveFilter.mockResolvedValue(next);
  await act(async () => button().click());
  expect(api.saveFilter).toHaveBeenCalledWith(7, name, filter);
  expect(onSaved).toHaveBeenCalledWith(next);
  await render(next);
  expect(host.querySelector('select')!.value).toBe(name);
});

it('keeps missing options visible when applying a saved filter on a board with no labels', async () => {
  const router = createMemoryRouter([{ path: '/p/:id', Component: BoardPage }], { initialEntries: ['/p/7'] });
  const entry = { name: 'Old', filter: { ...filter, person: '12', label: '34' } };
  api.getBoard.mockResolvedValue({ id: 7, status: 'active', columns: [], labels: [], filters: [entry] });
  const select = (label: string) => host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    expect(select('Label')).toBeNull();
    await act(async () => {
      select('Saved filters').value = 'Old';
      select('Saved filters').dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(select('Assigned to').selectedOptions[0].textContent).toBe('Unavailable person');
    expect(select('Label').selectedOptions[0].textContent).toBe('Archived label');
    expect(JSON.parse(localStorage.getItem('bc-filter-7')!)).toEqual(entry.filter);
  } finally {
    router.dispose();
    localStorage.removeItem('bc-filter-7');
  }
});

it('saves the named current filter and disables writes until the answer arrives', async () => {
  vi.spyOn(window, 'prompt').mockReturnValue('Quotes');
  let finish!: (entries: SavedFilter[]) => void;
  api.saveFilter.mockReturnValue(
    new Promise<SavedFilter[]>((resolve) => {
      finish = resolve;
    }),
  );
  await render([]);
  await act(async () => button().click());
  expect(api.saveFilter).toHaveBeenCalledWith(7, 'Quotes', filter);
  expect(button().disabled).toBe(true);
  await act(async () => button().click());
  expect(api.saveFilter).toHaveBeenCalledTimes(1);
  await act(async () => finish(saved));
  expect(onSaved).toHaveBeenCalledWith(saved);
  expect(button().disabled).toBe(false);
});

it('disables Remove while pending and reports the server error', async () => {
  let fail!: (reason: Error) => void;
  api.removeFilter.mockReturnValue(
    new Promise((_, reject) => {
      fail = reject;
    }),
  );
  await render();
  await act(async () => remove()!.click());
  expect(remove()!.disabled).toBe(true);
  expect(host.querySelector('select')!.disabled).toBe(true);
  await act(async () => fail(new Error('Remove failed')));
  expect(onError).toHaveBeenCalledWith('Remove failed');
  expect(onSaved).not.toHaveBeenCalled();
  expect(remove()!.disabled).toBe(false);
});

it('reports a failed save and lets the person cancel naming', async () => {
  const prompt = vi.spyOn(window, 'prompt').mockReturnValue(null);
  await render([]);
  await act(async () => button().click());
  expect(api.saveFilter).not.toHaveBeenCalled();
  prompt.mockReturnValue('Quotes');
  api.saveFilter.mockRejectedValue(new Error('Save failed'));
  await act(async () => button().click());
  expect(onError).toHaveBeenCalledWith('Save failed');
  expect(button().disabled).toBe(false);
  api.saveFilter.mockResolvedValue(saved);
  await act(async () => button().click());
  expect(onError).toHaveBeenLastCalledWith('');
});

it('applies saved filters on an archived project without offering to change them', async () => {
  await render(saved, filter, false);
  expect(host.querySelector('select')!.value).toBe('Quotes');
  expect(host.querySelector('button')).toBeNull();
});

it('keeps a filter saved while an older board load was still on its way', async () => {
  const router = createMemoryRouter([{ path: '/p/:id', Component: BoardPage }], { initialEntries: ['/p/7'] });
  const board = {
    id: 7,
    status: 'active',
    columns: [],
    labels: [],
    wormholes: [{ id: 5, title: 'Elsewhere', column_id: 1 }],
    filters: [],
  };
  localStorage.setItem('bc-filter-7', JSON.stringify(filter));
  vi.spyOn(window, 'prompt').mockReturnValue('Quotes');
  api.saveFilter.mockResolvedValue([saved[0]]);
  let answer!: (value: unknown) => void;
  api.getBoard.mockResolvedValueOnce(board).mockReturnValueOnce(
    new Promise((resolve) => {
      answer = resolve;
    }),
  );
  const named = (text: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === text)!;
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label^="Close"]')!.click());
    expect(api.getBoard).toHaveBeenCalledTimes(2);
    await act(async () => named('Save filter').click());
    await act(async () => answer(board));
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="Saved filters"]')?.value).toBe('Quotes');
  } finally {
    router.dispose();
    localStorage.removeItem('bc-filter-7');
  }
});

it('loads the board after a pending filter save when the person leaves and comes back', async () => {
  const router = createMemoryRouter(
    [
      { path: '/p/:id', Component: BoardPage },
      { path: '/', element: null },
    ],
    { initialEntries: ['/p/7'] },
  );
  localStorage.setItem('bc-filter-7', JSON.stringify(filter));
  vi.spyOn(window, 'prompt').mockReturnValue('Quotes');
  const board = { id: 7, status: 'active', columns: [], labels: [], filters: [] as SavedFilter[] };
  api.getBoard.mockImplementation(async () => ({ ...board }));
  let finish!: () => void;
  api.saveFilter.mockReturnValue(
    new Promise<SavedFilter[]>((resolve) => {
      finish = () => {
        board.filters = [saved[0]];
        resolve(board.filters);
      };
    }),
  );
  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    const save = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Save filter')!;
    await act(async () => save.click());
    await act(async () => router.navigate('/'));
    await act(async () => router.navigate('/p/7'));
    expect(api.getBoard).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    expect(api.getBoard).toHaveBeenCalledTimes(2);
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="Saved filters"]')?.value).toBe('Quotes');
  } finally {
    router.dispose();
    localStorage.removeItem('bc-filter-7');
  }
});
