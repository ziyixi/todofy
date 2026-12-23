import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from 'react';
import { RefreshCw } from 'lucide-react';
import { KitProvider } from '@ziyixi/ui-kit';
import { FocusTimer_State } from '@ziyixi/proto/tasks/ui/v1/focus_pb';
import {
  api,
  describeError,
  EMPTY_CATALOG,
  NotReached,
  type Catalog,
  type CatalogItem,
  type CatalogKind,
  type Task,
} from './api';
import { todayDate } from './dates';
import { isListView, readRoute, removeQueryParameter, setQueryParameter, type Route } from './routes';
import { useListOrder } from './list-order';
import { useCatalogOrder } from './useCatalogOrder';
import { useTaskView } from './useTaskView';
import { useTaskActions } from './useTaskActions';
import { useTaskOpening, type EditorState, type TaskOpening } from './useTaskOpening';
import { Sidebar } from './components/Sidebar';
import { SidebarResize } from './components/SidebarResize';
import { TaskWorkspace } from './components/TaskWorkspace';
import { CatalogView } from './components/CatalogView';
import { ErrorBoundary, ReloadPrompt } from './components/ErrorBoundary';
import { TaskDragProvider } from './components/TaskDrag';
import type { TaskDrop } from './task-drag';
import { useReturnRefresh } from './useReturnRefresh';
import { usePhone } from './phone';
import { PULL_ACT, usePullToRefresh } from './usePullToRefresh';
import { PhoneTabBar } from './components/PhoneTabBar';
import { QuickAddSheet } from './components/QuickAddSheet';
import { NotificationsDialog } from './components/NotificationsDialog';
import { usePushSync } from './push';
import { useServed, type Served } from './outdated';
import { useLaunchQueue, type Launch } from './launch';
import { TitleBar, useTitlebarOverlay } from './titlebar';
// The app's own styles come before the task dialog's and Plan's, as when those two loaded on demand.
import './styles.css';
// The dialog and Plan load with the app: a part loaded on demand shows only after React's 300ms Suspense
// reveal throttle when it first opens. Mail, GTD and the catalog editor are rarely opened and still load on demand.
import { TaskDialog } from './components/TaskDialog';
import PlanningPage from './PlanningPage';
// The phone layout comes last: at phone widths it overrides the dialog's and Plan's own sizes.
import './phone.css';
const MailPage = lazy(() => import('./MailPage'));
const GtdPage = lazy(() => import('./GtdPage'));
const GoalsPage = lazy(() => import('./GoalsPage'));
const CatalogEditor = lazy(() =>
  import('./components/CatalogEditor').then((module) => ({
    default: module.CatalogEditor,
  })),
);

type Setter<T> = Dispatch<SetStateAction<T>>;
type TaskActions = ReturnType<typeof useTaskActions>;
type TaskList = ReturnType<typeof useTaskView>;
type CatalogEditorState = { kind: CatalogKind; item?: CatalogItem };
type CatalogState = ReturnType<typeof useCatalog>;

const PAGE_TITLES: Partial<Record<Route['page'], string>> = {
  inbox: 'Inbox',
  today: 'Today',
  upcoming: 'Upcoming',
  search: 'Search',
  completed: 'Completed tasks',
  plan: 'Plan',
  focus: 'Focus',
  mail: 'Mail',
  gtd: 'GTD',
  goals: 'Goals',
  catalog: 'Labels & filters',
};

/** The page's heading: a project's, label's or filter's own title, else the page's name. */
function pageTitle(route: Route, catalog: Catalog) {
  if (route.page === 'project') return catalog.projects.find((item) => item.id === route.id)?.title || 'Project';
  if (route.page === 'label') return catalog.labels.find((item) => item.id === route.id)?.title || 'Label';
  if (route.page === 'filter') return catalog.filters.find((item) => item.id === route.id)?.title || 'Filter';
  return PAGE_TITLES[route.page] || 'Tasks';
}

/**
 * The catalog (projects, labels, filters and the account's settings): read on load and on demand, where a read
 * clears the last error as it starts.
 */
function useCatalog() {
  const [catalog, setCatalog] = useState<Catalog>(EMPTY_CATALOG);
  const [catalogError, setCatalogError] = useState('');
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [unreachable, setUnreachable] = useState(false);
  const generation = useRef(0);
  /** An earlier offline read cannot put the error back after a successful reconnect. */
  const fetchCatalog = useCallback(() => {
    const request = ++generation.current;
    return api
      .getCatalog({ name: 'catalog' })
      .then(
        (loaded) => {
          if (request === generation.current) {
            setCatalog(loaded);
            setUnreachable(false);
          }
          return loaded;
        },
        (reason: unknown) => {
          if (request === generation.current) {
            setCatalogError(describeError(reason));
            setUnreachable(reason instanceof NotReached);
          }
          return undefined;
        },
      )
      .finally(() => {
        if (request === generation.current) setCatalogLoading(false);
      });
  }, []);
  const loadCatalog = useCallback(() => {
    setCatalogError('');
    return fetchCatalog();
  }, [fetchCatalog]);
  const refreshCatalog = useCallback(async () => {
    await loadCatalog();
  }, [loadCatalog]);
  useEffect(() => {
    void fetchCatalog();
  }, [fetchCatalog]);
  return {
    catalog,
    catalogError,
    setCatalogError,
    catalogLoading,
    fetchCatalog,
    loadCatalog,
    refreshCatalog,
    offlineStart: unreachable && !catalog.timeZone,
  };
}

/** After every confirmed write the catalog's counts are read again; the last error clears as that read starts. */
function useCatalogAfterWrites(revision: number, catalog: CatalogState) {
  const { fetchCatalog, setCatalogError } = catalog;
  const [seenRevision, setSeenRevision] = useState(revision);
  if (revision !== seenRevision) {
    setSeenRevision(revision);
    setCatalogError('');
  }
  useEffect(() => {
    if (revision > 0) void fetchCatalog();
  }, [revision, fetchCatalog]);
}

/** The catalog's part in writes: read again after each one, and written when a project or section is dragged. */
function useCatalogWrites(actions: TaskActions, catalog: CatalogState) {
  useCatalogAfterWrites(actions.mutationRevision, catalog);
  return useCatalogOrder(actions.offerUndo, catalog.refreshCatalog);
}

/**
 * While a Focus session exists, Plan/Focus stays mounted behind the other pages, so the Focus mini timer keeps its
 * window and its controls keep working there.
 */
function usePlanningSession(route: Route) {
  const planningPage = route.page === 'plan' || route.page === 'focus' ? route.page : undefined;
  const [focusSession, setFocusSession] = useState(false);
  const [lastPlanningPage, setLastPlanningPage] = useState<'plan' | 'focus'>(planningPage ?? 'focus');
  if (planningPage && planningPage !== lastPlanningPage) setLastPlanningPage(planningPage);
  // A session's timer bar (and Pause when away) come from PlanningPage, which nothing mounts on another page after a
  // reload or relaunch, or for a session started on another device. One timer read on load and on each return finds
  // such a session; PlanningPage then mounts behind the page, shows its bar, watches, and follows the session itself.
  const planningMounted = useRef(false);
  const mounted = Boolean(planningPage || focusSession);
  useLayoutEffect(() => {
    planningMounted.current = mounted;
  }, [mounted]);
  const findSession = useCallback(() => {
    if (planningMounted.current) return;
    api.getFocusTimer({ name: 'focusTimer' }).then(
      (timer) => {
        if (timer.taskId && (timer.state === FocusTimer_State.RUNNING || timer.state === FocusTimer_State.PAUSED))
          setFocusSession(true);
      },
      // Plan and Focus read the timer themselves; the next return tries again.
      () => {},
    );
  }, []);
  useEffect(findSession, [findSession]);
  return { planningPage, focusSession, setFocusSession, lastPlanningPage, findSession };
}

/**
 * Each new positive value opens Plan's weekly review checklist: the review link on load, then each review launch
 * into this window. A review request belongs to the Plan it opens: a later visit to Plan does not reopen it.
 */
function useReviewRequest(page: Route['page']) {
  const [reviewRequest, setReviewRequest] = useState(() =>
    new URL(window.location.href).searchParams.get('review') === '1' && page === 'plan' ? 1 : 0,
  );
  const [reviewPage, setReviewPage] = useState(page);
  if (page !== reviewPage) {
    setReviewPage(page);
    if (page !== 'plan') setReviewRequest(0);
  }
  return [reviewRequest, setReviewRequest] as const;
}

/**
 * Launches into this open window (launch.ts) and the load's own link parameters. A launched task or Quick add waits
 * while a task dialog is open, so a launch never discards a draft; only the newest waits. A Quick add link
 * (`?add=1`, the Dock's shortcut) waits on load for the catalog. Mail reads its summary link (`?mail=`) when it
 * mounts; a mail launch remounts it.
 */
function useLaunches(opening: TaskOpening, catalog: Catalog, setReviewRequest: Setter<number>) {
  const { editor, quickAdd, openTask, openQuickAdd, cancelOpening } = opening;
  const [launchToOpen, setLaunchToOpen] = useState<Pick<Launch, 'taskId' | 'quickAdd'> | undefined>(() =>
    new URL(window.location.href).searchParams.get('add') === '1' ? { taskId: '', quickAdd: true } : undefined,
  );
  const [mailLaunches, setMailLaunches] = useState(0);
  useEffect(() => {
    const id = new URL(window.location.href).searchParams.get('task');
    if (id) void openTask(id, true);
  }, [openTask]);
  // The review and Quick add parameters act once: a reload does not act on them again.
  useEffect(() => {
    removeQueryParameter('review');
    removeQueryParameter('add');
  }, []);
  // A launch's route, the review checklist and a mail summary apply at once; a task or Quick add opens through
  // launchToOpen.
  useLaunchQueue((launch) => {
    if (launch.review) setReviewRequest((count) => count + 1);
    if (launch.mailId) {
      setQueryParameter('mail', launch.mailId);
      setMailLaunches((count) => count + 1);
    }
    // A task or Quick add, unless the open dialog shows it already.
    const opens = launch.taskId ? launch.taskId !== editor?.task?.id : launch.quickAdd && !(editor && !editor.task);
    const open = () => {
      if (opens) setLaunchToOpen(launch);
    };
    if (launch.hash && launch.hash !== window.location.hash) {
      // A route change drops a task that is still opening, so the launch's task opens after it.
      window.addEventListener('hashchange', open, { once: true });
      window.location.hash = launch.hash;
    } else open();
  });
  // The launch opens once no dialog is open (and, for Quick add, once the catalog has the time zone).
  const [opened, setOpened] = useState<typeof launchToOpen>();
  if (launchToOpen && !editor && !quickAdd && (launchToOpen.taskId || catalog.timeZone)) {
    setLaunchToOpen(undefined);
    setOpened(launchToOpen);
    if (!launchToOpen.taskId) openQuickAdd();
  }
  useLayoutEffect(() => {
    if (!opened) return;
    if (opened.taskId) {
      // As a link loaded in this window: a reload reopens the task until its dialog closes.
      setQueryParameter('task', opened.taskId);
      void openTask(opened.taskId, true);
    } else cancelOpening();
  }, [opened, openTask, cancelOpening]);
  return mailLaunches;
}

/** Calls the latest `onChange` on each hash change. */
function useHashChange(onChange: () => void) {
  const latest = useRef(onChange);
  useLayoutEffect(() => {
    latest.current = onChange;
  });
  useEffect(() => {
    const change = () => latest.current();
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, []);
}

/** Q opens a new task, and / or Cmd/Ctrl+K goes to Search, outside fields and open dialogs. */
function useKeyboard(addTask: () => Promise<void>, searchRef: RefObject<HTMLInputElement | null>) {
  useEffect(() => {
    function keyboard(event: KeyboardEvent) {
      if (
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement ||
        (event.target instanceof HTMLElement && event.target.isContentEditable) ||
        document.querySelector('dialog[open]')
      )
        return;
      if (event.key.toLowerCase() === 'q' && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        void addTask();
      }
      if (event.key === '/' || (event.key === 'k' && (event.metaKey || event.ctrlKey))) {
        event.preventDefault();
        window.location.hash = '/search';
        window.setTimeout(() => searchRef.current?.focus(), 0);
      }
    }
    window.addEventListener('keydown', keyboard);
    return () => window.removeEventListener('keydown', keyboard);
  }, [addTask, searchRef]);
}

/** A pull at the top of the page on a phone: the arrow turns as it is pulled and spins while the page reads. */
function PullIndicator({ offset, refreshing }: { offset: number; refreshing: boolean }) {
  if (offset <= 0 && !refreshing) return null;
  return (
    <div
      className={`pull-indicator${refreshing ? ' is-refreshing' : offset >= PULL_ACT ? ' is-ready' : ''}`}
      style={{ transform: `translateY(${refreshing ? PULL_ACT : offset}px)` }}
      role="status"
      aria-label={refreshing ? 'Refreshing' : 'Pull to refresh'}
    >
      <RefreshCw
        size={18}
        className={refreshing ? 'spinning' : ''}
        style={refreshing ? undefined : { rotate: `${offset * 4}deg` }}
      />
    </div>
  );
}

/** The notice line with Undo, Open (a task just added) and Dismiss. */
function Notice({
  actions,
  onUndo,
  openTask,
}: {
  actions: TaskActions;
  onUndo: () => void;
  openTask: TaskOpening['openTask'];
}) {
  const { notice, noticeTask, setNotice } = actions;
  if (!notice) return null;
  return (
    // It goes by itself after a few seconds (useNotice); the pointer or focus on it keeps it.
    <div
      className="notice"
      role={actions.noticeFailed ? 'alert' : 'status'}
      onMouseEnter={() => actions.holdNotice(true)}
      onMouseLeave={() => actions.holdNotice(false)}
      onFocus={() => actions.holdNotice(true)}
      onBlur={() => actions.holdNotice(false)}
    >
      {notice}
      {actions.canUndo && (
        <button type="button" className="text-button" onClick={onUndo}>
          Undo
        </button>
      )}
      {noticeTask && (
        // ui: shell/notice.open
        <button
          type="button"
          className="text-button"
          onClick={() => {
            setNotice('');
            void openTask(noticeTask);
          }}
        >
          Open
        </button>
      )}
      <button type="button" className="text-button" onClick={() => setNotice('')}>
        Dismiss
      </button>
    </div>
  );
}

/** The catalog's error with Retry, and the notice line. */
function Banners({
  catalog,
  actions,
  openTask,
  listError,
}: {
  catalog: CatalogState;
  listError: boolean;
  actions: TaskActions;
  openTask: TaskOpening['openTask'];
}) {
  return (
    <>
      {catalog.catalogError && !listError && (
        <div className="error-message" role="alert">
          {catalog.catalogError}
          <button onClick={() => void catalog.loadCatalog()} className="text-button">
            Retry
          </button>
        </div>
      )}
      <Notice actions={actions} onUndo={() => void actions.undo()} openTask={openTask} />
    </>
  );
}

/** A page that loads on demand, with its own error boundary. */
function LazyPage({ name, label, children }: { name: string; label: string; children: ReactNode }) {
  return (
    <ErrorBoundary key={name}>
      <Suspense
        fallback={
          <p className="loading-state" role="status">
            Loading {label}…
          </p>
        }
      >
        {children}
      </Suspense>
    </ErrorBoundary>
  );
}

/** What the main page shows: the route's page, from the app's state. */
interface PageProps {
  route: Route;
  catalog: CatalogState;
  list: TaskList;
  actions: TaskActions;
  opening: TaskOpening;
  pulls: number;
  mailLaunches: number;
  editCatalog: (kind: CatalogKind, item?: CatalogItem) => void;
  workspace: Pick<
    WorkspaceProps,
    | 'search'
    | 'setSearch'
    | 'searchRef'
    | 'titlebarSearch'
    | 'date'
    | 'setDate'
    | 'includeCompleted'
    | 'setIncludeCompleted'
    | 'showCompletedMatches'
    | 'orderBy'
    | 'setOrderBy'
  >;
}
type WorkspaceProps = Parameters<typeof TaskWorkspace>[0];

/** Mail, GTD, Goals, the catalog or a task list; Plan and Focus render apart (PlanningContent). */
function PageContent({
  route,
  catalog,
  list,
  actions,
  opening,
  pulls,
  mailLaunches,
  editCatalog,
  workspace,
}: PageProps) {
  const { openTask } = opening;
  if (route.page === 'mail')
    return (
      <LazyPage name="mail" label="Mail">
        <MailPage
          key={mailLaunches}
          catalog={catalog.catalog}
          onTaskCreated={actions.taskChanged}
          refreshRevision={pulls}
          report={actions.report}
        />
      </LazyPage>
    );
  if (route.page === 'gtd')
    return (
      <LazyPage name="gtd" label="GTD">
        <GtdPage
          selectedTab={route.id}
          timeZone={catalog.catalog.timeZone}
          refreshRevision={actions.mutationRevision + pulls}
          onOpenTask={(id) => void openTask(id)}
          onOpenDay={(day) => {
            window.location.hash = `/focus/${day}`;
          }}
        />
      </LazyPage>
    );
  if (route.page === 'goals')
    return (
      <LazyPage name="goals" label="Goals">
        <GoalsPage
          selectedId={route.id}
          refreshRevision={actions.mutationRevision + pulls}
          onOpenTask={(id) => void openTask(id)}
          onCreateTask={(keyResultId, goalTitle) => opening.addTaskIn({ keyResultId }, goalTitle)}
          onCompleteTask={actions.complete}
        />
      </LazyPage>
    );
  if (route.page === 'plan' || route.page === 'focus') return null;
  if (route.page === 'catalog')
    return (
      <CatalogView
        catalog={catalog.catalog}
        onEdit={editCatalog}
        onSaved={catalog.refreshCatalog}
        onError={actions.setNotice}
      />
    );
  return (
    <TaskWorkspace
      title={pageTitle(route, catalog.catalog)}
      route={route}
      catalog={catalog.catalog}
      catalogLoading={catalog.catalogLoading}
      list={list}
      actions={actions}
      {...workspace}
      addTask={() => void opening.addTask()}
      addTaskIn={opening.addTaskIn}
      openTask={openTask}
      editCatalog={editCatalog}
    />
  );
}

/** Plan and Focus, on their pages or mounted behind another page while a Focus session exists. */
function PlanningContent({
  route,
  session,
  actions,
  reviewRequest,
  pulls,
  openTask,
}: {
  route: Route;
  session: ReturnType<typeof usePlanningSession>;
  actions: TaskActions;
  reviewRequest: number;
  pulls: number;
  openTask: TaskOpening['openTask'];
}) {
  const { planningPage } = session;
  return (
    // Plan and Focus share one PlanningPage, so the route resets a failure instead of a remount. Behind
    // another page a failure shows nothing there; opening Plan or Focus resets it.
    <ErrorBoundary key="planning" resetKey={planningPage ?? 'background'} quiet={!planningPage}>
      <PlanningPage
        onCompleteTask={actions.finishTask}
        onPlanToday={actions.planFromFocus}
        page={planningPage ?? session.lastPlanningPage}
        focusDay={route.page === 'focus' ? route.id || undefined : undefined}
        background={!planningPage}
        onSession={session.setFocusSession}
        review={reviewRequest}
        refreshRevision={actions.planRevision + pulls}
        onOpenTask={(id) => void openTask(id)}
      />
    </ErrorBoundary>
  );
}

/** The task dialog, over any page. */
function EditorDialog({
  state,
  sequence,
  catalog,
  list,
  actions,
  opening,
}: {
  state: EditorState;
  /** The open sequence this dialog rendered with; a save that keeps it open acts only if nothing opened since. */
  sequence: number;
  catalog: Catalog;
  list: TaskList;
  actions: TaskActions;
  opening: TaskOpening;
}) {
  /** What an action said that shows nothing else in the dialog, which covers the page's notice line. */
  const [said, setSaid] = useState('');
  const say = (action: Promise<string>) => void action.then(setSaid);
  return (
    <ErrorBoundary>
      <TaskDialog
        onChildAdded={() => {
          actions.taskChanged();
          void list.refresh();
        }}
        key={state.task?.id || 'new'}
        task={state.task}
        defaults={state.defaults}
        goalTitle={state.goalTitle}
        kept={state.kept}
        catalog={catalog}
        onClose={opening.closeTaskEditor}
        onKeep={opening.keepDraft}
        onSaveComplete={() => opening.returnAfterSave(state, sequence)}
        onSave={actions.saveTask}
        onSaveMany={actions.addTasks}
        onDelete={actions.deleteTask}
        onComplete={actions.complete}
        onDoToday={(task) => say(actions.doToday(task))}
        onOpen={(id) =>
          void opening.openTask(id, false, [...(state.previous ?? []), ...(state.task ? [state.task.id] : [])])
        }
        onBack={
          state.previous?.length
            ? () => void opening.openTask(state.previous?.at(-1) ?? '', false, state.previous?.slice(0, -1))
            : undefined
        }
        onDuplicate={(task) => say(actions.duplicateTask(task))}
        onCopyLink={(task) => say(actions.copyTaskLink(task))}
        notice={
          said === actions.notice && (
            <Notice actions={actions} onUndo={() => say(actions.undo())} openTask={opening.openTask} />
          )
        }
      />
    </ErrorBoundary>
  );
}

/** The dialogs over the page: notifications, Quick add, the task dialog and the catalog editor. */
function AppDialogs({
  route,
  catalog,
  list,
  actions,
  opening,
  notifications,
  catalogEditor,
}: {
  route: Route;
  catalog: CatalogState;
  list: TaskList;
  actions: TaskActions;
  opening: TaskOpening;
  notifications: { open: boolean; close: () => void };
  catalogEditor: { state: CatalogEditorState | undefined; close: () => void };
}) {
  const { editor, quickAdd } = opening;
  const timeZone = catalog.catalog.timeZone;
  const editing = catalogEditor.state;
  return (
    <>
      {notifications.open && (
        <ErrorBoundary>
          <NotificationsDialog onClose={notifications.close} />
        </ErrorBoundary>
      )}
      {quickAdd && timeZone && (
        <ErrorBoundary>
          <QuickAddSheet
            catalog={catalog.catalog}
            defaults={quickAdd.defaults}
            lost={quickAdd.lost}
            onSave={actions.saveTask}
            onMore={opening.expandQuickAdd}
            onKeep={opening.keepDraft}
            onClose={opening.closeQuickAdd}
          />
        </ErrorBoundary>
      )}
      {editor && timeZone && (
        <EditorDialog
          state={editor}
          sequence={opening.taskOpenSequence.current}
          catalog={catalog.catalog}
          list={list}
          actions={actions}
          opening={opening}
        />
      )}
      {editing && (
        <ErrorBoundary>
          <Suspense
            fallback={
              <p className="loading-state" role="status">
                Opening editor…
              </p>
            }
          >
            <CatalogEditor
              kind={editing.kind}
              item={editing.item}
              catalog={catalog.catalog}
              projectId={route.page === 'project' ? route.id : ''}
              onClose={catalogEditor.close}
              onSaved={catalog.refreshCatalog}
            />
          </Suspense>
        </ErrorBoundary>
      )}
    </>
  );
}

/** The list's own state: Search's query, Upcoming's date, the order and completed tasks, and the view they read. */
function useListState(route: Route, catalog: Catalog) {
  const [search, setSearch] = useState('');
  const [date, setDate] = useState('');
  const accountToday = todayDate(new Date(), catalog.timeZone || undefined);
  const upcomingDate = date || accountToday;
  const [orderBy, setOrderBy] = useListOrder(route);
  const [everyCompleted, setEveryCompleted] = useState(false);
  // The query whose completed matches were asked for: they show for this one search, not in every list.
  const [completedSearch, setCompletedSearch] = useState('');
  const query = route.page === 'search' ? search.trim() : '';
  const includeCompleted = everyCompleted || (query !== '' && query === completedSearch);
  function setIncludeCompleted(show: boolean) {
    setEveryCompleted(show);
    setCompletedSearch('');
  }
  const list = useTaskView(
    route,
    route.page === 'search' ? search : '',
    route.page === 'upcoming' ? upcomingDate : '',
    orderBy,
    includeCompleted,
  );
  return {
    list,
    accountToday,
    workspace: {
      search,
      setSearch,
      date: upcomingDate,
      setDate,
      includeCompleted,
      setIncludeCompleted,
      showCompletedMatches: () => setCompletedSearch(query),
      orderBy,
      setOrderBy,
    },
  };
}

/** The title bar's field shows Search's query only on Search: leaving Search, or the title bar appearing, clears it. */
function useTitlebarSearch(titlebar: boolean, page: Route['page'], setSearch: Setter<string>) {
  const key = `${titlebar}:${page}`;
  const [seenKey, setSeenKey] = useState(key);
  if (key !== seenKey) {
    setSeenKey(key);
    if (titlebar && page !== 'search') setSearch('');
  }
}

/** A task dropped on the sidebar, out of its parent, on an Upcoming day, on an empty section or on a row of the list. */
async function dropTask(actions: TaskActions, timeZone: string, task: Task, target: TaskDrop) {
  if (target.kind === 'category') return actions.dropOnCategory(task.id, target.target, timeZone);
  if (target.kind === 'detach') return actions.detach(task);
  if (target.kind === 'day') return actions.dropOnDay(task, target.date, timeZone);
  if (target.kind === 'section') return actions.dropInSection(task, target.section);
  return actions.dropInList(task, target);
}

/**
 * The main page: the pull indicator, the banners, the route's page and Plan/Focus. Once a newer build serves Tasks the
 * reload prompt stands above them; it takes their place when that build no longer has a route this one calls.
 */
function MainContent({
  phone,
  pull,
  served,
  session,
  reviewRequest,
  page,
}: {
  phone: boolean;
  pull: { offset: number; refreshing: boolean };
  served: Served;
  session: ReturnType<typeof usePlanningSession>;
  reviewRequest: number;
  page: PageProps;
}) {
  const shown = served !== 'gone';
  return (
    <main className={session.planningPage ? 'main-content planning-content' : 'main-content'}>
      {phone && <PullIndicator offset={pull.offset} refreshing={pull.refreshing} />}
      {served !== 'current' && <ReloadPrompt updated />}
      {shown && (
        <Banners
          catalog={page.catalog}
          listError={isListView(page.route.page) && Boolean(page.list.error)}
          actions={page.actions}
          openTask={page.opening.openTask}
        />
      )}
      {shown && <PageContent {...page} />}
      {shown && (session.planningPage || session.focusSession) && (
        <PlanningContent
          route={page.route}
          session={session}
          actions={page.actions}
          reviewRequest={reviewRequest}
          pulls={page.pulls}
          openTask={page.opening.openTask}
        />
      )}
    </main>
  );
}

/** Pull, return and reconnect read the same data. One Retry recovers both parts of a failed list. */
function usePageRefresh(
  route: Route,
  list: TaskList,
  catalog: CatalogState,
  findSession: () => void,
  canPull: boolean,
) {
  const [pulls, setPulls] = useState(0);
  const retry = useEffectEvent(() => {
    if (catalog.catalogError) void catalog.loadCatalog();
  });
  useEffect(() => {
    if (isListView(route.page) && !list.loading && !list.error) retry();
  }, [route.page, list.loading, list.error]);
  async function refresh() {
    setPulls((count) => count + 1);
    await Promise.all([isListView(route.page) ? list.refresh() : undefined, catalog.loadCatalog()]);
  }
  useReturnRefresh(
    () => {
      void refresh();
      findSession();
    },
    {
      failed: Boolean(catalog.catalogError || list.error),
      timeZone: catalog.catalog.timeZone,
      offlineStart: catalog.offlineStart,
    },
  );
  const pull = usePullToRefresh(canPull, refresh);
  return { pull, pulls };
}

export function App() {
  const [route, setRoute] = useState<Route>(readRoute);
  const catalogState = useCatalog();
  const { catalog, loadCatalog } = catalogState;
  const { list, accountToday, workspace } = useListState(route, catalog);
  const [catalogEditor, setCatalogEditor] = useState<CatalogEditorState>();
  const [showSidebar, setShowSidebar] = useState(false);
  const [notifications, setNotifications] = useState(false);
  const phone = usePhone();
  usePushSync(catalog);
  const [reviewRequest, setReviewRequest] = useReviewRequest(route.page);
  const session = usePlanningSession(route);
  const titlebar = useTitlebarOverlay();
  // A newer build may serve Tasks, and this tab's bundle may call routes it no longer has.
  const served = useServed();
  const searchRef = useRef<HTMLInputElement>(null);
  const actions = useTaskActions(route, workspace.orderBy, list, accountToday, catalog);
  const { setSelected, setNotice } = actions;
  const placeCatalogItem = useCatalogWrites(actions, catalogState);
  const opening = useTaskOpening({ route, upcomingDate: workspace.date, catalog, loadCatalog, setNotice });
  const mailLaunches = useLaunches(opening, catalog, setReviewRequest);
  const dialogOpen = Boolean(opening.editor || opening.quickAdd || catalogEditor || notifications);
  const { pull, pulls } = usePageRefresh(
    route,
    list,
    catalogState,
    session.findSession,
    phone && !dialogOpen && !showSidebar,
  );
  useHashChange(() => {
    opening.cancelOpening();
    setRoute(readRoute());
    setSelected(new Set());
    setShowSidebar(false);
    // A notice that offers Undo stays for its time on the next page too; any other belongs to the page left.
    if (!actions.canUndo) setNotice('');
  });
  useTitlebarSearch(titlebar, route.page, workspace.setSearch);
  useKeyboard(opening.addTask, searchRef);
  const editCatalog = (kind: CatalogKind, item?: CatalogItem) => setCatalogEditor({ kind, item });
  return (
    <KitProvider language="en">
      <TaskDragProvider
        onError={actions.setNotice}
        carried={(task) => (actions.selected.has(task.id) && actions.selected.size > 1 ? actions.selected.size : 1)}
        onDrop={(task, target) => dropTask(actions, catalog.timeZone, task, target)}
        onPlace={placeCatalogItem}
      >
        <div className={`app-shell ${showSidebar ? 'sidebar-open' : ''}`}>
          {titlebar && (
            <TitleBar
              search={workspace.search}
              searching={route.page === 'search'}
              onSearch={(text) => {
                workspace.setSearch(text);
                if (route.page !== 'search') window.location.hash = '/search';
              }}
              searchRef={searchRef}
            />
          )}
          <Sidebar
            route={route}
            catalog={catalog}
            onAddTask={() => void opening.addTask()}
            onAddProject={() => editCatalog('project')}
            onEditCatalog={editCatalog}
            onArchive={actions.archiveProject}
            onCatalogSaved={catalogState.refreshCatalog}
            onError={actions.setNotice}
            onNotifications={() => {
              setShowSidebar(false);
              setNotifications(true);
            }}
          />
          <SidebarResize />
          {showSidebar && (
            <button className="sidebar-backdrop" aria-label="Close navigation" onClick={() => setShowSidebar(false)} />
          )}
          <MainContent
            phone={phone}
            pull={pull}
            served={served}
            session={session}
            reviewRequest={reviewRequest}
            page={{
              route,
              catalog: catalogState,
              list,
              actions,
              opening,
              pulls,
              mailLaunches,
              editCatalog,
              workspace: { ...workspace, searchRef, titlebarSearch: titlebar },
            }}
          />
          {phone && (
            <PhoneTabBar
              route={route}
              moreOpen={showSidebar}
              onMore={() => setShowSidebar((current) => !current)}
              onAdd={() => void opening.addTask()}
              showAdd={isListView(route.page) && route.page !== 'completed'}
            />
          )}
          <AppDialogs
            route={route}
            catalog={catalogState}
            list={list}
            actions={actions}
            opening={opening}
            notifications={{ open: notifications, close: () => setNotifications(false) }}
            catalogEditor={{ state: catalogEditor, close: () => setCatalogEditor(undefined) }}
          />
        </div>
      </TaskDragProvider>
    </KitProvider>
  );
}
