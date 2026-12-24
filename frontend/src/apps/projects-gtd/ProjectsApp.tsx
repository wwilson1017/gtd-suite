import { BASE } from '../../core/app';
// Projects GTD — the web app at /app on Projects GTD's address. The account and its
// session are Todo GTD's (SessionGate, session.ts): one account, every app.
// Home, a project (it opens on its board, Trello's way; its Overview and tools are
// tabs beside it), an item's page, and the pages the header's tabs open.
import { BrowserRouter, Navigate, Route, Routes, useParams } from 'react-router-dom';
import { Keyed } from '../../shared/Keyed';
import { SessionGate } from '../todo-gtd/PublicTodoApp';
import { BoardPage } from './BoardPage';
import { ChatPage, DoorsPage } from './ChatPage';
import { CalendarPage } from './CalendarPage';
import { CheckinsPage, LineupPage } from './CheckinsPage';
import { DocsPage } from './DocsPage';
import { ArchivePage, EverythingPage, SearchPage } from './EverythingPage';
import { HomePage } from './HomePage';
import { ItemPage } from './ItemPage';
import { MessageBoardPage, NewMessagePage } from './MessageBoardPage';
import { ActivityPage, BookmarksPage, BoostsPage, DraftsPage, MyTasksPage, PeoplePage } from './MyPages';
import { ProjectPage } from './ProjectPage';
import { PeopleProvider } from './ProjectsShell';
import { ProjectsConnectPage } from './ProjectsConnectPage';
import { PersonTasks, ReportPage, ReportsIndex } from './ReportsPage';
import { TodosPage } from './TodosPage';

/** The beta's board address opens that project, which is its board. */
function OldBoard() {
  return <Navigate to={`/p/${useParams().id}`} replace />;
}

export function ProjectsApp() {
  return (
    <SessionGate>
      <PeopleProvider>
        <BrowserRouter basename={BASE + '/app'}>
          <Routes>
            <Route path="/" element={<HomePage />} />
            <Route
              path="/p/:id"
              element={
                <Keyed>
                  <BoardPage />
                </Keyed>
              }
            />
            <Route
              path="/p/:id/overview"
              element={
                <Keyed>
                  <ProjectPage />
                </Keyed>
              }
            />
            <Route
              path="/p/:id/messages"
              element={
                <Keyed>
                  <MessageBoardPage />
                </Keyed>
              }
            />
            <Route
              path="/p/:id/messages/new"
              element={
                <Keyed>
                  <NewMessagePage />
                </Keyed>
              }
            />
            <Route
              path="/p/:id/todos"
              element={
                <Keyed>
                  <TodosPage />
                </Keyed>
              }
            />
            <Route
              path="/p/:id/cards"
              element={
                <Keyed>
                  <BoardPage />
                </Keyed>
              }
            />
            <Route
              path="/p/:id/docs"
              element={
                <Keyed>
                  <DocsPage />
                </Keyed>
              }
            />
            <Route
              path="/p/:id/chat"
              element={
                <Keyed>
                  <ChatPage />
                </Keyed>
              }
            />
            <Route
              path="/p/:id/doors"
              element={
                <Keyed>
                  <DoorsPage />
                </Keyed>
              }
            />
            <Route
              path="/p/:id/calendar"
              element={
                <Keyed>
                  <CalendarPage />
                </Keyed>
              }
            />
            <Route
              path="/p/:id/checkins"
              element={
                <Keyed>
                  <CheckinsPage />
                </Keyed>
              }
            />
            <Route path="/calendar" element={<CalendarPage />} />
            <Route path="/lineup" element={<LineupPage />} />
            <Route
              path="/p/:id/archive"
              element={
                <Keyed>
                  <ArchivePage />
                </Keyed>
              }
            />
            <Route path="/everything" element={<EverythingPage />} />
            <Route path="/search" element={<SearchPage />} />
            <Route path="/reports" element={<ReportsIndex />} />
            <Route path="/reports/:kind" element={<ReportPage />} />
            <Route path="/reports/person/:person" element={<PersonTasks />} />
            <Route
              path="/i/:id"
              element={
                <Keyed>
                  <ItemPage />
                </Keyed>
              }
            />
            <Route path="/b/:id" element={<OldBoard />} />
            <Route path="/activity" element={<ActivityPage />} />
            <Route path="/my/tasks" element={<MyTasksPage />} />
            <Route path="/my/bookmarks" element={<BookmarksPage />} />
            <Route path="/my/drafts" element={<DraftsPage />} />
            <Route path="/my/boosts" element={<BoostsPage />} />
            <Route path="/people" element={<PeoplePage />} />
            <Route path="/connect" element={<ProjectsConnectPage />} />
            <Route path="/connect/:section" element={<ProjectsConnectPage />} />
            <Route path="/ai" element={<Navigate to="/connect/ai" replace />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </BrowserRouter>
      </PeopleProvider>
    </SessionGate>
  );
}
