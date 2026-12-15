import { useMemo } from 'react';
import type { Catalog, Task } from '../api';
import { dateLabel, todayDate } from '../dates';
import { TaskTreeRow } from './TaskTreeRow';
import type { TaskMenuActions } from './TaskMenu';
import { TaskDetachZone } from './TaskDrag';

export function TaskList({
  tasks,
  catalog,
  busyIds,
  selected,
  selecting = selected.size > 0,
  onSelect,
  onOpen,
  onComplete,
  groupBy = 'none',
  menuActions,
  showCompleted = false,
  orderBy = 'sort_order',
}: {
  tasks: Task[];
  catalog: Catalog;
  busyIds: ReadonlySet<string>;
  selected: ReadonlySet<string>;
  /** Selection mode: checkboxes replace completion circles and a click selects. */
  selecting?: boolean;
  onSelect: (id: string, range?: boolean) => void;
  onOpen: (id: string) => void;
  onComplete: (task: Task) => void;
  /** `today`: Today's overdue tasks apart from today's, only while something is overdue. */
  groupBy?: 'none' | 'date' | 'section' | 'today';
  menuActions?: TaskMenuActions;
  showCompleted?: boolean;
  orderBy?: string;
}) {
  const taskIndex = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const today = todayDate(new Date(), catalog.timeZone || undefined);
  const groups = useMemo(() => {
    const result = new Map<string, Task[]>();
    const due = (task: Task) => task.dueDate || task.dueDatetime.slice(0, 10);
    // feature: view.today.overdue
    const late = groupBy === 'today' && tasks.some((task) => due(task) !== '' && due(task) < today);
    for (const task of tasks) {
      const key =
        groupBy === 'date'
          ? due(task) || 'No date'
          : groupBy === 'section'
            ? task.sectionId
            : late
              ? due(task) !== '' && due(task) < today
                ? 'Overdue'
                : 'Today'
              : '';
      result.set(key, [...(result.get(key) ?? []), task]);
    }
    const groups = [...result];
    if (late) groups.sort(([left], [right]) => Number(right === 'Overdue') - Number(left === 'Overdue'));
    if (groupBy === 'date') {
      groups.sort(([left], [right]) => {
        if (left === right) return 0;
        if (left === 'No date') return 1;
        if (right === 'No date') return -1;
        return left.localeCompare(right);
      });
    }
    return groups;
  }, [tasks, groupBy, today]);
  const listedIds = useMemo(() => new Set(tasks.map((task) => task.id)), [tasks]);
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
  function heading(key: string): string {
    if (groupBy === 'section') return catalog.sections.find((section) => section.id === key)?.title || 'Tasks';
    if (groupBy === 'today' || key === 'No date') return key;
    const date = new Date(`${key}T12:00:00`);
    return key < today
      ? `Overdue · ${dateLabel(key, today)}`
      : `${dateLabel(key, today)} · ${date.toLocaleDateString(undefined, { weekday: 'long' })}`;
  }
  return (
    <div className="task-groups">
      {groups.map(([group, items]) => (
        <section key={group}>
          {groupBy !== 'none' && group !== '' && (
            // ui: lists/group.heading
            <h2
              className="task-group-heading"
              data-overdue={
                group === 'Overdue' || (groupBy === 'date' && group !== 'No date' && group < today) ? '' : undefined
              }
            >
              {heading(group)}
              <span>{items.length}</span>
            </h2>
          )}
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
                parentTitle={task.parentTitle || taskIndex.get(task.parentId)?.title}
              />
            ))}
          </ul>
        </section>
      ))}
      <TaskDetachZone />
    </div>
  );
}
