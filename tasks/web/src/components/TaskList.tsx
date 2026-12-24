import { useMemo, useState, type ReactNode } from 'react';
import { Pencil, Plus } from 'lucide-react';
import type { Section } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import type { Catalog, Task } from '../api';
import { dateLabel, LOCALE, todayDate } from '../dates';
import type { RowPlace } from '../task-rows';
import { groupTasks, isOverdueGroup, type GroupBy } from '../task-groups';
import { TaskTreeRow } from './TaskTreeRow';
import type { TaskMenuActions } from './TaskMenu';
import { EmptySectionDropZone, TaskDetachZone } from './TaskDrag';
import type { CatalogDrag } from '../task-drag';
import { CatalogDropZones, useCatalogDrag } from './CatalogDrag';
import { GroupDatePicker } from './GroupDatePicker';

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

// ui: lists/group.reschedule
/** An overdue group's Reschedule: one date for all of its open tasks, at once and with one Undo. */
function RescheduleOverdue({
  tasks,
  timeZone,
  busyIds,
  onReschedule,
}: {
  tasks: Task[];
  timeZone: string;
  busyIds: ReadonlySet<string>;
  onReschedule: (ids: string[], date: string) => Promise<void>;
}) {
  const [anchor, setAnchor] = useState<HTMLElement>();
  const ids = tasks.filter((task) => !task.completed).map((task) => task.id);
  const busy = ids.some((id) => busyIds.has(id));
  if (!ids.length) return null;
  return (
    <>
      <button
        type="button"
        className="text-button"
        aria-haspopup="dialog"
        aria-expanded={Boolean(anchor)}
        aria-label={`Reschedule ${ids.length} overdue ${ids.length === 1 ? 'task' : 'tasks'}`}
        disabled={busy}
        onClick={(event) => setAnchor(event.currentTarget)}
      >
        Reschedule
      </button>
      {anchor && (
        <GroupDatePicker
          anchor={anchor}
          timeZone={timeZone}
          busy={busy}
          onChoose={(date) => onReschedule(ids, date)}
          onClose={() => setAnchor(undefined)}
        />
      )}
    </>
  );
}

interface GroupProps {
  title: string;
  count: number;
  overdue?: boolean;
  tools: ReactNode;
  children: ReactNode;
}

// ui: lists/group.heading
function GroupHeading({
  title,
  count,
  overdue,
  tools,
  handle,
}: Omit<GroupProps, 'children'> & { handle?: ReturnType<typeof useCatalogDrag>['handle'] }) {
  return (
    <header className="task-group-header">
      {/* dnd-kit would make a handle without a role a button. */}
      <h2 role={handle && 'heading'} {...handle} className="task-group-heading" data-overdue={overdue ? '' : undefined}>
        {title}
        <span>{count}</span>
      </h2>
      {tools}
    </header>
  );
}

// ui: lists/group.reorder
/** A project's section, which its heading drags among the project's other sections. */
function SectionGroup({ drag, children, ...heading }: GroupProps & { drag: CatalogDrag }) {
  const { ref, handle, isDragSource } = useCatalogDrag(drag);
  return (
    <section ref={ref} className={`section-group${isDragSource ? ' is-dragging' : ''}`}>
      <CatalogDropZones drag={drag} />
      <GroupHeading {...heading} handle={handle} />
      {children}
    </section>
  );
}

export function TaskList({
  tasks,
  catalog,
  place,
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
  onReschedule,
}: {
  tasks: Task[];
  catalog: Catalog;
  /** The page the list is on: its rows leave out what its heading says. */
  place?: RowPlace;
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
  /** Moves an overdue group's tasks to one date ("" clears it). */
  onReschedule?: (ids: string[], date: string) => Promise<void>;
}) {
  const taskIndex = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const today = todayDate(new Date(), catalog.timeZone || undefined);
  const groups = useMemo(() => groupTasks(tasks, groupBy, today, sections), [tasks, groupBy, today, sections]);
  const listedIds = useMemo(() => new Set(tasks.map((task) => task.id)), [tasks]);
  const row = {
    catalog,
    today,
    place,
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
      : `${dateLabel(key, today)} · ${date.toLocaleDateString(LOCALE, { weekday: 'long' })}`;
  }
  function tools(key: string, items: Task[]) {
    if (onReschedule && isOverdueGroup(key, groupBy, today))
      return (
        <RescheduleOverdue tasks={items} timeZone={catalog.timeZone} busyIds={busyIds} onReschedule={onReschedule} />
      );
    const section = groupBy === 'section' && sections.find((item) => item.id === key);
    return section && onAddToSection && onEditSection ? (
      <SectionTools section={section} onAdd={onAddToSection} onEdit={onEditSection} />
    ) : null;
  }
  const taskRow = (task: Task, peers: Task[]) => (
    <TaskTreeRow
      key={task.id}
      task={task}
      peers={peers}
      row={row}
      listedIds={listedIds}
      showCompleted={showCompleted}
      orderBy={orderBy}
      parentTitle={task.parentTitle || taskIndex.get(task.parentId)?.title}
    />
  );
  return (
    <div className="task-groups">
      {groups.map(([group, items]) => {
        const head = {
          title: heading(group),
          count: items.length,
          overdue: isOverdueGroup(group, groupBy, today),
          tools: tools(group, items),
        };
        const rows = <ul className="task-list">{items.map((task) => taskRow(task, items))}</ul>;
        const section = groupBy === 'section' && sections.find((item) => item.id === group);
        return section ? (
          <SectionGroup key={group} drag={{ kind: 'section', item: section, siblings: sections }} {...head}>
            {items.length ? rows : <EmptySectionDropZone section={section} />}
          </SectionGroup>
        ) : (
          <section key={group}>
            {groupBy !== 'none' && group !== '' && <GroupHeading {...head} />}
            {rows}
          </section>
        );
      })}
      <TaskDetachZone />
    </div>
  );
}
