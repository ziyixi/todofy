import {
  createContext,
  useContext,
  useId,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  DragDropProvider,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useDraggable,
  useDroppable,
} from "@dnd-kit/react";
import { Plugin } from "@dnd-kit/abstract";
import {
  AutoScroller,
  PointerActivationConstraints,
  type DragDropManager,
} from "@dnd-kit/dom";
import { pointerIntersection } from "@dnd-kit/collision";
import { spokenDrags } from "@ziyixi/planning-ui/drag-announcements";
import { Circle, CornerDownRight } from "lucide-react";
import { describeError, type Task } from "../api";
import type { TaskDrop, TaskDropPosition, TaskDropTarget } from "../task-drag";
import "./task-drag.css";

/**
 * dnd-kit re-measures a drop target that scrolls under the pointer, but publishes the new collision
 * only once the pointer moves again: after the sidebar scrolled under a still pointer, the old
 * target stayed lit and took the drop. Re-detect whenever a target is measured. No drop highlight
 * here changes layout, so a re-detection cannot move a target and loop.
 */
class MeasuredTargets extends Plugin<DragDropManager> {
  constructor(manager: DragDropManager) {
    super(manager);
    this.registerEffect(() => {
      if (!manager.dragOperation.status.dragging) return;
      for (const droppable of manager.registry.droppables.value)
        void droppable.shape;
      manager.collisionObserver.forceUpdate();
    });
  }
}

/**
 * dnd-kit auto-scrolls a container while the pointer is in its outer fifth. In the sidebar that is
 * its last few visible links: the one aimed at scrolled away and the drop missed. So the sidebar
 * holds still under a drag; a wheel scroll reaches a link out of view. The task list still
 * auto-scrolls.
 */
class StillSidebar extends Plugin<DragDropManager> {
  constructor(manager: DragDropManager) {
    super(manager);
    const autoScroller = manager.registry.plugins.get(AutoScroller);
    this.registerEffect(() => {
      const { x, y } = manager.dragOperation.position.current;
      if (
        manager.dragOperation.status.dragging &&
        document.elementFromPoint(x, y)?.closest(".sidebar")
      )
        autoScroller?.disable();
      else autoScroller?.enable();
    });
  }
}

const plugins = [
  ...spokenDrags("en", (data, as) => {
    if (!data) return;
    const { task, drop } = data as { task?: Task; drop?: TaskDrop };
    if (as === "source") return task?.title;
    if (drop?.kind === "row")
      return `${drop.position === "inside" ? "Under" : drop.position} ${drop.task.title}`;
    if (drop?.kind === "detach") return "Independent task";
    if (drop?.kind === "day") return drop.date;
    if (drop?.kind === "category") return drop.target.page;
  }),
  MeasuredTargets,
  StillSidebar,
];

const sensors = [
  PointerSensor.configure({
    activatorElements: (source) => [source.element],
    activationConstraints: (event) =>
      event.pointerType === "touch"
        ? [new PointerActivationConstraints.Delay({ value: 120, tolerance: 8 })]
        : [new PointerActivationConstraints.Distance({ value: 6 })],
    // A finger drags only by a row's handle: on the row itself a swipe completes or reschedules and a still long
    // press opens the row's menu.
    preventActivation: (event) =>
      event.target instanceof Element &&
      (Boolean(
        event.target.closest(
          "button:not(.task-open):not(.task-child-title):not(.drag-handle):not(.child-drag), input, textarea, select, a[href], [contenteditable=true]",
        ),
      ) ||
        (event.pointerType === "touch" &&
          !event.target.closest(".drag-handle, .child-drag"))),
  }),
  KeyboardSensor,
];
const DragContext = createContext<{
  moving?: Task;
  lastMove?: { parentId: string };
}>({});

export function TaskDragProvider({
  children,
  onDrop,
  onError,
  carried = () => 1,
}: {
  children: ReactNode;
  onDrop: (task: Task, target: TaskDrop) => Promise<boolean | void>;
  onError: (message: string) => void;
  /** How many tasks a drag of this row carries: the whole selection when the row is one of several selected. */
  carried?: (task: Task) => number;
}) {
  const [moving, setMoving] = useState<Task>();
  const [lastMove, setLastMove] = useState<{ parentId: string }>();
  return (
    <DragDropProvider<{ task?: Task; drop?: TaskDrop }>
      sensors={sensors}
      plugins={plugins}
      onDragStart={({ operation }) => setMoving(operation.source?.data.task)}
      onDragEnd={async ({ canceled, operation, suspend }) => {
        const task = operation.source?.data.task;
        const target = operation.target?.data.drop;
        if (canceled || !task || !target) {
          setMoving(undefined);
          return;
        }
        // Keep the preview until the existing write and bounded view refresh have settled.
        const animation = suspend();
        try {
          const changed = await onDrop(task, target);
          if (changed !== false && target.kind === "row")
            setLastMove({
              parentId:
                target.position === "inside"
                  ? target.task.id
                  : target.task.parentId,
            });
          animation.resume();
        } catch (reason) {
          onError(describeError(reason));
          animation.abort();
        } finally {
          setMoving(undefined);
        }
      }}
    >
      <DragContext value={{ moving, lastMove }}>{children}</DragContext>
      {/* Finish preview cleanup immediately, retaining dnd-kit's keyboard focus restoration. */}
      <DragOverlay
        style={{ pointerEvents: "none" }}
        dropAnimation={() => undefined}
      >
        {(source) =>
          source.data.task ? (
            <div className="task-drag-preview" aria-hidden inert>
              <Circle
                size={18}
                className={`priority-${source.data.task.priority}`}
              />
              <span>{source.data.task.title}</span>
              {carried(source.data.task) > 1 && (
                <span className="task-drag-count">
                  {carried(source.data.task)} tasks
                </span>
              )}
            </div>
          ) : null
        }
      </DragOverlay>
    </DragDropProvider>
  );
}

export function useTaskDrag(task: Task, disabled: boolean) {
  return useDraggable({ id: `task:${task.id}`, data: { task }, disabled });
}

export function useTaskDragState() {
  return useContext(DragContext);
}

/**
 * Whether rows offer their before/inside/after drop zones. Upcoming's board turns them off: there a drop changes
 * only the day, on the day's column, and never the parent or custom order.
 */
const RowDropsContext = createContext(true);
export const RowDrops = RowDropsContext;

function RowDropZone({
  task,
  position,
  peers,
  disabled,
}: {
  task: Task;
  position: TaskDropPosition;
  peers: readonly Task[];
  disabled: boolean;
}) {
  const { ref, isDropTarget } = useDroppable({
    id: `row:${task.id}:${position}`,
    data: { drop: { kind: "row", task, position, peers } satisfies TaskDrop },
    collisionDetector: pointerIntersection,
    disabled,
  });
  return (
    <span
      ref={ref}
      className={`task-drop-zone drop-${position}${isDropTarget ? " is-over" : ""}`}
      aria-hidden
    >
      {position === "inside" && isDropTarget && (
        <span className="task-drop-hint">
          <CornerDownRight size={12} />
          Move under this task
        </span>
      )}
    </span>
  );
}

export function TaskRowDropZones({
  task,
  peers,
  ancestors = [],
  inside = true,
  busy = false,
}: {
  task: Task;
  peers: readonly Task[];
  ancestors?: readonly string[];
  inside?: boolean;
  busy?: boolean;
}) {
  const { moving } = useTaskDragState();
  const rowDrops = useContext(RowDropsContext);
  const disabled =
    busy || !moving || moving.id === task.id || ancestors.includes(moving.id);
  if (!rowDrops) return null;
  return (
    <>
      <RowDropZone
        task={task}
        peers={peers}
        position="before"
        disabled={disabled || moving?.kind !== task.kind}
      />
      <RowDropZone
        task={task}
        peers={peers}
        position="inside"
        disabled={disabled || !inside || task.completed || task.kind === "step"}
      />
      <RowDropZone
        task={task}
        peers={peers}
        position="after"
        disabled={disabled || moving?.kind !== task.kind}
      />
    </>
  );
}

export function TaskCategoryLink({
  target,
  children,
  className,
  ...props
}: Omit<ComponentProps<"a">, "target"> & { target?: TaskDropTarget }) {
  const id = useId();
  const { moving } = useTaskDragState();
  const { ref, isDropTarget } = useDroppable({
    id: `category:${id}`,
    data: {
      drop: target
        ? ({ kind: "category", target } satisfies TaskDrop)
        : undefined,
    },
    collisionDetector: pointerIntersection,
    disabled: !target || !moving || moving.kind === "step",
  });
  return (
    <a
      {...props}
      ref={ref}
      className={className}
      data-task-drop={isDropTarget || undefined}
    >
      {children}
    </a>
  );
}

export function TaskDetachZone() {
  const { moving } = useTaskDragState();
  const enabled = Boolean(moving?.parentId && moving.kind !== "step");
  const { ref, isDropTarget } = useDroppable({
    id: "task:detach",
    data: { drop: { kind: "detach" } satisfies TaskDrop },
    collisionDetector: pointerIntersection,
    disabled: !enabled,
  });
  return enabled ? (
    <div
      ref={ref}
      role="region"
      aria-label="Make independent task"
      className={`task-detach-zone${isDropTarget ? " is-over" : ""}`}
    >
      Make independent task<span>Keep its project and dates.</span>
    </div>
  ) : null;
}

/** One day of Upcoming's board: dropping a task here gives it this date and keeps a timed task's clock time. */
export function TaskDayColumn({
  date,
  label,
  className = "",
  children,
}: {
  date: string;
  label: string;
  className?: string;
  children: ReactNode;
}) {
  const { moving } = useTaskDragState();
  const { ref, isDropTarget } = useDroppable({
    id: `day:${date}`,
    data: { drop: { kind: "day", date } satisfies TaskDrop },
    collisionDetector: pointerIntersection,
    disabled: !moving,
  });
  return (
    <section
      ref={ref}
      aria-label={label}
      data-date={date}
      className={`board-day ${className}${isDropTarget ? " is-over" : ""}`}
    >
      {children}
    </section>
  );
}
