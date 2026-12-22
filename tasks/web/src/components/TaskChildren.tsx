import { useEffect, useRef, useState, type Dispatch, type ReactNode, type RefObject, type SetStateAction } from 'react';
import { Plus } from 'lucide-react';
import { ProgressBar, Select } from '@ziyixi/ui-kit';
import { api, describeError, type Task } from '../api';
import { useLatestRead } from '../useLatestRead';
import { todayDate } from '../dates';
import { taskDropOrder } from '../task-order';
import { takesSteps } from '../task-planning';
import './task-children.css';
import { TaskDragProvider } from './TaskDrag';
import { TaskChildRow } from './TaskChildRow';
import { useDeleteConfirmation } from '../useDeleteConfirmation';
import { DeleteChoice } from './DeleteChoice';

type ChildKind = 'task' | 'step';

interface TaskChildrenProps {
  task: Task;
  timeZone: string;
  busy: boolean;
  onBusy: (value: boolean) => void;
  onError: (message: string) => void;
  onChanged: () => void;
  onOpen: (id: string) => void;
  onDelete: (task: Task) => Promise<void>;
  onComplete: (task: Task) => Promise<string | undefined>;
  /** Puts a step into today's Focus; the notice says so. */
  onDoToday: (task: Task) => void;
}

/**
 * The task's children, read once per task: a child added here joins the list, and a later count (after a save) reads
 * nothing more. GetTask counts the children, so a task without any reads nothing here.
 */
function useChildList(task: Task, onError: (message: string) => void) {
  const [children, setChildren] = useState<Task[]>([]);
  const [page, setPage] = useState('');
  const [reads, setReads] = useState({ id: task.id, onError, enabled: task.childCount > 0 });
  if (reads.id !== task.id || reads.onError !== onError)
    setReads({ id: task.id, onError, enabled: task.childCount > 0 });
  const { loading } = useLatestRead({
    deps: [task.id, onError],
    enabled: reads.enabled,
    read: () => api.listTasks({ parentId: task.id, pageSize: 100, includeCompleted: true }),
    settle: (value) => {
      setChildren(value.tasks);
      setPage(value.nextPageToken);
    },
    onError,
  });
  return { children, setChildren, page, setPage, loading };
}

/** Every write from the children's section: each holds the dialog busy and reports its error there. */
function useChildActions(
  props: TaskChildrenProps,
  list: ReturnType<typeof useChildList>,
  local: { draft: ChildDraft; setDeleting: Dispatch<SetStateAction<string>> },
) {
  const { task, busy, onBusy, onError, onChanged } = props;
  const { draft, setDeleting } = local;
  const { children, setChildren, page, setPage, loading } = list;
  /** Runs `write` with the dialog busy and its error cleared first (unless `quiet`); a failure is reported. */
  async function guarded<T>(write: () => Promise<T>, failed: T, quiet = false): Promise<T> {
    onBusy(true);
    if (!quiet) onError('');
    try {
      return await write();
    } catch (reason) {
      onError(describeError(reason));
      return failed;
    } finally {
      onBusy(false);
    }
  }
  async function add() {
    const { adding, title, minutes, requestId } = draft;
    if (!adding || !title.trim() || busy || loading) return;
    await guarded(async () => {
      const child = await api.createTask({
        requestId,
        taskId: requestId,
        task: {
          title: title.trim(),
          parentId: task.id,
          projectId: task.projectId,
          sectionId: task.sectionId,
          priority: 4,
          kind: adding,
          durationMinutes: adding === 'step' ? minutes : 0,
        },
      });
      setChildren((current) => [...current, child]);
      draft.setTitle('');
      draft.setRequestId(crypto.randomUUID());
      onChanged();
    }, undefined);
  }
  async function finish(child: Task) {
    await guarded(async () => {
      const error = await props.onComplete(child);
      if (error) {
        onError(error);
        return;
      }
      const saved = await api.getTask({ name: child.name });
      setChildren((current) => current.map((value) => (value.id === saved.id ? saved : value)));
      onChanged();
    }, undefined);
  }
  async function remove(child: Task) {
    if (busy) return;
    await guarded(async () => {
      await props.onDelete(child);
      setChildren((current) => current.filter((value) => value.id !== child.id));
      setDeleting('');
      onChanged();
    }, undefined);
  }
  async function more() {
    await guarded(
      async () => {
        const result = await api.listTasks({
          parentId: task.id,
          pageSize: 100,
          pageToken: page,
          includeCompleted: true,
        });
        setChildren((current) => [...current, ...result.tasks]);
        setPage(result.nextPageToken);
      },
      undefined,
      true,
    );
  }
  // feature: task.children.reorder
  async function reorder(moving: Task, target: Task, after: boolean) {
    if (busy || loading || moving.kind !== target.kind) return false;
    const sortOrder = taskDropOrder(
      children.filter((child) => child.kind === moving.kind),
      moving.id,
      target.id,
      after,
    );
    if (sortOrder === undefined || sortOrder === moving.sortOrder) return false;
    return guarded(async () => {
      const saved = await api.updateTask({
        requestId: crypto.randomUUID(),
        etag: moving.etag,
        task: { name: moving.name, sortOrder },
        updateMask: { paths: ['sort_order'] },
      });
      setChildren((current) =>
        current
          .map((child) => (child.id === saved.id ? saved : child))
          .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)),
      );
      onChanged();
      return true;
    }, false);
  }
  return { add, finish, remove, more, reorder };
}

/** The new child's line: its kind while adding, title, step estimate and the request ID a retry reuses. */
interface ChildDraft {
  adding: ChildKind | null;
  title: string;
  setTitle: Dispatch<SetStateAction<string>>;
  minutes: number;
  setMinutes: Dispatch<SetStateAction<number>>;
  requestId: string;
  setRequestId: Dispatch<SetStateAction<string>>;
}

/** The line that adds a step (with its estimate) or a subtask; Enter adds, Escape closes it. */
function ChildComposer({
  kind,
  draft,
  busy,
  loading,
  input,
  close,
  add,
}: {
  kind: ChildKind;
  draft: ChildDraft;
  busy: boolean;
  loading: boolean;
  input: RefObject<HTMLInputElement | null>;
  close: () => void;
  add: () => void;
}) {
  const { title, minutes } = draft;
  return (
    <div className="task-child-add">
      <div className="inline-add">
        <Plus size={15} />
        <input
          ref={input}
          aria-label={kind === 'step' ? 'New step' : 'New subtask'}
          placeholder={kind === 'step' ? 'Add an executable step' : 'Add subtask'}
          value={title}
          disabled={busy}
          onChange={(event) => draft.setTitle(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              close();
            } else if (event.key === 'Enter') {
              event.preventDefault();
              event.stopPropagation();
              add();
            }
          }}
        />
        {kind === 'step' && (
          <Select
            label="Step estimate"
            size="s"
            value={minutes}
            disabled={busy}
            options={[15, 30, 45, 60, 90, 120].map((value) => ({ value, label: `${value}m` }))}
            onChange={draft.setMinutes}
          />
        )}
        <button type="button" className="text-button" disabled={busy || loading || !title.trim()} onClick={add}>
          Add
        </button>
      </div>
    </div>
  );
}

/** One kind's group: its heading with the count and Add, its rows and, while adding, the composer. */
// ui: task.details/children
/** "1 of 3" and a bar (the Mac app's TaskChildrenSection), None without children, … while they load. */
function ChildProgress({
  loading,
  done,
  total,
  kind,
}: {
  loading: boolean;
  done: number;
  total: number;
  kind: ChildKind;
}) {
  if (loading) return <span>…</span>;
  if (!total) return <span>None</span>;
  return (
    <>
      <span>
        {done} of {total}
      </span>
      <span className="task-child-progress">
        <ProgressBar value={done} max={total} label={kind === 'step' ? 'Steps done' : 'Subtasks done'} />
      </span>
    </>
  );
}

function ChildGroup({
  kind,
  rows,
  busy,
  loading,
  today,
  canAdd,
  onAdd,
  onOpen,
  onComplete,
  onDoToday,
  onDelete,
  confirmation,
  composer,
}: {
  kind: ChildKind;
  rows: Task[];
  busy: boolean;
  loading: boolean;
  today: string;
  /** False for steps of a Standalone or Quick task, which is one action of its own (takesSteps). */
  canAdd: boolean;
  onAdd: (trigger: HTMLButtonElement) => void;
  onOpen: (child: Task) => void;
  onComplete: (child: Task) => void;
  onDoToday: (child: Task) => void;
  onDelete: (child: Task) => void;
  /** The delete confirmation, under the child it asks about. */
  confirmation: (child: Task) => ReactNode;
  composer: ReactNode;
}) {
  const done = rows.filter((child) => child.completed).length;
  return (
    <section className="task-child-group" aria-label={kind === 'step' ? 'Steps' : 'Subtasks'}>
      <h3>
        {kind === 'step' ? 'Steps' : 'Subtasks'}
        <ChildProgress loading={loading} done={done} total={rows.length} kind={kind} />
        {/* ui: task.details/children.add */}
        {canAdd && (
          <button
            type="button"
            className="text-button task-child-add-trigger"
            disabled={busy || loading}
            onClick={(event) => onAdd(event.currentTarget)}
          >
            <Plus size={15} />
            {kind === 'step' ? 'Add step' : 'Add subtask'}
          </button>
        )}
      </h3>
      {rows.map((child) => (
        <TaskChildRow
          key={child.id}
          child={child}
          peers={rows}
          busy={busy || loading}
          today={today}
          onOpen={() => onOpen(child)}
          onComplete={() => onComplete(child)}
          onDoToday={() => onDoToday(child)}
          onDelete={() => onDelete(child)}
          confirmation={confirmation(child)}
        />
      ))}
      {composer}
    </section>
  );
}

// feature: task.children
export function TaskChildren(props: TaskChildrenProps) {
  const { task, timeZone, busy, onError } = props;
  const today = todayDate(new Date(), timeZone || undefined);
  const list = useChildList(task, onError);
  const { children, page, loading } = list;
  const [adding, setAdding] = useState<ChildKind | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const addTrigger = useRef<HTMLButtonElement | null>(null);
  const [title, setTitle] = useState('');
  const [minutes, setMinutes] = useState(30);
  const [requestId, setRequestId] = useState<string>(() => crypto.randomUUID());
  const draft: ChildDraft = { adding, title, setTitle, minutes, setMinutes, requestId, setRequestId };
  const [deleting, setDeleting] = useState('');
  const { confirmButton, onKeyDown: confirmKeys } = useDeleteConfirmation(Boolean(deleting), busy, () =>
    setDeleting(''),
  );
  // A successful add renews requestId; return to the re-enabled composer for the next item.
  useEffect(() => {
    if (adding) input.current?.focus();
  }, [adding, requestId]);
  const actions = useChildActions(props, list, { draft, setDeleting });
  return (
    <TaskDragProvider
      onError={onError}
      onDrop={async (moving, target) =>
        target.kind === 'row' ? actions.reorder(moving, target.task, target.position === 'after') : false
      }
    >
      <section className="task-children" aria-label="Subtasks and steps">
        {loading && (
          <span className="visually-hidden" role="status">
            Reading subtasks and steps…
          </span>
        )}
        {(['step', 'task'] as const).map((kind) => (
          <ChildGroup
            key={kind}
            kind={kind}
            rows={children.filter((child) => (child.kind || 'task') === kind)}
            busy={busy}
            loading={loading}
            today={today}
            canAdd={kind === 'task' || takesSteps(task.planningFlags)}
            onAdd={(trigger) => {
              addTrigger.current = trigger;
              if (adding === kind) input.current?.focus();
              else setAdding(kind);
            }}
            onOpen={(child) => props.onOpen(child.id)}
            onComplete={(child) => void actions.finish(child)}
            onDoToday={props.onDoToday}
            onDelete={(child) => setDeleting(child.id)}
            confirmation={(child) =>
              deleting === child.id && (
                <div className="child-delete-confirm" role="alert">
                  <span>
                    Delete this {kind === 'step' ? 'step' : 'subtask'}
                    {child.childCount ? ' and its children' : ''}?
                  </span>
                  <DeleteChoice
                    keep="Keep"
                    remove={`Delete ${kind === 'step' ? 'step' : 'subtask'}`}
                    keepClass="text-button"
                    removeClass="text-button danger"
                    disabled={busy}
                    confirmButton={confirmButton}
                    onKeyDown={confirmKeys}
                    onKeep={() => setDeleting('')}
                    onRemove={() => void actions.remove(child)}
                  />
                </div>
              )
            }
            composer={
              adding === kind && (
                <ChildComposer
                  kind={kind}
                  draft={draft}
                  busy={busy}
                  loading={loading}
                  input={input}
                  close={() => {
                    setAdding(null);
                    addTrigger.current?.focus();
                  }}
                  add={() => void actions.add()}
                />
              )
            }
          />
        ))}
        {page && (
          <button type="button" className="text-button" disabled={busy} onClick={() => void actions.more()}>
            Load more children
          </button>
        )}
      </section>
    </TaskDragProvider>
  );
}
