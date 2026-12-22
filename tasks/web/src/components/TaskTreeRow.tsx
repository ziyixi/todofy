import { useId, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { api, type Task } from '../api';
import { useLatestRead } from '../useLatestRead';
import { TaskRow, type TaskRowProps } from './TaskRow';
import './task-tree.css';
import { useTaskDragState } from './TaskDrag';
import { TaskStepRow, TaskTreeAdd } from './TaskTreeParts';
import { rememberExpanded, wasExpanded } from '../expanded-tasks';

type RowContext = Omit<
  TaskRowProps,
  'task' | 'parentTitle' | 'expanded' | 'onToggleChildren' | 'childListId' | 'childContent' | 'peers' | 'ancestors'
>;

/** An expanded branch's children, read when it opens and again for a new task object, order or Retry. */
function useBranchChildren(task: Task, orderBy: string, expanded: boolean) {
  const [children, setChildren] = useState<Task[]>([]);
  const [nextPage, setNextPage] = useState('');
  const [loaded, setLoaded] = useState(false);
  const read = useLatestRead({
    deps: [task, orderBy],
    enabled: expanded,
    read: (pageToken) =>
      api.listTasks({ parentId: task.id, pageSize: 100, pageToken, orderBy, includeCompleted: true }),
    settle: (value, pageToken) => {
      if (pageToken)
        setChildren((old) => [...old, ...value.tasks.filter((child) => !old.some((known) => known.id === child.id))]);
      else {
        setChildren(value.tasks);
        setLoaded(true);
      }
      setNextPage(value.nextPageToken);
    },
  });
  return {
    children,
    setChildren,
    nextPage,
    loaded,
    pending: read.loading,
    error: read.error,
    retry: () => void read.run(),
    more: () => {
      if (!read.loading && nextPage) void read.run(nextPage);
    },
  };
}

/** A branch expands on its own when a task is dragged into it. */
function useExpandOnMove(taskId: string, setExpanded: Dispatch<SetStateAction<boolean>>) {
  const { lastMove } = useTaskDragState();
  const [seenMove, setSeenMove] = useState(lastMove);
  if (lastMove !== seenMove) {
    setSeenMove(lastMove);
    if (lastMove?.parentId === taskId) setExpanded(true);
  }
}

/** A child deleted from this branch leaves it at once; one edited in place shows its new values here. */
function useChildRow(row: RowContext, parentId: string, setChildren: Dispatch<SetStateAction<Task[]>>): RowContext {
  const actions = row.menuActions;
  return useMemo(
    () =>
      actions
        ? {
            ...row,
            menuActions: {
              ...actions,
              deleteTask: async (child, requestId) => {
                await actions.deleteTask(child, requestId);
                setChildren((current) => current.filter((item) => item.id !== child.id));
              },
              // A child moved to another parent leaves this branch; the list's own refresh updates the counts.
              saveTask: async (draft, original, ...rest) => {
                const saved = await actions.saveTask(draft, original, ...rest);
                if (original)
                  setChildren((current) =>
                    saved.parentId === parentId
                      ? current.map((item) => (item.id === saved.id ? saved : item))
                      : current.filter((item) => item.id !== saved.id),
                  );
                return saved;
              },
            },
          }
        : row,
    [row, actions, parentId, setChildren],
  );
}

/** What the branch's list says when it shows no rows. */
function emptyBranchMessage(eligible: number, children: number) {
  if (eligible) return 'Subtasks are already listed in this view.';
  if (children) return 'All subtasks and steps are completed.';
  return 'No subtasks or steps yet.';
}

/** The branch's status lines: reading, an error with Retry, or why it shows nothing. */
function BranchStatus({
  branch,
  empty,
}: {
  branch: ReturnType<typeof useBranchChildren>;
  /** Why the branch shows no rows, when it shows none. */
  empty: string | undefined;
}) {
  const { pending, loaded, error } = branch;
  return (
    <>
      {(pending || !loaded) && !error && (
        <li className={loaded ? 'visually-hidden' : 'task-tree-status'} role="status">
          Reading subtasks…
        </li>
      )}
      {error && (
        <li className="task-tree-status error-message" role="alert">
          {error}{' '}
          <button className="text-button" onClick={branch.retry}>
            Retry
          </button>
        </li>
      )}
      {loaded && !pending && !error && empty && <li className="task-tree-status">{empty}</li>}
      {branch.nextPage && (
        <li>
          <button className="text-button task-tree-more" disabled={pending} onClick={branch.more}>
            Load more subtasks
          </button>
        </li>
      )}
    </>
  );
}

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
  useExpandOnMove(task.id, setExpanded);
  const branch = useBranchChildren(task, orderBy, expanded);
  const { children, setChildren, nextPage, loaded, pending, error } = branch;
  const childListId = useId();
  const path = [...ancestors, task.id];
  const taskChildren = useMemo(() => children.filter((child) => child.kind !== 'step'), [children]);
  // A branch's Steps are part of its count (task.childCount), so an expanded parent shows them too, after its
  // Subtasks, as compact rows. They are never listed on their own, so none is ever already in the view.
  const steps = useMemo(
    () => children.filter((child) => child.kind === 'step' && (showCompleted || !child.completed)),
    [children, showCompleted],
  );
  const eligible = taskChildren.filter((child) => (showCompleted || !child.completed) && !path.includes(child.id));
  // Today/search may already list a dated or matching child independently. Keep that view intact.
  const visible = eligible.filter((child) => !listedIds.has(child.id));
  const actions = row.menuActions;
  const childRow = useChildRow(row, task.id, setChildren);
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
                onDoToday={row.menuActions && (() => void row.menuActions?.doToday(step))}
                onDelete={deleteChild ? (requestId) => deleteChild(step, requestId) : undefined}
              />
            ))}
            <BranchStatus
              branch={branch}
              empty={
                !visible.length && !steps.length && !nextPage
                  ? emptyBranchMessage(eligible.length, children.length)
                  : undefined
              }
            />
            {actions && loaded && !task.completed && (
              <TaskTreeAdd
                parent={task}
                onAdded={(child) => {
                  setChildren((current) =>
                    current.some((item) => item.id === child.id) ? current : [...current, child],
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
