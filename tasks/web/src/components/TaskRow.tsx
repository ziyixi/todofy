import { useEffect, useRef, useState, type ReactElement, type ReactNode, type RefObject } from 'react';
import { ContextMenu } from '@base-ui/react/context-menu';
import { Menu } from '@base-ui/react/menu';
import { CalendarDays, Check, ChevronRight, Circle, GripVertical, MoreHorizontal } from 'lucide-react';
import { Checkbox } from '@ziyixi/ui-kit';
import { type Catalog, type Task, describeError } from '../api';
import { TaskMetadata } from './TaskMetadata';
import { TaskRowDropZones, useTaskDrag } from './TaskDrag';
import { ConfirmCard } from './ConfirmCard';
import { TaskQuickEdit } from './TaskQuickEdit';
import { useDeleteConfirmation } from '../useDeleteConfirmation';
import { useRowSwipe } from '../useRowSwipe';
import { namesProject, rowProject, type RowPlace } from '../task-rows';
import { TaskMenuChooser, TaskMenuItems, type TaskMenuActions, type TaskMenuProperty } from './TaskMenu';

export interface TaskRowProps {
  task: Task;
  catalog: Catalog;
  today: string;
  /** The page the row is listed on. */
  place?: RowPlace;
  parentTitle?: string;
  busyIds: ReadonlySet<string>;
  selected: ReadonlySet<string>;
  /** Selection mode (defaults to any task being selected). */
  selecting?: boolean;
  /** `range` is a Shift-click: select every row from the last clicked one. */
  onSelect: (id: string, range?: boolean) => void;
  onOpen: (id: string) => void;
  onComplete: (task: Task) => void;
  menuActions?: TaskMenuActions;
  expanded?: boolean;
  onToggleChildren?: () => void;
  childListId?: string;
  childContent?: ReactNode;
  peers: readonly Task[];
  ancestors?: readonly string[];
}

/** The row's class list: completed, selected, dragged, nested and swiping states. */
function rowClassName(task: Task, states: { selected: boolean; dragging: boolean; nested: boolean; swiping: boolean }) {
  return `task-row ${task.completed ? 'is-completed' : ''} ${states.selected ? 'is-selected' : ''} ${states.dragging ? 'is-dragging' : ''}${states.nested ? ' is-nested' : ''}${states.swiping ? ' is-swiping' : ''}`;
}

/**
 * The row menu's Delete: a fresh request id each time it is chosen, focus kept on the confirmation's buttons, and the
 * last failure shown until the next attempt.
 */
function useTaskDeletion(task: Task, menuActions: TaskMenuActions | undefined) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const cancel = () => setConfirmDelete(false);
  const { confirmButton, onKeyDown } = useDeleteConfirmation(confirmDelete, deleting, cancel);
  const [deleteError, setDeleteError] = useState('');
  const deleteRequest = useRef('');
  /** A task with children asks first; one without goes at once, as the notice's Undo brings it back. */
  function ask() {
    deleteRequest.current = crypto.randomUUID();
    if (task.childCount > 0) setConfirmDelete(true);
    else void remove();
  }
  async function remove() {
    if (!menuActions || deleting) return;
    setDeleting(true);
    setDeleteError('');
    try {
      await menuActions.deleteTask(task, deleteRequest.current);
      setConfirmDelete(false);
    } catch (reason) {
      // The question shows why, with Delete to try again.
      setDeleteError(describeError(reason));
      setConfirmDelete(true);
    } finally {
      setDeleting(false);
    }
  }
  return { confirmDelete, deleting, deleteError, confirmButton, onKeyDown, ask, cancel, remove };
}

/** The row menu's Edit swaps the row for the inline quick editor; closing it returns focus to the row. */
function useQuickEdit() {
  const [editing, setEditing] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (editing || !returnFocus.current) return;
    returnFocus.current = false;
    opener.current?.focus();
  }, [editing]);
  function close() {
    returnFocus.current = true;
    setEditing(false);
  }
  return { editing, setEditing, opener, close };
}

function ExpandToggle({
  task,
  expanded,
  onToggleChildren,
  childListId,
}: Pick<TaskRowProps, 'task' | 'expanded' | 'onToggleChildren' | 'childListId'>) {
  if (!onToggleChildren || (task.childCount <= 0 && !expanded))
    return <span className="task-expand-space" aria-hidden />;
  return (
    <button
      className="task-expand"
      aria-label={`${expanded ? 'Collapse' : 'Expand'} subtasks for ${task.title}`}
      aria-expanded={expanded}
      aria-controls={expanded ? childListId : undefined}
      onClick={onToggleChildren}
    >
      <ChevronRight size={15} />
    </button>
  );
}

/** In selection mode a checkbox; otherwise the priority-coloured complete (or reopen) button. */
function CompleteToggle({
  task,
  selecting,
  selected,
  busy,
  onSelect,
  onComplete,
}: {
  task: Task;
  selecting: boolean;
  selected: boolean;
  busy: boolean;
  onSelect: TaskRowProps['onSelect'];
  onComplete: TaskRowProps['onComplete'];
}) {
  if (selecting)
    return (
      <span className="task-selection-slot">
        <Checkbox
          label={`Select ${task.title}`}
          checked={selected}
          onChange={(_checked, event) => onSelect(task.id, (event.nativeEvent as MouseEvent).shiftKey)}
        />
      </span>
    );
  return (
    <button
      className={`complete-button priority-${task.priority}`}
      aria-label={`${task.completed ? 'Reopen' : 'Complete'} ${task.title}`}
      disabled={busy}
      onClick={() => onComplete(task)}
    >
      {task.completed ? (
        <Check size={12} />
      ) : (
        <>
          <Circle size={18} />
          <Check size={11} className="complete-hover-check" aria-hidden />
        </>
      )}
    </button>
  );
}

/**
 * Where the task lives: its parent's title, then its project (or Inbox) with the project's colour, which its own page
 * leaves out. A phone has no room for it beside the row; there TaskMetadata names the project.
 */
function RowContext({
  task,
  catalog,
  place,
  parentTitle,
}: Pick<TaskRowProps, 'task' | 'catalog' | 'place' | 'parentTitle'>) {
  const project = rowProject(catalog, task.projectId);
  const named = namesProject(task.projectId, place);
  if (!named && !parentTitle) return null;
  return (
    <span className="task-context">
      {parentTitle && (
        <span title={`Parent: ${parentTitle}`}>
          <span className="task-context-name">{parentTitle}</span>
          {named && <ChevronRight size={11} />}
        </span>
      )}
      {named && (
        <span title={project.title}>
          <span className="task-context-name">{project.title}</span>
          <span className="project-dot" style={{ background: project.color }} />
        </span>
      )}
    </span>
  );
}

type MenuItemsProps = Omit<Parameters<typeof TaskMenuItems>[0], 'actions'>;

/** The row's More button and its menu. */
function RowMenu({
  task,
  trigger,
  active,
  onOpen,
  menuProps,
  actions,
}: {
  task: Task;
  trigger: RefObject<HTMLButtonElement | null>;
  /** A chooser opened from the menu is showing. */
  active: boolean;
  onOpen: () => void;
  menuProps: MenuItemsProps;
  actions: TaskMenuActions;
}) {
  return (
    // surface: task.menu
    <Menu.Root
      onOpenChange={(open) => {
        if (open) onOpen();
      }}
    >
      <Menu.Trigger
        ref={trigger}
        className={`icon-button task-more-button${active ? ' is-active' : ''}`}
        aria-label={`More actions for ${task.title}`}
      >
        <MoreHorizontal size={17} />
      </Menu.Trigger>
      <Menu.Portal>
        {/* The menu is tall: beside a row with too little room below, it moves up over the button instead of being cut. */}
        <Menu.Positioner
          align="end"
          sideOffset={5}
          collisionAvoidance={{ side: 'shift', align: 'shift' }}
          className="task-menu-positioner"
        >
          <Menu.Popup className="task-menu-popup" aria-label={`Actions for ${task.title}`}>
            <TaskMenuItems {...menuProps} actions={actions} />
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

// ui: task.menu/confirm
/**
 * Asks before deleting the task and its subtasks, as the Mac does: a small glass card with the question and the task
 * in its body, then Cancel and Delete; the buttons carry the confirmation's keys.
 */
function TaskDeleteDialog({ task, deletion }: { task: Task; deletion: ReturnType<typeof useTaskDeletion> }) {
  const { deleting, deleteError, confirmButton, onKeyDown, cancel, remove } = deletion;
  const step = task.kind === 'step';
  return (
    // ui: task.menu/delete
    // surface: confirm.delete-task
    <ConfirmCard
      title={step ? 'Delete step?' : 'Delete task?'}
      remove={step ? 'Delete step' : 'Delete task'}
      busy={deleting}
      error={deleteError}
      keys={{ confirmButton, onKeyDown }}
      onKeep={cancel}
      onRemove={() => void remove()}
    >
      “{task.title}”{task.childCount > 0 ? ' and its subtasks will be deleted.' : ' will be deleted.'}
    </ConfirmCard>
  );
}

/** The hint under a swiping row: complete (or reopen) to the right, the date chooser to the left. */
function SwipeHint({ task, swipe }: { task: Task; swipe: ReturnType<typeof useRowSwipe> }) {
  const { side, ready, height } = swipe;
  if (!side) return null;
  return (
    <span className={`task-swipe-hint is-${side}${ready ? ' is-ready' : ''}`} style={{ height }} aria-hidden>
      {side === 'complete' ? (
        <>
          <Check size={16} />
          {task.completed ? 'Reopen' : 'Complete'}
        </>
      ) : (
        <>
          Date
          <CalendarDays size={16} />
        </>
      )}
    </span>
  );
}

/**
 * The row's property choosers (date, priority and so on) open beside the More button, or where the row was
 * right-clicked or swiped. On a phone: swipe right completes (or reopens), swipe left opens the date chooser where
 * the finger lifted.
 */
function useRowChooser(task: Task, swipeEnabled: boolean, onComplete: TaskRowProps['onComplete']) {
  const more = useRef<HTMLButtonElement>(null);
  const contextAnchor = useRef<HTMLSpanElement>(null);
  const origin = useRef<'context' | 'more'>('more');
  const [contextPoint, setContextPoint] = useState({ x: 0, y: 0 });
  const [chooser, setChooser] = useState<{
    property: TaskMenuProperty;
    anchor: HTMLElement;
  }>();
  function openProperty(property: TaskMenuProperty) {
    const anchor = origin.current === 'context' ? contextAnchor.current : more.current;
    if (anchor) setChooser({ property, anchor });
  }
  function fromContext(x: number, y: number) {
    setContextPoint({ x, y });
    origin.current = 'context';
  }
  function fromMore() {
    origin.current = 'more';
  }
  const swipe = useRowSwipe(swipeEnabled, (side, x, y) => {
    if (side === 'complete') {
      onComplete(task);
      return;
    }
    fromContext(x, y);
    openProperty('date');
  });
  return {
    more,
    contextAnchor,
    contextPoint,
    chooser,
    closeChooser: () => setChooser(undefined),
    openProperty,
    swipe,
    fromContext,
    fromMore,
  };
}

/** The row's title, description preview and metadata; a click opens the task, or selects with a modifier. */
function TaskOpenButton({
  task,
  catalog,
  today,
  place,
  nested,
  selecting,
  opener,
  onSelect,
  onOpen,
}: Pick<TaskRowProps, 'task' | 'catalog' | 'today' | 'place' | 'onSelect' | 'onOpen'> & {
  nested: boolean;
  selecting: boolean;
  opener: RefObject<HTMLButtonElement | null>;
}) {
  return (
    <button
      ref={opener}
      className="task-open"
      onClick={(event) => {
        if (event.shiftKey) onSelect(task.id, true);
        else if (selecting || event.metaKey || event.ctrlKey) onSelect(task.id);
        else onOpen(task.id);
      }}
    >
      <span className="task-title">{task.title}</span>
      {task.descriptionPreview && !nested && <span className="task-description">{task.descriptionPreview}</span>}
      <TaskMetadata task={task} catalog={catalog} today={today} place={place} nested={nested} />
    </button>
  );
}

/** The row swapped for the inline quick editor, with the task's subtasks still below it. */
function QuickEditBranch({
  task,
  catalog,
  actions,
  onClose,
  onOpenDetails,
  children,
}: {
  task: Task;
  catalog: Catalog;
  actions: TaskMenuActions;
  onClose: () => void;
  onOpenDetails: () => void;
  children: ReactNode;
}) {
  return (
    <li className="task-branch">
      <TaskQuickEdit
        task={task}
        catalog={catalog}
        onSave={(draft, original, planning) => actions.saveTask(draft, original, undefined, planning)}
        onClose={onClose}
        onOpenDetails={onOpenDetails}
        onLost={actions.setNotice}
      />
      {children}
    </li>
  );
}

/**
 * The row's menus: the More button's menu, the point a right-click or swipe anchors a chooser to, and the open
 * chooser itself.
 */
function RowMenus({
  task,
  catalog,
  busy,
  actions,
  menuProps,
  trigger,
  onOpen,
  contextAnchor,
  contextPoint,
  chooser,
  onCloseChooser,
}: {
  task: Task;
  catalog: Catalog;
  busy: boolean;
  actions: TaskMenuActions | undefined;
  menuProps: MenuItemsProps;
  trigger: RefObject<HTMLButtonElement | null>;
  onOpen: () => void;
  contextAnchor: RefObject<HTMLSpanElement | null>;
  contextPoint: { x: number; y: number };
  chooser: { property: TaskMenuProperty; anchor: HTMLElement } | undefined;
  onCloseChooser: () => void;
}) {
  return (
    <>
      {actions && (
        <RowMenu
          task={task}
          trigger={trigger}
          active={Boolean(chooser)}
          onOpen={onOpen}
          menuProps={menuProps}
          actions={actions}
        />
      )}
      <span ref={contextAnchor} className="task-context-anchor" style={{ left: contextPoint.x, top: contextPoint.y }} />
      {chooser && actions && (
        <TaskMenuChooser
          task={task}
          catalog={catalog}
          property={chooser.property}
          anchor={chooser.anchor}
          actions={actions}
          busy={busy}
          onClose={onCloseChooser}
        />
      )}
    </>
  );
}

/** A right-click on the row opens the same actions as its More menu. */
function RowContextMenu({
  task,
  row,
  menuProps,
  actions,
}: {
  task: Task;
  row: ReactElement;
  menuProps: MenuItemsProps;
  actions: TaskMenuActions | undefined;
}) {
  return (
    // surface: task.menu
    <ContextMenu.Root disabled={!actions}>
      <ContextMenu.Trigger render={row} />
      {actions && (
        <ContextMenu.Portal>
          <ContextMenu.Positioner className="task-menu-positioner">
            <ContextMenu.Popup className="task-menu-popup" aria-label={`Actions for ${task.title}`}>
              <TaskMenuItems {...menuProps} actions={actions} />
            </ContextMenu.Popup>
          </ContextMenu.Positioner>
        </ContextMenu.Portal>
      )}
    </ContextMenu.Root>
  );
}

export function TaskRow({
  task,
  catalog,
  today,
  place,
  parentTitle,
  busyIds,
  selected,
  selecting = selected.size > 0,
  onSelect,
  onOpen,
  onComplete,
  menuActions,
  expanded,
  onToggleChildren,
  childListId,
  childContent,
  peers,
  ancestors,
}: TaskRowProps) {
  const busy = busyIds.has(task.id);
  const isSelected = selected.has(task.id);
  const { ref: dragRef, handleRef: dragHandle, isDragSource } = useTaskDrag(task, busy);
  // A row inside an expanded branch: compact, no description or project (its parent row already shows them).
  const nested = Boolean(ancestors?.length);
  const deletion = useTaskDeletion(task, menuActions);
  const { editing, setEditing, opener, close: closeQuickEdit } = useQuickEdit();
  const { more, contextAnchor, contextPoint, chooser, closeChooser, openProperty, swipe, fromContext, fromMore } =
    useRowChooser(task, Boolean(menuActions) && !selecting && !busy, onComplete);
  const menuProps = {
    task,
    catalog,
    busy,
    onOpen: () => onOpen(task.id),
    onQuickEdit: () => setEditing(true),
    onProperty: openProperty,
    onSelect: () => onSelect(task.id),
    selected: isSelected,
    onDelete: deletion.ask,
  };
  const row = (
    <div
      ref={dragRef}
      data-task-id={task.id}
      className={rowClassName(task, {
        selected: isSelected,
        dragging: isDragSource,
        nested,
        swiping: Boolean(swipe.offset),
      })}
      style={swipe.offset ? { transform: `translateX(${swipe.offset}px)` } : undefined}
      {...swipe.handlers}
      onContextMenu={(event) => fromContext(event.clientX, event.clientY)}
    >
      <TaskRowDropZones task={task} peers={peers} ancestors={ancestors} busy={busy} />
      <ExpandToggle task={task} expanded={expanded} onToggleChildren={onToggleChildren} childListId={childListId} />
      <button ref={dragHandle} className="drag-handle" aria-label={`Drag ${task.title}`} disabled={busy}>
        <GripVertical size={15} />
      </button>
      <CompleteToggle
        task={task}
        selecting={selecting}
        selected={isSelected}
        busy={busy}
        onSelect={onSelect}
        onComplete={onComplete}
      />
      <TaskOpenButton
        task={task}
        catalog={catalog}
        today={today}
        place={place}
        nested={nested}
        selecting={selecting}
        opener={opener}
        onSelect={onSelect}
        onOpen={onOpen}
      />
      {!nested && <RowContext task={task} catalog={catalog} place={place} parentTitle={parentTitle} />}
      <RowMenus
        task={task}
        catalog={catalog}
        busy={busy}
        actions={menuActions}
        menuProps={menuProps}
        trigger={more}
        onOpen={fromMore}
        contextAnchor={contextAnchor}
        contextPoint={contextPoint}
        chooser={chooser}
        onCloseChooser={closeChooser}
      />
      {deletion.confirmDelete && <TaskDeleteDialog task={task} deletion={deletion} />}
    </div>
  );
  if (editing && menuActions)
    return (
      <QuickEditBranch
        task={task}
        catalog={catalog}
        actions={menuActions}
        onClose={closeQuickEdit}
        onOpenDetails={() => {
          setEditing(false);
          onOpen(task.id);
        }}
      >
        {childContent}
      </QuickEditBranch>
    );
  return (
    <li className="task-branch">
      <SwipeHint task={task} swipe={swipe} />
      <RowContextMenu task={task} row={row} menuProps={menuProps} actions={menuActions} />
      {childContent}
    </li>
  );
}
