// @vitest-environment jsdom
//
// Pulling down at the top of a list reloads it and the shared meta, with a spinner until
// they answer. A short pull, a sideways or upward move, a page already scrolled, a sheet
// over the list and a field with text in it all leave the gesture alone.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  getSession: vi.fn(),
  getAiTools: vi.fn().mockResolvedValue({ ai_tools: [] }),
  getConfig: vi.fn(),
  getFilters: vi.fn(),
  listProjects: vi.fn(),
  listProjectLinks: vi.fn(),
  listTodos: vi.fn(),
  todayTodos: vi.fn(),
  updateTodo: vi.fn(),
  createTodo: vi.fn(),
  getReviewStatus: vi.fn(),
  markReviewDone: vi.fn(),
}));
vi.mock('./api', () => api);
const projects = vi.hoisted(() => ({ getAssignments: vi.fn() }));
vi.mock('../projects-gtd/api', async (original) => ({
  ...(await original<typeof import('../projects-gtd/api')>()),
  ...projects,
}));

import { notifyTodosChanged } from './hooks';
import { NextActionsPage } from './NextActionsPage';
import { ProjectsPage } from './ProjectsPage';
import { ReviewPage } from './ReviewPage';
import { bootstrap, resetSession } from './session';
import { TodayPage } from './TodayPage';
import { TodoShell } from './TodoShell';
import { WaitingPage } from './WaitingPage';

let container: HTMLDivElement;
let root: Root;

async function show(page: React.ReactNode) {
  await act(async () => {
    root.render(<MemoryRouter>{page}</MemoryRouter>);
  });
}

async function touch(type: string, at: [number, number][], target: Element, cancelable = true) {
  const e = new Event(type, { bubbles: true, cancelable });
  Object.assign(e, { touches: at.map(([clientX, clientY]) => ({ clientX, clientY })) });
  await act(async () => {
    target.dispatchEvent(e);
  });
  return e;
}

/** One finger down at (100, 100), moved by (dx, dy), and lifted. Answers the move. */
async function pull(dy: number, { dx = 0, on = container as Element } = {}) {
  await touch('touchstart', [[100, 100]], on);
  const move = await touch('touchmove', [[100 + dx, 100 + dy]], on);
  await touch('touchend', [], on);
  return move;
}

const spinner = () => container.querySelector('[aria-label="Refreshing"]');

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  resetSession();
  api.getSession.mockResolvedValue({ list_id: 7, state: 'active', email: null, apps: ['todo', 'projects'], caps: {} });
  api.getConfig.mockResolvedValue({ app: 'todo', apps: {} });
  api.getFilters.mockResolvedValue({ contexts: [], tags: [], status_counts: {} });
  api.listProjects.mockResolvedValue([]);
  api.listProjectLinks.mockResolvedValue([]);
  api.listTodos.mockResolvedValue([]);
  api.todayTodos.mockResolvedValue([]);
  api.getReviewStatus.mockResolvedValue({});
  projects.getAssignments.mockResolvedValue({ todos: [], cards: [] });
  await bootstrap();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.useRealTimers();
  Object.assign(window, { scrollY: 0 });
});

describe('refresh on return', () => {
  it('ignores hidden events, combines visible and focus, and quietly retries on a later focus', async () => {
    await show(<TodayPage />);
    vi.useFakeTimers();
    api.todayTodos.mockClear().mockRejectedValueOnce(new Error('offline'));
    api.getFilters.mockClear();
    Object.assign(window, { scrollY: 300 });
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const resume = () =>
      act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('focus'));
      });
    await resume();
    expect(api.todayTodos).not.toHaveBeenCalled();
    visibility.mockRestore();
    const before = container.textContent;
    await resume();
    await vi.advanceTimersByTimeAsync(300);
    await resume();
    expect(api.todayTodos).toHaveBeenCalledTimes(1);
    expect(api.getFilters).toHaveBeenCalledTimes(1);
    expect(spinner()).toBeNull();
    expect(window.scrollY).toBe(300);
    expect(container.textContent).toBe(before);
    await vi.advanceTimersByTimeAsync(3000);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(api.todayTodos).toHaveBeenCalledTimes(2);
  });

  it('gets new badges past a stuck read and ignores the late answer', async () => {
    let finish!: (value: unknown) => void;
    api.getFilters.mockReturnValue(new Promise((r) => (finish = r)));
    await show(<TodayPage />);
    api.getFilters.mockResolvedValue({ name: 'New list', status_counts: { inbox: 3 } });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(document.title).toBe('New list');
    await act(async () => finish({ name: 'Old list', status_counts: { inbox: 1 } }));
    expect(document.title).toBe('New list');
  });

  it('removes the listeners when going to Settings', async () => {
    await show(<TodayPage />);
    await show(<TodoShell active="connect">Settings</TodoShell>);
    api.getFilters.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(api.getFilters).not.toHaveBeenCalled();
  });
});

describe('pull to refresh', () => {
  it('reloads the list and the meta, and spins until they answer', async () => {
    await show(<TodayPage />);
    vi.useFakeTimers();
    api.todayTodos.mockClear();
    api.getFilters.mockClear();

    const move = await pull(150);
    expect(move.defaultPrevented).toBe(true);
    expect(api.todayTodos).toHaveBeenCalledTimes(1);
    expect(api.getFilters).toHaveBeenCalledTimes(1);
    expect(spinner()).not.toBeNull();

    // A second pull while it spins asks for nothing more.
    await pull(150);
    expect(api.todayTodos).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(spinner()).toBeNull();
  });

  it('spins until a slow list has answered, even after the meta has, and stops when it fails', async () => {
    await show(<TodayPage />);
    vi.useFakeTimers();
    let answer!: (todos: unknown[]) => void;
    api.todayTodos.mockReturnValueOnce(new Promise((r) => (answer = r)));
    const later = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });

    await pull(150);
    await later(5000);
    expect(spinner()).not.toBeNull();
    await act(async () => answer([]));
    await later(0);
    expect(spinner()).toBeNull();

    api.todayTodos.mockRejectedValueOnce(new Error('offline'));
    await pull(150);
    await later(600);
    expect(spinner()).toBeNull();
    expect(container.textContent).toContain("Couldn't load todos.");
  });

  it('gives up on a request that never answers, so the next pull works', async () => {
    await show(<TodayPage />);
    api.todayTodos.mockReturnValueOnce(new Promise(() => {}));
    vi.useFakeTimers();
    const later = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    await pull(150);
    await later(9000);
    expect(spinner()).not.toBeNull();
    await later(1000);
    expect(spinner()).toBeNull();
    api.todayTodos.mockClear();
    await pull(150);
    expect(api.todayTodos).toHaveBeenCalledTimes(1);
  });

  it('does not spin for a pending load on the page we left', async () => {
    api.todayTodos.mockReturnValueOnce(new Promise(() => {}));
    await show(<TodayPage />);
    await show(<NextActionsPage />);
    vi.useFakeTimers();
    await pull(150);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(spinner()).toBeNull();
  });

  it('waits for its own reads only, not an older one that is stuck', async () => {
    await show(<TodayPage />);
    vi.useFakeTimers();
    api.todayTodos.mockReturnValueOnce(new Promise(() => {}));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await pull(150);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(spinner()).toBeNull();
  });

  it('keeps Waiting and Delegated together when typing starts between their answers', async () => {
    const moved = { id: 1, title: 'Fence quote', status: 'waiting_for', tags: [], notes: '', updated_at: '2026-12-01' };
    const first = (status: string) => Promise.resolve(status === 'waiting_for' ? [moved] : []);
    api.listTodos.mockImplementation(({ status }: { status: string }) => first(status));
    await show(<WaitingPage />);
    const answers: Record<string, (todos: unknown[]) => void> = {};
    api.listTodos.mockImplementation(({ status }: { status: string }) => new Promise((r) => (answers[status] = r)));
    await pull(150);
    await act(async () => answers.delegated([{ ...moved, status: 'delegated' }]));
    const field = container.appendChild(document.createElement('input'));
    field.value = 'Call the den';
    field.focus();
    await act(async () => answers.waiting_for([]));
    expect(container.textContent!.split('Fence quote')).toHaveLength(2); // shown once
    field.remove();
    api.listTodos.mockReset();
  });

  it('gives way to something typed while it was out, without losing the first load', async () => {
    const answers: ((todos: unknown[]) => void)[] = [];
    api.todayTodos.mockImplementation(() => new Promise((r) => answers.push(r)));
    await show(<TodayPage />);
    const title = document.title;
    let filters!: (value: unknown) => void;
    api.getFilters.mockReturnValue(new Promise((r) => (filters = r)));
    await pull(150);
    const field = container.appendChild(document.createElement('input'));
    field.value = 'Call the den';
    field.focus();
    const todo = (name: string) => ({ id: 1, title: name, status: 'next_action', star: true, tags: [], notes: '' });
    await act(async () => {
      answers[1]([todo('From the pull')]);
      filters({ name: 'New list', contexts: [], tags: [], status_counts: {} });
    });
    expect(container.textContent).not.toContain('From the pull');
    expect(document.title).toBe(title);
    await act(async () => answers[0]([todo('From the first load')]));
    expect(container.textContent).toContain('From the first load');
    field.remove();
    api.todayTodos.mockReset();
    api.getFilters.mockReset();
  });

  it('rechecks whether the weekly review is due', async () => {
    api.getReviewStatus.mockResolvedValue({ review_due: true, days_since_review: null });
    await show(<ReviewPage />);
    expect(container.textContent).toContain('Review due');
    api.getReviewStatus.mockResolvedValue({ review_due: false, days_since_review: 0 });
    await pull(150);
    expect(container.textContent).toContain('Last review today');
  });

  it('drops an older Review answer that lands after the pull', async () => {
    let older!: (projects: unknown[]) => void;
    api.listProjects.mockImplementation((status?: string) =>
      status === 'active' && !older ? new Promise((r) => (older = r)) : Promise.resolve([]),
    );
    await show(<ReviewPage />);
    await pull(150);
    const stalled = { id: 3, name: 'Paint the fence', status: 'active', open_count: 0, next_action_count: 0 };
    await act(async () => older([stalled]));
    expect(container.textContent).not.toContain('Paint the fence');
  });

  it('leaves every other gesture alone', async () => {
    await show(<TodayPage />);
    api.todayTodos.mockClear();

    await pull(60); // let go too soon
    expect((await pull(-150)).defaultPrevented).toBe(false);
    expect((await pull(150, { dx: 200 })).defaultPrevented).toBe(false);

    Object.assign(window, { scrollY: 40 });
    expect((await pull(150)).defaultPrevented).toBe(false);
    Object.assign(window, { scrollY: 0 });

    // Two fingers are a pinch.
    await touch('touchstart', [[100, 100]], container);
    await touch(
      'touchstart',
      [
        [100, 100],
        [200, 100],
      ],
      container,
    );
    await touch('touchmove', [[100, 250]], container);
    await touch('touchend', [], container);

    // A scroll the browser has already taken.
    await touch('touchstart', [[100, 100]], container);
    await touch('touchmove', [[100, 250]], container, false);
    await touch('touchend', [], container);

    // A box inside the page, scrolled down.
    const scrolled = container.appendChild(document.createElement('div'));
    scrolled.scrollTop = 30;
    expect((await pull(150, { on: scrolled })).defaultPrevented).toBe(false);
    scrolled.remove();

    // A sheet over the list.
    const sheet = container.appendChild(document.createElement('div'));
    sheet.style.position = 'fixed';
    expect((await pull(150, { on: sheet.appendChild(document.createElement('p')) })).defaultPrevented).toBe(false);
    sheet.remove();

    expect(api.todayTodos).not.toHaveBeenCalled();
  });

  it('waits while there is text in the field being typed in', async () => {
    await show(<TodayPage />);
    api.todayTodos.mockClear();
    const field = container.appendChild(document.createElement('input'));
    field.value = 'Call the den';
    field.focus();
    await pull(150);
    expect(api.todayTodos).not.toHaveBeenCalled();

    field.value = '';
    await pull(150);
    expect(api.todayTodos).toHaveBeenCalledTimes(1);
    field.remove();
  });

  it("reloads To Do's Projects GTD rows, which an undo leaves alone", async () => {
    await show(<NextActionsPage />);
    projects.getAssignments.mockClear();
    await act(async () => notifyTodosChanged());
    expect(projects.getAssignments).not.toHaveBeenCalled();
    await pull(150);
    expect(projects.getAssignments).toHaveBeenCalledTimes(1);
  });

  it('reloads the Projects page after an undo and on a pull', async () => {
    await show(<ProjectsPage />);
    api.listProjects.mockClear();
    await act(async () => notifyTodosChanged());
    expect(api.listProjects).toHaveBeenCalledTimes(1);
    api.listProjects.mockClear();
    await pull(150);
    expect(api.listProjects).toHaveBeenCalled();
  });

  it('is not on Settings, which has no list', async () => {
    await show(
      <TodoShell active="connect" hideQuickAdd>
        <p>settings</p>
      </TodoShell>,
    );
    expect((await pull(150)).defaultPrevented).toBe(false);
  });
});
