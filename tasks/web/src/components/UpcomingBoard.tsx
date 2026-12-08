import { useMemo } from "react";
import { Plus } from "lucide-react";
import type { Catalog, Task } from "../api";
import { shiftDate, todayDate } from "../dates";
import { TaskTreeRow } from "./TaskTreeRow";
import type { TaskMenuActions } from "./TaskMenu";
import { RowDrops, TaskDayColumn } from "./TaskDrag";
import "./upcoming-board.css";

/**
 * Upcoming as a week board: one column per day from `start`, each with that day's tasks in the view's order.
 * Dragging a task to another column changes only its date (a timed task keeps its clock time); rows keep their
 * menus, quick edit, selection and expandable subtasks, but offer no reordering drop zones here.
 */
export function UpcomingBoard({
  start,
  tasks,
  catalog,
  busyIds,
  selected,
  selecting,
  onSelect,
  onOpen,
  onComplete,
  onAdd,
  menuActions,
  showCompleted,
  orderBy,
}: {
  start: string;
  tasks: Task[];
  catalog: Catalog;
  busyIds: ReadonlySet<string>;
  selected: ReadonlySet<string>;
  selecting: boolean;
  onSelect: (id: string, range?: boolean) => void;
  onOpen: (id: string) => void;
  onComplete: (task: Task) => void;
  /** Add task on this day. */
  onAdd: (date: string) => void;
  menuActions?: TaskMenuActions;
  showCompleted: boolean;
  orderBy: string;
}) {
  const today = todayDate(new Date(), catalog.timeZone || undefined);
  const days = useMemo(
    () => Array.from({ length: 7 }, (_, index) => shiftDate(start, index)),
    [start],
  );
  const byDay = useMemo(() => {
    const result = new Map<string, Task[]>();
    for (const task of tasks) {
      const day = task.dueDate || task.dueDatetime.slice(0, 10);
      result.set(day, [...(result.get(day) ?? []), task]);
    }
    return result;
  }, [tasks]);
  const listedIds = useMemo(
    () => new Set(tasks.map((task) => task.id)),
    [tasks],
  );
  const taskIndex = useMemo(
    () => new Map(tasks.map((task) => [task.id, task])),
    [tasks],
  );
  const row = {
    catalog,
    today,
    busyIds,
    selected,
    selecting,
    onSelect,
    onOpen,
    onComplete,
    menuActions,
  };
  return (
    <RowDrops value={false}>
      <div className="upcoming-board">
        {days.map((day) => {
          const items = byDay.get(day) ?? [];
          const date = new Date(`${day}T12:00:00`);
          const weekday = date.toLocaleDateString(undefined, {
            weekday: "short",
          });
          const label = date.toLocaleDateString(undefined, {
            weekday: "long",
            month: "long",
            day: "numeric",
          });
          return (
            <TaskDayColumn
              key={day}
              date={day}
              label={label}
              className={day === today ? "is-today" : ""}
            >
              <h2 className="board-day-heading">
                <span className="board-weekday">
                  {day === today ? "Today" : weekday}
                </span>
                <span className="board-date">{date.getDate()}</span>
                <span className="board-count">{items.length || ""}</span>
              </h2>
              <ul className="task-list">
                {items.map((task) => (
                  <TaskTreeRow
                    key={task.id}
                    task={task}
                    peers={items}
                    row={row}
                    listedIds={listedIds}
                    showCompleted={showCompleted}
                    orderBy={orderBy}
                    parentTitle={
                      task.parentTitle || taskIndex.get(task.parentId)?.title
                    }
                  />
                ))}
              </ul>
              <button
                type="button"
                className="board-add"
                aria-label={`Add task on ${label}`}
                onClick={() => onAdd(day)}
              >
                <Plus size={15} />
                Add task
              </button>
            </TaskDayColumn>
          );
        })}
      </div>
    </RowDrops>
  );
}
