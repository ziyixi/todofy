import { Fragment, useState, type ReactNode } from 'react';
import { Menu } from '@base-ui/react/menu';
import { Tooltip } from '@base-ui/react/tooltip';
import {
  Ban,
  CalendarArrowUp,
  CalendarRange,
  Check,
  Copy,
  Ellipsis,
  ExternalLink,
  Flag,
  FolderInput,
  Hash,
  Link,
  Pencil,
  Sofa,
  SquareCheck,
  Sun,
  Sunrise,
  Timer,
  Trash2,
} from 'lucide-react';
import type { Catalog, Task } from '../api';
import { describeError } from '../api';
import { dateLabel, shiftDate, todayDate } from '../dates';
import { TASK_MENU_DATES, TASK_MENU_ITEMS, type TaskMenuDate, type TaskMenuItem } from '../ui-spec';
import { typedSchedule, type TypedSchedule } from '../task-date-actions';
import { isSchedulable } from '../task-planning';
import type { useTaskActions } from '../useTaskActions';
import { ProjectPicker } from './ProjectPicker';
import { SchedulePicker } from './SchedulePicker';
import './task-menus.css';

export type TaskMenuProperty = 'date' | 'deadline' | 'move';
export type TaskMenuActions = Pick<
  ReturnType<typeof useTaskActions>,
  | 'complete'
  | 'doToday'
  | 'setPriority'
  | 'scheduleTask'
  | 'saveTypedSchedule'
  | 'setDeadline'
  | 'moveTask'
  | 'duplicateTask'
  | 'copyTaskLink'
  | 'deleteTask'
  | 'setNotice'
  | 'childAdded'
  | 'saveTask'
>;

function TaskMenuIcon({
  label,
  children,
  className = 'task-menu-icon',
  disabled,
  onClick,
}: {
  label: string;
  children: ReactNode;
  className?: string;
  disabled: boolean;
  onClick: Menu.Item.Props['onClick'];
}) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        delay={250}
        render={
          <Menu.Item className={className} disabled={disabled} aria-label={label} label={label} onClick={onClick} />
        }
      >
        {children}
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Positioner className="task-shortcut-tooltip-positioner" side="top" sideOffset={6}>
          <Tooltip.Popup role="tooltip" className="task-shortcut-tooltip">
            {label}
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

type Run = (operation: Promise<unknown>) => void;

const DATE_ICONS: Record<TaskMenuDate, { label: string; icon: ReactNode }> = {
  today: { label: 'Today', icon: <Sun size={17} style={{ color: 'var(--tasks-green)' }} /> },
  tomorrow: { label: 'Tomorrow', icon: <Sunrise size={17} style={{ color: 'var(--tasks-violet)' }} /> },
  'next-weekend': { label: 'Next weekend', icon: <Sofa size={17} style={{ color: 'var(--tasks-blue)' }} /> },
  'next-week': { label: 'Next week', icon: <CalendarArrowUp size={17} style={{ color: 'var(--tasks-purple)' }} /> },
  'no-date': { label: 'No date', icon: <Ban size={16} style={{ color: 'var(--subtle)' }} /> },
  more: { label: 'More dates…', icon: <Ellipsis size={17} style={{ color: 'var(--muted)' }} /> },
};

/** A shortcut's day: next week is the coming Sunday, next weekend the coming Saturday (Mac Vocabulary). */
function shortcutDate(choice: TaskMenuDate, today: string): string {
  const weekday = new Date(`${today}T12:00:00`).getDay();
  if (choice === 'today') return today;
  if (choice === 'tomorrow') return shiftDate(today, 1);
  if (choice === 'next-week') return shiftDate(today, (7 - weekday) % 7 || 7);
  if (choice === 'next-weekend') return shiftDate(today, (6 - weekday + 7) % 7 || 7);
  return '';
}

// ui: task.menu/captions
/** A small heading over one of the menu's icon strips. */
function MenuCaption({ children }: { children: ReactNode }) {
  return (
    <div className="task-menu-caption" aria-hidden="true">
      {children}
    </div>
  );
}

// ui: task.menu/dates
/** The date strip in the shared order (ui-spec TASK_MENU_DATES), the task's day marked, and More dates. */
function ScheduleShortcuts({
  task,
  timeZone,
  actions,
  busy,
  run,
  onProperty,
}: {
  task: Task;
  timeZone: string;
  actions: TaskMenuActions;
  busy: boolean;
  run: Run;
  onProperty: (property: TaskMenuProperty) => void;
}) {
  const today = todayDate(new Date(), timeZone || undefined);
  const due = task.dueDate || task.dueDatetime.slice(0, 10);
  return (
    <div className="task-menu-shortcuts" aria-label="Schedule shortcuts">
      {TASK_MENU_DATES.map((choice) => {
        const { label, icon } = DATE_ICONS[choice];
        const date = shortcutDate(choice, today);
        return (
          <TaskMenuIcon
            key={choice}
            className={`task-menu-icon${choice !== 'more' && due === date ? ' is-current' : ''}`}
            disabled={busy}
            label={label}
            onClick={() => (choice === 'more' ? onProperty('date') : run(actions.scheduleTask(task, date, timeZone)))}
          >
            {icon}
          </TaskMenuIcon>
        );
      })}
    </div>
  );
}

// ui: task.menu/priority
/** Priorities 1 to 4, the current one marked. */
function PriorityShortcuts({
  task,
  actions,
  busy,
  run,
}: {
  task: Task;
  actions: TaskMenuActions;
  busy: boolean;
  run: Run;
}) {
  return (
    <div className="task-menu-shortcuts" aria-label="Priority shortcuts">
      {['var(--tasks-red)', 'var(--tasks-orange)', 'var(--tasks-blue)', 'var(--tasks-grey)'].map((color, index) => (
        <TaskMenuIcon
          key={color}
          className={`task-menu-icon${task.priority === index + 1 ? ' is-current' : ''}`}
          disabled={busy}
          label={`Priority ${index + 1}`}
          onClick={() => run(actions.setPriority(task, index + 1))}
        >
          <Flag size={16} style={{ color }} fill={index < 3 ? 'currentColor' : 'none'} />
        </TaskMenuIcon>
      ))}
    </div>
  );
}

/** Each menu item by its name in the shared order (ui-spec TASK_MENU_ITEMS); Select only where rows can be selected. */
function menuRows({
  task,
  catalog,
  actions,
  busy,
  onOpen,
  onQuickEdit,
  onProperty,
  onDelete,
  onSelect,
  selected = false,
}: TaskMenuItemsProps): Record<Exclude<TaskMenuItem, '-'>, ReactNode> {
  const today = todayDate(new Date(), catalog.timeZone || undefined);
  return {
    edit: (
      <Menu.Item className="task-menu-item" disabled={Boolean(onQuickEdit) && busy} onClick={onQuickEdit ?? onOpen}>
        <Pencil size={15} />
        Edit
      </Menu.Item>
    ),
    'open-details': (
      <Menu.Item className="task-menu-item" onClick={onOpen}>
        <ExternalLink size={15} />
        Open details
      </Menu.Item>
    ),
    // ui: task.menu/deadline
    deadline: (
      <Menu.Item className="task-menu-item" disabled={busy} onClick={() => onProperty('deadline')}>
        <CalendarRange size={15} />
        {task.deadline ? 'Deadline' : 'Add deadline…'}
        {task.deadline && <span className="task-menu-detail">{dateLabel(task.deadline, today)}</span>}
      </Menu.Item>
    ),
    'do-today': !task.completed && (
      <Menu.Item className="task-menu-item" disabled={busy} onClick={() => void actions.doToday(task)}>
        <Timer size={15} />
        Do today in Focus
      </Menu.Item>
    ),
    complete: (
      <Menu.Item className="task-menu-item" disabled={busy} onClick={() => void actions.complete(task)}>
        <Check size={15} />
        {task.completed ? 'Reopen' : 'Complete'}
      </Menu.Item>
    ),
    move: (
      <Menu.Item className="task-menu-item" disabled={busy} onClick={() => onProperty('move')}>
        <FolderInput size={15} />
        Move to
      </Menu.Item>
    ),
    duplicate: (
      <Menu.Item className="task-menu-item" disabled={busy} onClick={() => void actions.duplicateTask(task)}>
        <Copy size={15} />
        Duplicate
      </Menu.Item>
    ),
    'copy-link': (
      <Menu.Item className="task-menu-item" onClick={() => void actions.copyTaskLink(task)}>
        <Link size={15} />
        Copy link to task
      </Menu.Item>
    ),
    'go-to-project': (
      <Menu.Item
        className="task-menu-item"
        onClick={() => {
          const project = catalog.projects.find((item) => item.id === task.projectId);
          window.location.hash =
            !task.projectId || project?.inbox ? '/inbox' : `/project/${encodeURIComponent(task.projectId)}`;
        }}
      >
        <Hash size={15} />
        Go to project
      </Menu.Item>
    ),
    select: onSelect && (
      <Menu.Item className="task-menu-item" onClick={onSelect}>
        <SquareCheck size={15} />
        {selected ? 'Deselect task' : 'Select task'}
      </Menu.Item>
    ),
    delete: (
      <Menu.Item className="task-menu-item danger" disabled={busy} onClick={onDelete}>
        <Trash2 size={15} />
        Delete
      </Menu.Item>
    ),
  };
}

// feature: task.menu.priority
// feature: task.menu.schedule
// feature: task.menu.deadline
// feature: task.menu.move
// feature: task.menu.duplicate
// feature: task.menu.copy-link
interface TaskMenuItemsProps {
  task: Task;
  catalog: Catalog;
  actions: TaskMenuActions;
  busy: boolean;
  onOpen: () => void;
  /** Where the row can edit in place: Edit opens the inline quick editor instead of task details. */
  onQuickEdit?: () => void;
  onProperty: (property: TaskMenuProperty) => void;
  onDelete: () => void;
  onSelect?: () => void;
  selected?: boolean;
}

export function TaskMenuItems(props: TaskMenuItemsProps) {
  const { task, catalog, actions, busy, onProperty } = props;
  function run(operation: Promise<unknown>) {
    void operation.catch((reason) => actions.setNotice(describeError(reason)));
  }
  const items = menuRows(props);
  // The shared order; a divider only between two groups that show something (Select is absent where rows cannot be
  // selected).
  const shown: TaskMenuItem[] = [];
  for (const item of TASK_MENU_ITEMS) {
    if (item !== '-') {
      if (items[item]) shown.push(item);
    } else if (shown.length && shown.at(-1) !== '-') shown.push(item);
  }
  if (shown.at(-1) === '-') shown.pop();
  return (
    <>
      <MenuCaption>Date</MenuCaption>
      <ScheduleShortcuts
        task={task}
        timeZone={catalog.timeZone}
        actions={actions}
        busy={busy}
        run={run}
        onProperty={onProperty}
      />
      <MenuCaption>Priority</MenuCaption>
      <PriorityShortcuts task={task} actions={actions} busy={busy} run={run} />
      <Menu.Separator className="task-menu-separator" />
      {/* ui: task.menu/items (the shared order, ui-spec TASK_MENU_ITEMS) */}
      {shown.map((item, index) =>
        item === '-' ? (
          <Menu.Separator key={`divider-${index}`} className="task-menu-separator" />
        ) : (
          <Fragment key={item}>{items[item]}</Fragment>
        ),
      )}
    </>
  );
}

export function TaskMenuChooser({
  task,
  catalog,
  property,
  anchor,
  actions,
  busy,
  onClose,
}: {
  task: Task;
  catalog: Catalog;
  property: TaskMenuProperty;
  anchor: HTMLElement;
  actions: TaskMenuActions;
  busy: boolean;
  onClose: () => void;
}) {
  const [text, setText] = useState('');
  const [typed, setTyped] = useState<TypedSchedule>();
  async function saveTyped(schedule: TypedSchedule, keepTime = false) {
    await actions.saveTypedSchedule(task, schedule, keepTime);
    onClose();
  }
  if (property === 'move')
    return (
      <ProjectPicker
        anchor={anchor}
        catalog={catalog}
        projectId={task.projectId}
        sectionId={task.sectionId}
        disabled={busy}
        open
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
        onChange={(projectId, sectionId) => {
          void actions
            .moveTask(task, projectId, sectionId)
            .then(onClose)
            .catch(() => {});
        }}
      />
    );
  const deadline = property === 'deadline';
  return (
    <SchedulePicker
      anchor={anchor}
      label={deadline ? 'Deadline' : 'Date'}
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      value={deadline ? task.deadline : task.dueDate}
      disabled={busy}
      timeZone={task.dueTimezone || catalog.timeZone}
      onChange={(date) =>
        deadline ? actions.setDeadline(task, date) : actions.scheduleTask(task, date, catalog.timeZone)
      }
      {...(!deadline
        ? {
            text,
            onTextChange: (value: string) => {
              setText(value);
              setTyped(undefined);
            },
            // The menu writes at once, so a time that the task does not keep waits for the owner's choice.
            onParse: async () => {
              const schedule = await typedSchedule(text, catalog.timeZone, isSchedulable(task));
              if (schedule.dropped) setTyped(schedule);
              else await saveTyped(schedule);
              return !schedule.dropped;
            },
            typedTime: typed?.dropped && {
              time: typed.dropped.time,
              onKeep: () => saveTyped(typed, true),
              onDateOnly: () => saveTyped(typed),
            },
          }
        : {})}
    />
  );
}
