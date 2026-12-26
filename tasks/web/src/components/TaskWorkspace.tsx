import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type Dispatch,
  type SetStateAction,
  type RefObject,
} from 'react';
import {
  ArchiveRestore,
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  SquareCheck,
} from 'lucide-react';
import { MenuButton, type MenuItem } from '@ziyixi/ui-kit';
import type { Catalog, CatalogItem, CatalogKind, TaskDraft } from '../api';
import { archivedBy } from '../archived';
import { LOCALE, shiftDate, todayDate } from '../dates';
import { onBoardDay } from '../task-draft';
import { SORT_ORDERS } from '../list-order';
import type { Route } from '../routes';
import { completedMatchesLabel } from '../task-rows';
import type { useTaskView } from '../useTaskView';
import type { useTaskActions } from '../useTaskActions';
import { TaskList } from './TaskList';
import { CompletedHistory } from './CompletedHistory';
import { TaskSelectionBar } from './TaskSelectionBar';
import { UpcomingBoard } from './UpcomingBoard';
import { rememberUpcomingLayout, upcomingLayout, type UpcomingLayout } from '../upcoming-layout';

const SEARCH_HINT = 'Search the title, description, project and labels.';

interface Props {
  title: string;
  route: Route;
  catalog: Catalog;
  catalogLoading: boolean;
  list: ReturnType<typeof useTaskView>;
  actions: ReturnType<typeof useTaskActions>;
  search: string;
  setSearch: Dispatch<SetStateAction<string>>;
  searchRef: RefObject<HTMLInputElement | null>;
  /** The title bar holds the search field (Window Controls Overlay), so Search shows none of its own. */
  titlebarSearch: boolean;
  date: string;
  setDate: Dispatch<SetStateAction<string>>;
  includeCompleted: boolean;
  setIncludeCompleted: (show: boolean) => void;
  /** Shows the completed tasks this search found, for this search only. */
  showCompletedMatches: () => void;
  orderBy: string;
  setOrderBy: (orderBy: string) => void;
  addTask: () => void;
  /** Add task in one place of the page: a day of Upcoming's board or a project's section. */
  addTaskIn: (defaults: Partial<TaskDraft>) => void;
  openTask: (id: string) => Promise<void>;
  editCatalog: (kind: CatalogKind, item?: CatalogItem) => void;
}
type Project = Catalog['projects'][number];
type Selection = ReturnType<typeof useSelection>;

/**
 * Selection mode: the Select button, or any selected task (menu, Ctrl/Cmd/Shift-click). A new view leaves it, and a
 * Shift-click range never starts from a row of an earlier view. Escape leaves it unless a field, dialog or popup
 * takes the key first.
 */
function useSelection(route: Route, actions: Props['actions']) {
  const { selected, setSelected } = actions;
  const [selectMode, setSelectMode] = useState(false);
  const selecting = selectMode || selected.size > 0;
  const view = useRef<HTMLDivElement>(null);
  // The last clicked row, with the visit of the view it was clicked in; each new view is a new visit.
  const anchor = useRef({ visit: -1, id: '' });
  const viewKey = `${route.page}:${route.id || ''}`;
  const [visit, setVisit] = useState({ viewKey, count: 0 });
  if (visit.viewKey !== viewKey) {
    setVisit({ viewKey, count: visit.count + 1 });
    setSelectMode(false);
  }
  /** The rows the view shows, in order: top-level tasks and the children of expanded branches. */
  function visibleIds() {
    const rows = view.current?.querySelectorAll<HTMLElement>('.task-row[data-task-id]');
    return [...new Set([...(rows ?? [])].map((row) => row.dataset.taskId!))];
  }
  /** A click toggles one task; a Shift-click adds every row between the last clicked one and this one. */
  function select(id: string, range = false) {
    const from = anchor.current.visit === visit.count ? anchor.current.id : '';
    anchor.current = { visit: visit.count, id };
    if (range && from && from !== id) {
      const ids = visibleIds();
      const [start, end] = [ids.indexOf(from), ids.indexOf(id)].sort((a, b) => a - b);
      if (start! >= 0) {
        setSelected((current) => new Set([...current, ...ids.slice(start, end! + 1)]));
        return;
      }
    }
    setSelected((current) =>
      current.has(id) ? new Set([...current].filter((item) => item !== id)) : new Set([...current, id]),
    );
  }
  function stopSelecting() {
    setSelectMode(false);
    setSelected(new Set());
    anchor.current = { visit: -1, id: '' };
  }
  useEffect(() => {
    if (!selecting) return;
    function keyboard(event: KeyboardEvent) {
      // Escape leaves selection mode unless a field, dialog or popup takes it first.
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement ||
        event.target instanceof HTMLSelectElement ||
        document.querySelector('dialog[open], [data-open]')
      )
        return;
      setSelectMode(false);
      setSelected(new Set());
      anchor.current = { visit: -1, id: '' };
    }
    window.addEventListener('keydown', keyboard);
    return () => window.removeEventListener('keydown', keyboard);
  }, [selecting, setSelected]);
  return { selecting, view, visibleIds, select, stopSelecting, startSelecting: () => setSelectMode(true) };
}

/** Upcoming's seven days from `start`: "Dec 14 – 20", or "Dec 29 – Jan 4" across a month (Mac weekRange). */
function weekRange(start: string): string {
  const end = shiftDate(start, 6);
  const day = (value: string, month: boolean) =>
    new Date(`${value}T12:00:00`).toLocaleDateString(
      'en-US',
      month ? { month: 'short', day: 'numeric' } : { day: 'numeric' },
    );
  return `${day(start, true)} – ${day(end, start.slice(0, 7) !== end.slice(0, 7))}`;
}

// ui: lists/header.subtitle
/**
 * Under the title: the day (Today) or the week (Upcoming) and how many open tasks the list holds: "100+ tasks" while
 * more can be loaded, and no count when none could be read.
 */
function ViewSubtitle({ props, archived }: { props: Props; archived: Project | undefined }) {
  const { route, catalog, list, date } = props;
  if (archived)
    return (
      <p className="view-subtitle">
        {archived.id === route.id ? 'Archived project' : `Archived with ${archived.title}`}
      </p>
    );
  if (route.page === 'search' || route.page === 'completed') return null;
  if (list.loading && !list.tasks.length) return null;
  const open = list.tasks.filter((task) => !task.completed).length;
  let count = open === 1 && !list.nextPage ? '1 task' : `${open}${list.nextPage ? '+' : ''} tasks`;
  if (list.error && !list.tasks.length) count = '';
  const today = todayDate(new Date(), catalog.timeZone || undefined);
  let lead = '';
  if (route.page === 'today')
    lead = new Date(`${today}T12:00:00`).toLocaleDateString('en-US', {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
    });
  if (route.page === 'upcoming') lead = weekRange(date || today);
  const text = [lead, count].filter(Boolean).join(' · ');
  return text ? <p className="view-subtitle">{text}</p> : null;
}

// ui: lists/header.display
/** Display: one menu holding Show completed tasks and Sort by (the Mac's Display panel). */
function DisplayMenu({ props, listPage }: { props: Props; listPage: boolean }) {
  const { includeCompleted, setIncludeCompleted, orderBy, setOrderBy } = props;
  const items: MenuItem[] = [
    ...(listPage
      ? [
          // feature: view.include-completed
          {
            label: 'Show completed tasks',
            checked: includeCompleted,
            onSelect: () => setIncludeCompleted(!includeCompleted),
          },
          { separator: true } as const,
        ]
      : []),
    // feature: view.sort
    { caption: 'Sort by' },
    ...SORT_ORDERS.map((order) => ({
      label: order.label,
      checked: orderBy === order.value,
      onSelect: () => setOrderBy(order.value),
    })),
  ];
  // surface: view.display
  return <MenuButton label="Display" size="s" align="end" items={items} />;
}

/** A project's Edit project and new Section buttons; Unarchive in place of Section while it takes no tasks. */
function ProjectTools({
  props,
  project,
  archived,
}: {
  props: Props;
  project: Project | undefined;
  archived: Project | undefined;
}) {
  const { catalogLoading, editCatalog, actions } = props;
  return (
    <>
      <button
        className="icon-button"
        aria-label="Edit project"
        disabled={catalogLoading || !project}
        onClick={() => editCatalog('project', project)}
      >
        <Pencil size={17} />
      </button>
      {archived ? (
        <button className="text-button" onClick={() => void actions.archiveProject(archived)}>
          <ArchiveRestore size={15} />
          {archived === project ? 'Unarchive' : `Unarchive ${archived.title}`}
        </button>
      ) : (
        <button className="text-button" onClick={() => editCatalog('section')}>
          <Plus size={15} />
          Section
        </button>
      )}
    </>
  );
}

// ui: lists/header.refresh
/** The view's title and its tools: Display, Select, project editing and Refresh (the Mac's order). */
function ViewHeader({
  props,
  project,
  archived,
  selecting,
  onToggleSelect,
}: {
  props: Props;
  project: Project | undefined;
  /** The archived project that keeps this one out of sight. */
  archived: Project | undefined;
  selecting: boolean;
  onToggleSelect: () => void;
}) {
  const { title, route, list } = props;
  const listPage = route.page !== 'completed';
  return (
    <header className="view-header">
      <div>
        <h1>{title}</h1>
        <ViewSubtitle props={props} archived={archived} />
      </div>
      <div className="view-tools">
        <DisplayMenu props={props} listPage={listPage} />
        {listPage && (
          <button
            type="button"
            className="icon-button selection-toggle"
            aria-label="Select tasks"
            aria-pressed={selecting}
            title="Select tasks"
            onClick={onToggleSelect}
          >
            <SquareCheck size={17} />
          </button>
        )}
        {route.page === 'project' && <ProjectTools props={props} project={project} archived={archived} />}
        <button
          className="icon-button view-refresh"
          aria-label="Refresh tasks"
          disabled={list.loading}
          onClick={() => void list.read()}
        >
          <RefreshCw size={17} className={list.loading ? 'spinning' : ''} />
        </button>
      </div>
    </header>
  );
}

// ui: lists/upcoming.switcher
/** Upcoming's month, its list or board layout, and the previous, current and next week. */
function WeekSwitcher({
  date,
  setDate,
  timeZone,
  layout,
  onLayout,
}: {
  date: string;
  setDate: Props['setDate'];
  timeZone: string;
  layout: UpcomingLayout;
  onLayout: (layout: UpcomingLayout) => void;
}) {
  return (
    <div className="week-switcher">
      <span>
        <CalendarDays size={16} />
        {new Date(`${date}T12:00:00`).toLocaleDateString(LOCALE, {
          month: 'long',
          year: 'numeric',
        })}
      </span>
      <span className="upcoming-layout" role="group" aria-label="Upcoming layout">
        {(['list', 'board'] as const).map((choice) => (
          <button key={choice} type="button" aria-pressed={layout === choice} onClick={() => onLayout(choice)}>
            {choice === 'list' ? 'List' : 'Board'}
          </button>
        ))}
      </span>
      <button
        className="icon-button"
        aria-label="Previous week"
        onClick={() => setDate((current) => shiftDate(current || date, -7))}
      >
        <ChevronLeft size={17} />
      </button>
      <button className="text-button" onClick={() => setDate(todayDate(new Date(), timeZone || undefined))}>
        Today
      </button>
      <button
        className="icon-button"
        aria-label="Next week"
        onClick={() => setDate((current) => shiftDate(current || date, 7))}
      >
        <ChevronRight size={17} />
      </button>
    </div>
  );
}

/** The list's read error with Retry, and the loading line while nothing is shown yet. */
function ListStatus({ list, catalogLoading }: { list: Props['list']; catalogLoading: boolean }) {
  return (
    <>
      {list.error && (
        <p role="alert" className="error-message">
          {list.error}
          <button className="text-button" onClick={() => void list.read()}>
            Retry
          </button>
        </p>
      )}
      {(catalogLoading || (list.loading && !list.tasks.length)) && (
        <p className="loading-state" role="status">
          <LoaderCircle size={17} className="spinning" />
          Loading tasks…
        </p>
      )}
    </>
  );
}

function groupFor(page: Route['page']) {
  if (page === 'upcoming') return 'date';
  if (page === 'today') return 'today';
  return page === 'project' ? 'section' : 'none';
}

/** Upcoming's board, or the list every other view (and Upcoming's list layout) shows. */
function ViewTasks({
  props,
  board,
  archived,
  selection,
}: {
  props: Props;
  board: boolean;
  archived: boolean;
  selection: Selection;
}) {
  const { route, catalog, list, actions, includeCompleted, orderBy, date, openTask } = props;
  const { busyIds, selected, complete } = actions;
  const sections = useMemo(
    () => (route.page === 'project' ? catalog.sections.filter((section) => section.projectId === route.id) : []),
    [catalog.sections, route.page, route.id],
  );
  const shared = {
    tasks: list.tasks,
    catalog,
    busyIds,
    selected,
    selecting: selection.selecting,
    onSelect: selection.select,
    onOpen: (id: string) => void openTask(id),
    onComplete: (task: Parameters<typeof complete>[0]) => void complete(task),
    menuActions: actions,
    orderBy,
  };
  if (board)
    return (
      <UpcomingBoard
        key={date}
        start={date}
        onAdd={(day) => props.addTaskIn(onBoardDay(day))}
        showCompleted={includeCompleted}
        {...shared}
      />
    );
  return (
    <TaskList
      key={`${route.page}:${route.id || ''}:${route.page === 'upcoming' ? date : ''}`}
      place={route}
      showCompleted={includeCompleted || route.page === 'completed'}
      groupBy={groupFor(route.page)}
      sections={sections}
      {...(!archived && {
        onAddToSection: (section) => props.addTaskIn({ projectId: section.projectId, sectionId: section.id }),
        onEditSection: (section) => props.editCatalog('section', section),
      })}
      onReschedule={(ids, dueDate) => actions.rescheduleOverdue(ids, dueDate, catalog.timeZone)}
      {...shared}
    />
  );
}

/** What an empty view says and offers: a search with only completed matches, or none; most views invite a new task. */
function EmptyState({ props, archived }: { props: Props; archived: boolean }) {
  const { route, search, list, showCompletedMatches } = props;
  const matches = list.completedMatches;
  let heading = route.page === 'today' ? 'Nothing scheduled for today' : 'No tasks here';
  let hint = archived ? 'Unarchive the project to add tasks.' : 'Add a task when you have something to capture.';
  if (route.page === 'completed') {
    heading = 'No completed tasks';
    hint = 'Completed repeating tasks are in the completion history below.';
  }
  if (route.page === 'search') {
    const query = Boolean(search.trim());
    heading = query ? 'No matching tasks' : 'Find a task';
    if (matches) heading = 'No open task matches';
    hint = query ? 'Try other words from the task, its project or its labels.' : SEARCH_HINT;
  }
  return (
    <div className="empty-state">
      <Check size={26} />
      <h2>{heading}</h2>
      {matches ? (
        // feature: search.completed-matches
        // ui: lists/empty.completed
        <button type="button" className="text-button" onClick={showCompletedMatches}>
          {completedMatchesLabel(matches)}
        </button>
      ) : (
        <p>{hint}</p>
      )}
    </div>
  );
}

/** Nothing to show: no tasks once read, and no project's sections, each of which has its own Add task. */
function isEmpty({ route, catalog, catalogLoading, list }: Props) {
  if (list.loading || list.error || catalogLoading || list.tasks.length) return false;
  return route.page !== 'project' || !catalog.sections.some((item) => item.projectId === route.id && !item.archived);
}

// feature: task.add
// feature: task.drag.detach
export function TaskWorkspace(props: Props) {
  const { route, catalog, catalogLoading, list, actions, search, date, addTask, openTask } = props;
  const { batch, busyIds, selected, setSelected } = actions;
  const [historyVisible, setHistoryVisible] = useState(false);
  const [layout, setLayout] = useState<UpcomingLayout>(upcomingLayout);
  const board = route.page === 'upcoming' && layout === 'board';
  function chooseLayout(next: UpcomingLayout) {
    rememberUpcomingLayout(next);
    setLayout(next);
  }
  const project = catalog.projects.find((item) => item.id === route.id);
  const archived = route.page === 'project' ? archivedBy(catalog.projects, route.id) : undefined;
  const selection = useSelection(route, actions);
  const { selecting, view, visibleIds, stopSelecting } = selection;
  const empty = !board && isEmpty(props);
  return (
    <div className={`list-view${board ? ' is-board' : ''}`} ref={view}>
      <ViewHeader
        props={props}
        project={project}
        archived={archived}
        selecting={selecting}
        onToggleSelect={() => (selecting ? stopSelecting() : selection.startSelecting())}
      />
      {route.page === 'search' && !props.titlebarSearch && (
        <div className="search-box">
          <Search size={19} />
          <SearchField
            fieldRef={props.searchRef}
            value={search}
            onChange={(event) => props.setSearch(event.target.value)}
            placeholder="Search tasks"
            aria-label="Search tasks"
          />
          <kbd>/</kbd>
        </div>
      )}
      {route.page === 'upcoming' && (
        <WeekSwitcher
          date={date}
          setDate={props.setDate}
          timeZone={catalog.timeZone}
          layout={layout}
          onLayout={chooseLayout}
        />
      )}
      {selecting && (
        <TaskSelectionBar
          count={selected.size}
          catalog={catalog}
          busy={busyIds.size > 0}
          onBatch={(action, value, sectionId) => batch(action, value, catalog.timeZone, sectionId)}
          onSelectAll={() => setSelected(new Set(visibleIds()))}
          onDone={stopSelecting}
        />
      )}
      <ListStatus list={list} catalogLoading={catalogLoading} />
      <ViewTasks props={props} board={board} archived={Boolean(archived)} selection={selection} />
      {empty && <EmptyState props={props} archived={Boolean(archived)} />}
      {route.page !== 'completed' && !board && !archived && (
        <button className="list-add" onClick={addTask}>
          <Plus size={18} />
          Add task
        </button>
      )}
      {list.nextPage && (
        <button
          className="secondary-button load-more"
          disabled={list.loading}
          onClick={() => void list.read(list.nextPage)}
        >
          {list.loading ? 'Loading…' : 'Load more tasks'}
        </button>
      )}
      {route.page === 'completed' && (
        <>
          <button className="text-button history-toggle" onClick={() => setHistoryVisible((current) => !current)}>
            {historyVisible ? 'Hide' : 'Show'} completion history
          </button>
          {historyVisible && <CompletedHistory timeZone={catalog.timeZone} onOpen={(id) => void openTask(id)} />}
        </>
      )}
    </div>
  );
}

/** The search page's field, which takes focus as it appears, as autoFocus would. */
function SearchField({
  fieldRef,
  ...props
}: ComponentProps<'input'> & { fieldRef: RefObject<HTMLInputElement | null> }) {
  useEffect(() => fieldRef.current?.focus(), [fieldRef]);
  return <input ref={fieldRef} {...props} />;
}
