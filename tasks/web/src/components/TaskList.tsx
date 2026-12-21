import { useMemo } from 'react';
import { Pencil, Plus } from 'lucide-react';
import type { Section } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import type { Catalog, Task } from '../api';
import { dateLabel, todayDate } from '../dates';
import { groupTasks, type GroupBy } from '../task-groups';
import { TaskTreeRow } from './TaskTreeRow';
import type { TaskMenuActions } from './TaskMenu';
import { TaskDetachZone } from './TaskDrag';

const NO_SECTIONS: Section[] = [];
// ui: lists/group.section-tools
/** A section's own Add task and Edit, beside its heading. */
function SectionTools({
  section,
  onAdd,
  onEdit,
}: {
  section: Section;
  onAdd: (section: Section) => void;
  onEdit: (section: Section) => void;
}) {
  return (
    <>
      <button
        type="button"
        className="icon-button"
        aria-label={`Edit section ${section.title}`}
        title="Edit section"
        onClick={() => onEdit(section)}
      >
        <Pencil size={14} />
      </button>
      <button
        type="button"
        className="icon-button"
        aria-label={`Add task to ${section.title}`}
        title="Add task to this section"
        onClick={() => onAdd(section)}
      >
        <Plus size={16} />
      </button>
    </>
  );
}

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
  sections = NO_SECTIONS,
  onAddToSection,
  onEditSection,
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
  groupBy?: GroupBy;
  menuActions?: TaskMenuActions;
  showCompleted?: boolean;
  orderBy?: string;
  /** The project's sections, in order: each has a heading, with its tools, even while it is empty. */
  sections?: Section[];
  onAddToSection?: (section: Section) => void;
  onEditSection?: (section: Section) => void;
}) {
  const taskIndex = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const today = todayDate(new Date(), catalog.timeZone || undefined);
  const groups = useMemo(() => groupTasks(tasks, groupBy, today, sections), [tasks, groupBy, today, sections]);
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
    if (groupBy === 'section') return sections.find((section) => section.id === key)?.title || 'Tasks';
    if (groupBy === 'today' || key === 'No date') return key;
    const date = new Date(`${key}T12:00:00`);
    return key < today
      ? `Overdue · ${dateLabel(key, today)}`
      : `${dateLabel(key, today)} · ${date.toLocaleDateString(undefined, { weekday: 'long' })}`;
  }
  function tools(key: string) {
    const section = groupBy === 'section' && sections.find((item) => item.id === key);
    return section && onAddToSection && onEditSection ? (
      <SectionTools section={section} onAdd={onAddToSection} onEdit={onEditSection} />
    ) : null;
  }
  return (
    <div className="task-groups">
      {groups.map(([group, items]) => (
        <section key={group}>
          {groupBy !== 'none' && group !== '' && (
            // ui: lists/group.heading
            <header className="task-group-header">
              <h2
                className="task-group-heading"
                data-overdue={
                  group === 'Overdue' || (groupBy === 'date' && group !== 'No date' && group < today) ? '' : undefined
                }
              >
                {heading(group)}
                <span>{items.length}</span>
              </h2>
              {tools(group)}
            </header>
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
