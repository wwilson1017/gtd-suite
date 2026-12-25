// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiError } from '../../core/api/client';
import { resetDrafts } from '../../shared/autosave/useDraft';
import { SearchPage } from './EverythingPage';
import { Keyed } from '../../shared/Keyed';
import { ItemPage } from './ItemPage';

const api = vi.hoisted(() => ({
  listBoards: vi.fn().mockResolvedValue([]),
  search: vi.fn(),
  getMuted: vi.fn().mockResolvedValue(false),
  getProject: vi.fn().mockResolvedValue({ dock: [] }),
  getItem: vi.fn(),
  updateItem: vi.fn().mockResolvedValue({}),
  setBookmark: vi.fn().mockResolvedValue({}),
  completeItem: vi.fn().mockResolvedValue({}),
}));
vi.mock('./api', () => api);
const people = vi.hoisted(() => ({ people: [], reload: () => {} }));
vi.mock('./ProjectsShell', () => ({
  ProjectsShell: ({ children }: { children: ReactNode }) => children,
  usePeople: () => people,
}));

afterEach(() => resetDrafts());

function CardLocation() {
  const location = useLocation();
  return location.pathname + location.search;
}

it('opens an archived checklist from its step, with read-only children and only Restore', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const list = { id: 20, type: 'checklist', board_id: 1, board_name: 'Kitchen', card_id: 2, title: 'Prep' };
  const step = { id: 21, type: 'step', parent_id: 20, card_id: 2, title: 'Sand', completed: true };
  api.getItem
    .mockResolvedValueOnce({ recording: step })
    .mockResolvedValueOnce({ recording: { ...list, status: 'archived' }, ancestors: [], children: [step] })
    .mockResolvedValueOnce({ recording: { ...list, status: 'active' } });
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/i/21']}>
          <Routes>
            <Route path="/i/:id" element={<ItemPage />} />
            <Route path="/p/:id/cards" element={<CardLocation />} />
          </Routes>
        </MemoryRouter>,
      );
    });
    expect(api.getItem).toHaveBeenLastCalledWith(20);
    expect(host.querySelector('li')?.textContent).toBe('Sand');
    expect(host.querySelector('input, textarea')).toBeNull();
    expect([...host.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Restore it']);
    await act(async () => host.querySelector('button')!.click());
    expect(api.updateItem).toHaveBeenCalledWith(20, { status: 'active' });
    expect(host.textContent).toBe('/p/1/cards?card=2');
  } finally {
    act(() => root.unmount());
  }
});

it('links search results to the checklist for grouped steps and the card for flat steps', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const step = { type: 'step', board_id: 1, card_id: 2, created_at: '2026-11-01T00:00:00Z' };
  api.search.mockResolvedValueOnce({
    count: 2,
    results: [
      { ...step, id: 21, parent_id: 20, title: 'Sand' },
      { ...step, id: 22, parent_id: null, title: 'Sand again' },
    ],
  });
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/search?q=Sand']}>
          <SearchPage />
        </MemoryRouter>,
      );
    });
    expect([...host.querySelectorAll('li a')].map((a) => a.getAttribute('href'))).toEqual([
      '/i/20',
      '/p/1/cards?card=2',
    ]);
  } finally {
    act(() => root.unmount());
  }
});

const step = { id: 21, type: 'step', title: 'Sand', version: 3, assignees: [], completed: false };
const todoThread = {
  recording: {
    id: 20,
    type: 'todo',
    board_id: 1,
    board_name: 'Kitchen',
    title: 'Paint',
    status: 'active',
    created_at: '2026-11-01T00:00:00Z',
    assignees: [],
    completed: false,
  },
  ancestors: [],
  children: [step],
  comments: [],
};

async function openTodo(status = 'active') {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  api.getItem.mockResolvedValueOnce({ ...todoThread, recording: { ...todoThread.recording, status } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={['/i/20']}>
        <Routes>
          <Route path="/i/:id" element={<ItemPage />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
  const click = async (name: string) => {
    const row = host.querySelector('[aria-label="Subtask title"]')?.closest('form') ?? host;
    await act(async () => {
      [...row.querySelectorAll('button')]
        .find((b) => b.getAttribute('aria-label') === name || b.textContent === name)!
        .click();
      await new Promise((r) => setTimeout(r)); // a save, then the action after it, then the reload
    });
  };
  return {
    host,
    click,
    close: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

it('renames and assigns a to-do subtask to Me, then archives its refreshed version', async () => {
  const { host, click, close } = await openTodo();
  try {
    await click('Edit "Sand"');
    const title = host.querySelector<HTMLInputElement>('[aria-label="Subtask title"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(title, 'Sand door');
      title.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const me = title.closest('form')!.querySelector<HTMLInputElement>('input[type=checkbox]')!;
    expect(me.closest('label')?.textContent).toBe('Me');
    const will = [{ kind: 'me', id: 1, name: 'Will' }];
    // People save at once, on their own; the typed title waits for its pause or Close.
    api.updateItem.mockResolvedValueOnce({ ...step, version: 4, assignees: will });
    await act(async () => me.click());
    expect(api.updateItem).toHaveBeenLastCalledWith(21, { assignee_ids: ['me'], version: 3 });
    api.updateItem.mockResolvedValueOnce({ ...step, title: 'Sand door', version: 5, assignees: will });
    api.getItem.mockResolvedValueOnce({
      ...todoThread,
      children: [{ ...step, title: 'Sand door', version: 5, assignees: will }],
    });
    await click('Close');
    expect(api.updateItem).toHaveBeenLastCalledWith(21, { title: 'Sand door', version: 4 });
    expect(host.querySelector('[aria-label="Subtask title"]')).toBeNull();
    expect(host.textContent).toContain('Will');
    await click('Edit "Sand door"');
    api.updateItem.mockResolvedValueOnce({ ...step, status: 'archived', version: 6 });
    api.getItem.mockResolvedValueOnce({ ...todoThread, children: [] });
    await click('Archive');
    expect(api.updateItem).toHaveBeenLastCalledWith(21, { status: 'archived', version: 5 });
    expect(host.querySelector('[aria-label="Subtask title"]')).toBeNull();
    expect(host.textContent).not.toContain('Sand door');
  } finally {
    close();
  }
});

it('keeps a to-do subtask open on a clash, with both versions to pick from', async () => {
  const { host, click, close } = await openTodo();
  try {
    await click('Edit "Sand"');
    const title = host.querySelector<HTMLInputElement>('[aria-label="Subtask title"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(title, 'Sand edges');
      title.dispatchEvent(new Event('input', { bubbles: true }));
    });
    api.updateItem.mockRejectedValueOnce(new ApiError(409, null, 'Conflict'));
    api.getItem.mockResolvedValueOnce({ recording: { ...step, title: 'New wording', version: 4 } });
    await click('Close');
    expect(api.getItem).toHaveBeenLastCalledWith(21);
    expect(host.querySelector<HTMLInputElement>('[aria-label="Subtask title"]')?.value).toBe('Sand edges');
    expect(host.querySelector('[role=alert]')?.textContent).toContain('Your text is still here');
    await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Keep mine')!.click());
    expect(api.updateItem).toHaveBeenLastCalledWith(21, { title: 'Sand edges', version: 4 });
  } finally {
    close();
  }
});

it("completing a to-do saves its subtask's open edit first, since a repeat copies what is saved", async () => {
  const { host, click, close } = await openTodo();
  try {
    await click('Edit "Sand"');
    const title = host.querySelector<HTMLInputElement>('[aria-label="Subtask title"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(title, 'Sand twice');
      title.dispatchEvent(new Event('input', { bubbles: true }));
    });
    api.updateItem.mockClear().mockResolvedValueOnce({ ...step, title: 'Sand twice', version: 4 });
    api.completeItem.mockClear();
    api.getItem.mockResolvedValue({ ...todoThread, children: [{ ...step, title: 'Sand twice', version: 4 }] });
    await act(async () => {
      host.querySelector<HTMLInputElement>('[aria-label="Completed"]')!.click();
      await new Promise((r) => setTimeout(r));
    });
    expect(api.updateItem).toHaveBeenCalledWith(21, { title: 'Sand twice', version: 3 });
    expect(api.completeItem).toHaveBeenCalledTimes(1);
    expect(api.updateItem.mock.invocationCallOrder[0]).toBeLessThan(api.completeItem.mock.invocationCallOrder[0]);
  } finally {
    close();
    api.getItem.mockReset();
  }
});

it.each(['archived', 'trashed'])('offers no subtask edit on a %s to-do', async (status) => {
  const { host, close } = await openTodo(status);
  try {
    expect(host.querySelector('[aria-label="Subtask Sand"]')).not.toBeNull();
    expect(host.querySelector('[aria-label=\'Edit "Sand"\']')).toBeNull();
  } finally {
    close();
  }
});

const typeTitle = async (host: HTMLElement, value: string) => {
  const title = host.querySelector<HTMLInputElement>('[aria-label="Title"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(title, value);
    title.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const versioned = (version: number, title = 'Paint') => ({
  ...todoThread,
  recording: { ...todoThread.recording, title, version },
});

it('saves an edit with the version it was opened on, after a refresh moved it on', async () => {
  const { host, click, close } = await openTodo();
  try {
    api.getItem.mockResolvedValueOnce(versioned(7));
    await click('🔖 Bookmark');
    await click('Edit');
    await typeTitle(host, 'Paint the hall');
    api.getItem.mockResolvedValueOnce(versioned(8, 'Paint by Sam'));
    await click('🔖 Bookmark'); // a refresh while the form is open
    await click('Close');
    expect(api.updateItem).toHaveBeenLastCalledWith(
      20,
      expect.objectContaining({ title: 'Paint the hall', version: 7 }),
    );
  } finally {
    close();
  }
});

it('keeps the edit form and its text after a conflict, and Keep mine goes on the latest', async () => {
  const { host, click, close } = await openTodo();
  try {
    api.getItem.mockResolvedValueOnce(versioned(7));
    await click('🔖 Bookmark');
    await click('Edit');
    await typeTitle(host, 'Paint the hall');
    api.updateItem.mockRejectedValueOnce(new ApiError(409, null, 'Conflict'));
    api.getItem.mockResolvedValueOnce(versioned(9, 'Paint by Sam'));
    await click('Close');
    expect(host.querySelector<HTMLInputElement>('[aria-label="Title"]')?.value).toBe('Paint the hall');
    expect(host.textContent).toContain('Your text is still here');
    await click('Keep mine');
    expect(api.updateItem).toHaveBeenLastCalledWith(
      20,
      expect.objectContaining({ title: 'Paint the hall', version: 9 }),
    );
  } finally {
    close();
  }
});

it('saves and closes an open edit when another item opens, so its text never lands there', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const parent = { ...todoThread.recording, id: 30, type: 'todolist', title: 'Rooms' };
  api.getItem.mockResolvedValueOnce({ ...versioned(7), ancestors: [parent] });
  api.getItem.mockResolvedValue({ ...todoThread, recording: { ...parent, version: 2 }, children: [] });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={['/i/20']}>
        <Routes>
          <Route
            path="/i/:id"
            element={
              <Keyed>
                <ItemPage />
              </Keyed>
            }
          />
        </Routes>
      </MemoryRouter>,
    ),
  );
  try {
    await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Edit')!.click());
    await typeTitle(host, 'Paint the hall');
    await act(async () => host.querySelector<HTMLAnchorElement>('a[href="/i/30"]')!.click());
    expect(api.getItem).toHaveBeenLastCalledWith(30);
    expect(host.querySelector('[aria-label="Title"]')).toBeNull();
    expect(api.updateItem).toHaveBeenLastCalledWith(
      20,
      expect.objectContaining({ title: 'Paint the hall', version: 7 }),
    );
    expect(api.updateItem).not.toHaveBeenCalledWith(30, expect.anything());
  } finally {
    act(() => root.unmount());
    host.remove();
    api.getItem.mockReset();
  }
});

const message = {
  ...todoThread.recording,
  id: 40,
  type: 'message',
  title: 'Hello',
  body: 'Old',
  category: '',
  status: 'active',
  version: 2,
};
async function openMessage(recording: object) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  api.getItem.mockResolvedValueOnce({ ...todoThread, recording, children: [] });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={['/i/40']}>
        <Routes>
          <Route path="/i/:id" element={<ItemPage />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
  const click = async (name: string) =>
    act(async () => {
      [...host.querySelectorAll('button')].find((b) => b.textContent === name)!.click();
      await new Promise((r) => setTimeout(r));
    });
  const body = () => host.querySelector<HTMLTextAreaElement>('[aria-label="Body"]')!;
  const typeBody = async (value: string) =>
    act(async () => {
      body().focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(body(), value);
      body().dispatchEvent(new Event('input', { bubbles: true }));
    });
  return {
    host,
    click,
    body,
    typeBody,
    close: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}
const pause = () => act(() => new Promise((r) => setTimeout(r, 1700)));

it('saves a body after a pause, but not while the cursor is on a line with an @', async () => {
  api.updateItem.mockClear();
  const page = await openMessage(message);
  try {
    await page.click('Edit');
    await page.typeBody('Thanks @Sa');
    await pause();
    expect(api.updateItem).not.toHaveBeenCalled();
    api.updateItem.mockResolvedValueOnce({ ...message, body: 'Thanks @Sam\nSee you', version: 3 });
    await page.typeBody('Thanks @Sam\nSee you');
    await pause();
    expect(api.updateItem).toHaveBeenCalledTimes(1);
    expect(api.updateItem).toHaveBeenCalledWith(40, { body: 'Thanks @Sam\nSee you', version: 2 });
  } finally {
    page.close();
  }
});

it('never saves onto a scheduled message that posted itself, until Try again, even across a reopen', async () => {
  api.updateItem.mockClear();
  const drafted = { ...message, status: 'drafted', post_at: '2026-12-30T09:00:00Z' };
  const posted = { ...message, status: 'active', post_at: null, version: 3 };
  const first = await openMessage(drafted);
  await first.click('Edit');
  await first.typeBody('New text');
  await pause();
  expect(api.updateItem).not.toHaveBeenCalled(); // a scheduled message's body waits for leaving
  // Leaving the page: the save meets the posting (409), the reload shows it posted, and the
  // automatic resend stops.
  api.updateItem.mockRejectedValueOnce(new ApiError(409, null, 'Conflict'));
  api.getItem.mockResolvedValueOnce({ recording: posted });
  first.close();
  await act(() => new Promise((r) => setTimeout(r, 10)));
  expect(api.updateItem).toHaveBeenCalledTimes(1);
  expect(api.updateItem).toHaveBeenCalledWith(40, { body: 'New text', version: 2 });
  const again = await openMessage(posted);
  try {
    await again.click('Edit');
    expect(again.body().value).toBe('New text');
    expect(again.host.textContent).toContain('This message was posted, or put away, while you were editing');
    await again.click('Close');
    expect(api.updateItem).toHaveBeenCalledTimes(1);
    api.updateItem.mockResolvedValueOnce({ ...posted, body: 'New text', version: 4 });
    await again.click('Try again');
    expect(api.updateItem).toHaveBeenLastCalledWith(40, { body: 'New text', version: 3 });
  } finally {
    again.close();
  }
});

it('never resends onto a scheduled message that posted and was then archived', async () => {
  api.updateItem.mockClear();
  const drafted = { ...message, status: 'drafted', post_at: '2026-12-30T09:00:00Z' };
  const page = await openMessage(drafted);
  await page.click('Edit');
  await page.typeBody('New text');
  // Leaving: the save meets the posted message, archived since (409), and nothing goes again.
  api.updateItem.mockRejectedValueOnce(new ApiError(409, null, 'Conflict'));
  api.getItem.mockResolvedValueOnce({ recording: { ...message, status: 'archived', post_at: null, version: 4 } });
  page.close();
  await act(() => new Promise((r) => setTimeout(r, 10)));
  expect(api.updateItem).toHaveBeenCalledTimes(1);
  expect(api.updateItem).toHaveBeenCalledWith(40, { body: 'New text', version: 2 });
});
