import { useEffect, useId, useMemo, useRef, useState } from "react";
import { api, describeError, type Task } from "../api";
import { TaskRow, type TaskRowProps } from "./TaskRow";
import "./task-tree.css";
import { useTaskDragState } from "./TaskDrag";
import { TaskStepRow, TaskTreeAdd } from "./TaskTreeParts";
import { rememberExpanded, wasExpanded } from "../expanded-tasks";

type RowContext = Omit<
  TaskRowProps,
  | "task"
  | "parentTitle"
  | "expanded"
  | "onToggleChildren"
  | "childListId"
  | "childContent"
  | "peers"
  | "ancestors"
>;

export function TaskTreeRow({
  task,
  row,
  parentTitle,
  listedIds,
  showCompleted,
  orderBy,
  ancestors = [],
  peers,
}: {
  task: Task;
  row: RowContext;
  parentTitle?: string;
  listedIds: ReadonlySet<string>;
  showCompleted: boolean;
  orderBy: string;
  ancestors?: readonly string[];
  peers: readonly Task[];
}) {
  const [expanded, setExpanded] = useState(() => wasExpanded(task.id));
  const { lastMove } = useTaskDragState();
  const moveAtMount = useRef(lastMove);
  useEffect(() => {
    if (lastMove !== moveAtMount.current && lastMove?.parentId === task.id)
      setExpanded(true);
  }, [lastMove, task.id]);
  const [children, setChildren] = useState<Task[]>([]);
  const [nextPage, setNextPage] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const generation = useRef(0);
  const childListId = useId();
  useEffect(() => {
    if (!expanded) return;
    const current = ++generation.current;
    setPending(true);
    setError("");
    void api
      .listTasks({
        parentId: task.id,
        pageSize: 100,
        orderBy,
        includeCompleted: true,
      })
      .then((value) => {
        if (generation.current !== current) return;
        setChildren(value.tasks);
        setNextPage(value.nextPageToken);
        setLoaded(true);
      })
      .catch((reason: unknown) => {
        if (generation.current === current) setError(describeError(reason));
      })
      .finally(() => {
        if (generation.current === current) setPending(false);
      });
    return () => {
      generation.current++;
    };
  }, [expanded, task, orderBy, attempt]);

  async function more() {
    if (pending || !nextPage) return;
    const current = generation.current;
    setPending(true);
    setError("");
    try {
      const value = await api.listTasks({
        parentId: task.id,
        pageSize: 100,
        pageToken: nextPage,
        orderBy,
        includeCompleted: true,
      });
      if (generation.current !== current) return;
      setChildren((old) => [
        ...old,
        ...value.tasks.filter(
          (child) => !old.some((known) => known.id === child.id),
        ),
      ]);
      setNextPage(value.nextPageToken);
    } catch (reason) {
      if (generation.current === current) setError(describeError(reason));
    } finally {
      if (generation.current === current) setPending(false);
    }
  }
  const path = [...ancestors, task.id];
  const taskChildren = useMemo(
    () => children.filter((child) => child.kind !== "step"),
    [children],
  );
  // A branch's Steps are part of its count (task.childCount), so an expanded parent shows them too, after its
  // Subtasks, as compact rows. They are never listed on their own, so none is ever already in the view.
  const steps = useMemo(
    () =>
      children.filter(
        (child) => child.kind === "step" && (showCompleted || !child.completed),
      ),
    [children, showCompleted],
  );
  const eligible = taskChildren.filter(
    (child) => (showCompleted || !child.completed) && !path.includes(child.id),
  );
  // Today/search may already list a dated or matching child independently. Keep that view intact.
  const visible = eligible.filter((child) => !listedIds.has(child.id));
  let emptyMessage = "No subtasks or steps yet.";
  if (eligible.length)
    emptyMessage = "Subtasks are already listed in this view.";
  else if (children.length)
    emptyMessage = "All subtasks and steps are completed.";
  const actions = row.menuActions;
  // A child deleted from this branch leaves it at once; the list's own refresh then updates the parent's counts.
  const childRow: RowContext = useMemo(
    () =>
      actions
        ? {
            ...row,
            menuActions: {
              ...actions,
              deleteTask: async (child, requestId) => {
                await actions.deleteTask(child, requestId);
                setChildren((current) =>
                  current.filter((item) => item.id !== child.id),
                );
              },
              // A child edited in place shows its new values here; one moved to another parent leaves this branch.
              saveTask: async (draft, original, ...rest) => {
                const saved = await actions.saveTask(draft, original, ...rest);
                if (original)
                  setChildren((current) =>
                    saved.parentId === task.id
                      ? current.map((item) =>
                          item.id === saved.id ? saved : item,
                        )
                      : current.filter((item) => item.id !== saved.id),
                  );
                return saved;
              },
            },
          }
        : row,
    [row, actions, task.id],
  );
  const deleteChild = childRow.menuActions?.deleteTask;
  return (
    <TaskRow
      {...row}
      task={task}
      parentTitle={ancestors.length ? undefined : parentTitle}
      peers={peers}
      ancestors={ancestors}
      expanded={expanded}
      onToggleChildren={() => {
        rememberExpanded(task.id, !expanded);
        setExpanded(!expanded);
      }}
      childListId={childListId}
      childContent={
        expanded && (
          <ul
            className="task-child-list"
            id={childListId}
            aria-label={`Subtasks of ${task.title}`}
            aria-busy={pending || (!loaded && !error)}
          >
            {visible.map((child) => (
              <TaskTreeRow
                key={child.id}
                task={child}
                row={childRow}
                parentTitle={task.title}
                peers={children}
                listedIds={listedIds}
                showCompleted={showCompleted}
                orderBy={orderBy}
                ancestors={path}
              />
            ))}
            {steps.map((step) => (
              <TaskStepRow
                key={step.id}
                step={step}
                today={row.today}
                busy={row.busyIds.has(step.id)}
                selected={row.selected}
                selecting={row.selecting}
                onSelect={row.onSelect}
                onOpen={() => row.onOpen(step.id)}
                onComplete={() => row.onComplete(step)}
                onDelete={
                  deleteChild
                    ? (requestId) => deleteChild(step, requestId)
                    : undefined
                }
              />
            ))}
            {(pending || !loaded) && !error && (
              <li
                className={loaded ? "visually-hidden" : "task-tree-status"}
                role="status"
              >
                Reading subtasks…
              </li>
            )}
            {error && (
              <li className="task-tree-status error-message" role="alert">
                {error}{" "}
                <button
                  className="text-button"
                  onClick={() => setAttempt((value) => value + 1)}
                >
                  Retry
                </button>
              </li>
            )}
            {loaded &&
              !pending &&
              !error &&
              !visible.length &&
              !steps.length &&
              !nextPage && <li className="task-tree-status">{emptyMessage}</li>}
            {nextPage && (
              <li>
                <button
                  className="text-button task-tree-more"
                  disabled={pending}
                  onClick={() => void more()}
                >
                  Load more subtasks
                </button>
              </li>
            )}
            {actions && loaded && !task.completed && (
              <TaskTreeAdd
                parent={task}
                onAdded={(child) => {
                  setChildren((current) =>
                    current.some((item) => item.id === child.id)
                      ? current
                      : [...current, child],
                  );
                  actions.childAdded();
                }}
                onError={(message) => actions.setNotice(message)}
              />
            )}
          </ul>
        )
      }
    />
  );
}
