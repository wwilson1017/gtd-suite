// @vitest-environment jsdom
//
// Every route that shows one record is wrapped in Keyed, so moving from one record to the
// next mounts its page afresh: text typed on 1 can never be saved onto 2. Each page is a
// stub holding an uncontrolled input; it keeps its typed value only if it was not remounted.
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { ProjectsApp } from '../apps/projects-gtd/ProjectsApp';
import { BrainApp } from '../apps/brain/BrainApp';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Page() {
  return <input aria-label="page" />;
}
function stubs(...names: string[]) {
  return Object.fromEntries(names.map((n) => [n, Page]));
}
function passthrough({ children }: { children: ReactNode }) {
  return children;
}

vi.mock('../apps/todo-gtd/PublicTodoApp', () => ({ SessionGate: passthrough }));
vi.mock('../apps/todo-gtd/brainSelection', () => ({
  useBrainSelection: () => ({ id: 1, generation: 0, notice: null }),
}));
vi.mock('../apps/projects-gtd/ProjectsShell', () => ({ PeopleProvider: passthrough }));
vi.mock('../apps/projects-gtd/BoardPage', () => stubs('BoardPage'));
vi.mock('../apps/projects-gtd/ChatPage', () => stubs('ChatPage', 'DoorsPage'));
vi.mock('../apps/projects-gtd/CalendarPage', () => stubs('CalendarPage'));
vi.mock('../apps/projects-gtd/CheckinsPage', () => stubs('CheckinsPage', 'LineupPage'));
vi.mock('../apps/projects-gtd/DocsPage', () => stubs('DocsPage'));
vi.mock('../apps/projects-gtd/EverythingPage', () => stubs('ArchivePage', 'EverythingPage', 'SearchPage'));
vi.mock('../apps/projects-gtd/HomePage', () => stubs('HomePage'));
vi.mock('../apps/projects-gtd/ItemPage', () => stubs('ItemPage'));
vi.mock('../apps/projects-gtd/MessageBoardPage', () => stubs('MessageBoardPage', 'NewMessagePage'));
vi.mock('../apps/projects-gtd/MyPages', () =>
  stubs('ActivityPage', 'BookmarksPage', 'BoostsPage', 'DraftsPage', 'MyTasksPage', 'PeoplePage'),
);
vi.mock('../apps/projects-gtd/ProjectPage', () => stubs('ProjectPage'));
vi.mock('../apps/projects-gtd/ProjectsConnectPage', () => stubs('ProjectsConnectPage'));
vi.mock('../apps/projects-gtd/ReportsPage', () => stubs('PersonTasks', 'ReportPage', 'ReportsIndex'));
vi.mock('../apps/projects-gtd/TodosPage', () => stubs('TodosPage'));
vi.mock('../apps/brain/ArchivePage', () => stubs('ArchivePage'));
vi.mock('../apps/brain/BrainSettings', () => stubs('BrainSettings'));
vi.mock('../apps/brain/BrainHome', () => stubs('BrainHome'));
vi.mock('../apps/brain/ChangesPage', () => stubs('ChangesPage'));
vi.mock('../apps/brain/FilesPage', () => stubs('FilesPage'));
vi.mock('../apps/brain/ForgetPage', () => stubs('ForgetPage'));
vi.mock('../apps/brain/PageView', () => stubs('PageView'));

type Move = [from: string, to: string];
const projects = ['', '/overview', '/messages', '/messages/new', '/todos', '/cards', '/docs', '/chat']
  .concat(['/doors', '/calendar', '/checkins', '/archive'])
  .map((tail): Move => [`/p/1${tail}`, `/p/2${tail}`]);

const apps: [string, () => ReactNode, Move[]][] = [
  ['Projects', ProjectsApp, [...projects, ['/i/1', '/i/2']]],
  [
    'Brain',
    BrainApp,
    [
      ['/p/1', '/p/2'],
      ['/forget/memory/1', '/forget/memory/2'],
    ],
  ],
];

describe.each(apps)('%s: a record route mounts its page afresh for the next record', (_, App, routes) => {
  it.each(routes)('%s → %s', (from, to) => {
    history.pushState(null, '', `/app${from}`);
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    act(() => root.render(<App />));
    try {
      const box = () => host.querySelector<HTMLInputElement>('input[aria-label="page"]')!;
      box().value = 'typed on 1';
      act(() => {
        history.pushState(null, '', `/app${to}`);
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(location.pathname).toBe(`/app${to}`);
      expect(box().value).toBe('');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
