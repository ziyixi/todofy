import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
  type RefObject,
} from "react";
import {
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
} from "lucide-react";
import type { Catalog, CatalogItem, CatalogKind } from "../api";
import { shiftDate, todayDate } from "../dates";
import type { Route } from "../routes";
import type { useTaskView } from "../useTaskView";
import type { useTaskActions } from "../useTaskActions";
import { TaskList } from "./TaskList";
import { CompletedHistory } from "./CompletedHistory";
import { TaskSelectionBar } from "./TaskSelectionBar";
import { UpcomingBoard } from "./UpcomingBoard";
import {
  rememberUpcomingLayout,
  upcomingLayout,
  type UpcomingLayout,
} from "../upcoming-layout";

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
  setIncludeCompleted: Dispatch<SetStateAction<boolean>>;
  orderBy: string;
  setOrderBy: Dispatch<SetStateAction<string>>;
  addTask: () => void;
  /** Add task on one day of Upcoming's board. */
  addTaskOn: (date: string) => void;
  openTask: (id: string) => Promise<void>;
  editCatalog: (kind: CatalogKind, item?: CatalogItem) => void;
}
export function TaskWorkspace({
  title,
  route,
  catalog,
  catalogLoading,
  list,
  actions,
  search,
  setSearch,
  searchRef,
  titlebarSearch,
  date,
  setDate,
  includeCompleted,
  setIncludeCompleted,
  orderBy,
  setOrderBy,
  addTask,
  addTaskOn,
  openTask,
  editCatalog,
}: Props) {
  const { batch, busyIds, selected, setSelected, complete } = actions;
  const [historyVisible, setHistoryVisible] = useState(false);
  const [layout, setLayout] = useState<UpcomingLayout>(upcomingLayout);
  const board = route.page === "upcoming" && layout === "board";
  function chooseLayout(next: UpcomingLayout) {
    rememberUpcomingLayout(next);
    setLayout(next);
  }
  const project = catalog.projects.find((item) => item.id === route.id);
  // Selection mode: the Select button, or any selected task (menu, Ctrl/Cmd/Shift-click). A new view leaves it.
  const [selectMode, setSelectMode] = useState(false);
  const selecting = selectMode || selected.size > 0;
  const view = useRef<HTMLDivElement>(null);
  const anchor = useRef("");
  const [viewKey, setViewKey] = useState(`${route.page}:${route.id || ""}`);
  if (viewKey !== `${route.page}:${route.id || ""}`) {
    setViewKey(`${route.page}:${route.id || ""}`);
    setSelectMode(false);
    anchor.current = "";
  }
  /** The rows the view shows, in order: top-level tasks and the children of expanded branches. */
  function visibleIds() {
    const rows = view.current?.querySelectorAll<HTMLElement>(
      ".task-row[data-task-id]",
    );
    return [...new Set([...(rows ?? [])].map((row) => row.dataset.taskId!))];
  }
  /** A click toggles one task; a Shift-click adds every row between the last clicked one and this one. */
  function select(id: string, range = false) {
    const from = anchor.current;
    anchor.current = id;
    if (range && from && from !== id) {
      const ids = visibleIds();
      const [start, end] = [ids.indexOf(from), ids.indexOf(id)].sort(
        (a, b) => a - b,
      );
      if (start! >= 0) {
        setSelected(
          (current) => new Set([...current, ...ids.slice(start, end! + 1)]),
        );
        return;
      }
    }
    setSelected((current) =>
      current.has(id)
        ? new Set([...current].filter((item) => item !== id))
        : new Set([...current, id]),
    );
  }
  function stopSelecting() {
    setSelectMode(false);
    setSelected(new Set());
    anchor.current = "";
  }
  useEffect(() => {
    if (!selecting) return;
    function keyboard(event: KeyboardEvent) {
      // Escape leaves selection mode unless a field, dialog or popup takes it first.
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement ||
        event.target instanceof HTMLSelectElement ||
        document.querySelector("dialog[open], [data-open]")
      )
        return;
      setSelectMode(false);
      setSelected(new Set());
      anchor.current = "";
    }
    window.addEventListener("keydown", keyboard);
    return () => window.removeEventListener("keydown", keyboard);
  }, [selecting, setSelected]);
  return (
    <div className={`list-view${board ? " is-board" : ""}`} ref={view}>
      <header className="view-header">
        <div>
          <h1>{title}</h1>
          {route.page === "today" && (
            <p className="view-subtitle">
              {new Date().toLocaleDateString(undefined, {
                timeZone: catalog.timeZone || undefined,
                weekday: "long",
                month: "long",
                day: "numeric",
              })}
            </p>
          )}
          {route.page === "project" && project?.archived && (
            <p className="view-subtitle">Archived project</p>
          )}
        </div>
        <div className="view-tools">
          {route.page !== "completed" && (
            <label className="completed-toggle">
              <input
                type="checkbox"
                checked={includeCompleted}
                onChange={(event) => setIncludeCompleted(event.target.checked)}
              />
              Completed
            </label>
          )}
          {route.page !== "completed" && (
            <button
              type="button"
              className="icon-button selection-toggle"
              aria-label="Select tasks"
              aria-pressed={selecting}
              title="Select tasks"
              onClick={() =>
                selecting ? stopSelecting() : setSelectMode(true)
              }
            >
              <SquareCheck size={17} />
            </button>
          )}
          <select
            className="sort-select"
            aria-label="Sort tasks"
            value={orderBy}
            onChange={(event) => setOrderBy(event.target.value)}
          >
            <option value="sort_order">Custom order</option>
            <option value="title">Name</option>
            <option value="priority">Priority</option>
            <option value="due_date">Date</option>
          </select>
          {route.page === "project" && (
            <>
              <button
                className="icon-button"
                aria-label="Edit project"
                disabled={catalogLoading || !project}
                onClick={() => editCatalog("project", project)}
              >
                <Pencil size={17} />
              </button>
              <button
                className="text-button"
                onClick={() => editCatalog("section")}
              >
                <Plus size={15} />
                Section
              </button>
            </>
          )}
          <button
            className="icon-button view-refresh"
            aria-label="Refresh tasks"
            disabled={list.loading}
            onClick={() => void list.read()}
          >
            <RefreshCw size={17} className={list.loading ? "spinning" : ""} />
          </button>
        </div>
      </header>
      {route.page === "search" && !titlebarSearch && (
        <div className="search-box">
          <Search size={19} />
          <input
            ref={searchRef}
            autoFocus
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search tasks"
            aria-label="Search tasks"
          />
          <kbd>/</kbd>
        </div>
      )}
      {route.page === "upcoming" && (
        <div className="week-switcher">
          <span>
            <CalendarDays size={16} />
            {new Date(`${date}T12:00:00`).toLocaleDateString(undefined, {
              month: "long",
              year: "numeric",
            })}
          </span>
          <span
            className="upcoming-layout"
            role="group"
            aria-label="Upcoming layout"
          >
            {(["list", "board"] as const).map((choice) => (
              <button
                key={choice}
                type="button"
                aria-pressed={layout === choice}
                onClick={() => chooseLayout(choice)}
              >
                {choice === "list" ? "List" : "Board"}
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
          <button
            className="text-button"
            onClick={() =>
              setDate(todayDate(new Date(), catalog.timeZone || undefined))
            }
          >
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
      )}
      {selecting && (
        <TaskSelectionBar
          count={selected.size}
          catalog={catalog}
          busy={busyIds.size > 0}
          onBatch={(action, value) => batch(action, value, catalog.timeZone)}
          onSelectAll={() => setSelected(new Set(visibleIds()))}
          onDone={stopSelecting}
        />
      )}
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
      {board ? (
        <UpcomingBoard
          key={date}
          start={date}
          tasks={list.tasks}
          catalog={catalog}
          busyIds={busyIds}
          selected={selected}
          selecting={selecting}
          onSelect={select}
          onOpen={(id) => void openTask(id)}
          onComplete={(task) => void complete(task)}
          onAdd={addTaskOn}
          menuActions={actions}
          showCompleted={includeCompleted}
          orderBy={orderBy}
        />
      ) : (
        <TaskList
          key={`${route.page}:${route.id || ""}:${route.page === "upcoming" ? date : ""}`}
          showCompleted={includeCompleted || route.page === "completed"}
          orderBy={orderBy}
          menuActions={actions}
          tasks={list.tasks}
          catalog={catalog}
          busyIds={busyIds}
          selected={selected}
          selecting={selecting}
          onSelect={select}
          onOpen={(id) => void openTask(id)}
          onComplete={(task) => void complete(task)}
          groupBy={
            route.page === "upcoming"
              ? "date"
              : route.page === "project"
                ? "section"
                : "none"
          }
        />
      )}
      {!board &&
        !list.loading &&
        !list.error &&
        !catalogLoading &&
        !list.tasks.length && (
          <div className="empty-state">
            <Check size={26} />
            <h2>
              {route.page === "search"
                ? search.trim()
                  ? "No matching tasks"
                  : "Find a task"
                : route.page === "today"
                  ? "Nothing scheduled for today"
                  : "No tasks here"}
            </h2>
            <p>
              {route.page === "search"
                ? search.trim()
                  ? "Try a different title or description."
                  : "Search by title or description."
                : "Add a task when you have something to capture."}
            </p>
          </div>
        )}
      {route.page !== "completed" && !board && (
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
          {list.loading ? "Loading…" : "Load more tasks"}
        </button>
      )}
      {route.page === "project" &&
        catalog.sections
          .filter((section) => section.projectId === route.id)
          .map((section) => (
            <button
              className="section-edit"
              key={section.id}
              onClick={() => editCatalog("section", section)}
            >
              Edit section: {section.title}
            </button>
          ))}
      {route.page === "completed" && (
        <>
          <button
            className="text-button history-toggle"
            onClick={() => setHistoryVisible((current) => !current)}
          >
            {historyVisible ? "Hide" : "Show"} completion history
          </button>
          {historyVisible && (
            <CompletedHistory onOpen={(id) => void openTask(id)} />
          )}
        </>
      )}
    </div>
  );
}
