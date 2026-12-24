import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import { RpcStatusError } from '@ziyixi/proto/http-client';
import type { Project, Section } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import {
  api,
  changedElsewhere,
  describeError,
  EMPTY_CATALOG,
  ReadAgain,
  TASK_EDIT_FIELDS,
  type Catalog,
  type Task,
  type TaskDraft,
} from './api';
import { isPlanning, type Route } from './routes';
import { scheduledDate, scheduledTime } from './task-schedule';
import { NOTICE_MS, UNDO_MS } from './ui-spec';
import type { TypedSchedule } from './task-date-actions';
import { standaloneChanges, type planningChanges } from './task-planning';
import { addedNotice, sameContent, valuesToRestore } from './task-draft';
import { rescheduledNotice } from './task-groups';
import { planToday, type TodayTask } from './task-today';
import { archiveNotice } from './archived';
import { todayDate } from './dates';
import { taskDropOrder } from './task-order';
import type { useTaskView } from './useTaskView';
import type { TaskDropTarget, TaskRowDrop } from './task-drag';
import {
  batchEligible,
  batchKeepsSelection,
  coveringRoots,
  isSubtreeBatchAction,
  restoreMaskPaths,
  type BatchAction,
} from './undo-plan';

/** What a completion writes: the task, by name, under its etag. */
export type { BatchAction };
const BATCH_NOTICES: Record<BatchAction, string> = {
  complete: 'Selected tasks completed',
  move: 'Selected tasks moved',
  date: 'Selected tasks rescheduled',
  deadline: 'Deadline set on selected tasks',
  priority: 'Selected tasks updated',
  label: 'Label added to selected tasks',
  duplicate: 'Selected tasks duplicated',
  delete: 'Selected tasks deleted',
};

/** What a batch says that found nothing to write: its tasks are gone, or are what it would make them. */
function nothingLeft(action: BatchAction): string {
  if (action === 'label') return 'The selected tasks have this label already';
  return action === 'complete'
    ? 'The selected tasks are done or deleted already'
    : 'The selected tasks are deleted already';
}

/** The dates a recurring task's completion moves, as they were before it. */
type CompletionDates = Pick<Task, 'dueDate' | 'dueDatetime' | 'dueTimezone' | 'deadline' | 'leadDays'>;
/** A task as the caller holds it: what its completion needs, and what the completion's Undo puts back. */
export type CompletedTask = Pick<Task, 'id' | 'name' | 'etag'> & CompletionDates;

// The notice's times are shared with the Mac app (ui-spec.ts, tasks/parity/fixtures/ui.json).
export { NOTICE_MS, UNDO_MS } from './ui-spec';
/** The Undo a notice offers: `notice` is the text it belongs to, `run` reverses the action. */
interface UndoOffer {
  notice: string;
  run: () => Promise<void>;
  /** A task the notice offers to open: one that was just added, wherever it went. */
  taskId?: string;
}
type TaskValues = Partial<TaskDraft & Pick<Task, 'sortOrder' | 'leadDays' | 'stage' | 'area' | 'planningFlags'>>;
/**
 * The write that puts `before`'s values of `fields` back over `after` (the action's result, for its etag). Clearing a
 * deadline also clears its start-ahead days, so a deadline's undo brings those back too.
 */
function restoreWrite(before: TaskValues, after: Task, values: TaskValues, undoCompletionId?: string) {
  const keys = Object.keys(values) as (keyof TaskValues)[];
  const paths = restoreMaskPaths(keys.map((key) => key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)));
  if (paths.includes('lead_days') && !keys.includes('leadDays')) keys.push('leadDays');
  return () =>
    api
      .updateTask({
        requestId: crypto.randomUUID(),
        etag: after.etag,
        ...(undoCompletionId === undefined ? {} : { undoCompletionId }),
        task: {
          name: after.name,
          etag: after.etag,
          ...Object.fromEntries(keys.map((key) => [key, before[key]])),
        },
        updateMask: { paths },
      })
      .then(() => undefined);
}
interface WrittenCompletion {
  task: Task;
  requestId: string;
}

/** The notice keeps the original request ID. Undo withdraws only that occurrence and restores its Focus day. */
function restoreCompletion(
  before: CompletionDates,
  { task: after, requestId: undoCompletionId }: WrittenCompletion,
  focusDay = '',
) {
  if (after.completed)
    return () =>
      api
        .reopenTask({
          name: after.name,
          etag: after.etag,
          undoCompletionId,
          requestId: crypto.randomUUID(),
        })
        .then(() => undefined);
  const restoreDates = restoreWrite(
    before,
    after,
    {
      dueDate: before.dueDate,
      dueDatetime: before.dueDatetime,
      dueTimezone: before.dueTimezone,
      deadline: before.deadline,
    },
    undoCompletionId,
  );
  return async () => {
    await restoreDates();
    if (!focusDay) return;
    const { days } = await api.listFocusDays({ startDay: focusDay, endDay: focusDay });
    if (days.some((day) => day.doneTaskIds.includes(after.id)))
      await api.moveFocusStep({
        requestId: crypto.randomUUID(),
        taskId: after.id,
        sourceDay: focusDay,
        destinationDay: focusDay,
      });
  };
}

/** The task view the actions write through. */
type TaskList = ReturnType<typeof useTaskView>;
type Setter<T> = Dispatch<SetStateAction<T>>;
/** What the action groups share: the view, the page, the notice line, the busy rows and the revisions. */
interface ActionContext {
  list: TaskList;
  /** The page at render time, for writes that read it as they were issued. */
  routePage: Route['page'];
  /** The page now, for writes that read it when they are confirmed. */
  page: RefObject<Route['page']>;
  setNotice: Setter<string>;
  offerUndo: (message: string, run: () => Promise<void>, taskId?: string) => void;
  catalog: Catalog;
  taskChanged: () => void;
  /** Reads the counts, Plan and the list shown again. */
  readAgain: () => Promise<void>;
  /** Runs a write; refused because its task changed elsewhere, it reads again first and says so (ReadAgain). */
  guarded: <T>(write: () => Promise<T>) => Promise<T>;
  setBusyIds: Setter<ReadonlySet<string>>;
  /** Takes a task that was completed or deleted by itself out of the selection, which no longer shows it. */
  deselect: (id: string) => void;
}

/**
 * How long a write whose answer was lost is retried under its first request ID, so it is not done twice. Later the
 * same action on the task is the owner's next one, such as a daily task's tick on the next day.
 */
const RETRY_MS = 5 * 60_000;
/** A write whose answer has not come yet, or was lost. */
interface KeptRequest {
  requestId: string;
  etag: string;
  at: number;
}

/** Whether a write on `page` re-reads the task list: Plan, Focus and the catalog have no list. */
function showsList(page: Route['page']) {
  return !isPlanning(page) && page !== 'catalog';
}
function markBusy(setBusyIds: Setter<ReadonlySet<string>>, id: string) {
  setBusyIds((current) => new Set([...current, id]));
}
function clearBusy(setBusyIds: Setter<ReadonlySet<string>>, id: string) {
  setBusyIds((current) => new Set([...current].filter((item) => item !== id)));
}

export interface NoticeOptions {
  taskId?: string;
  failed?: boolean;
}
interface NoticeState extends NoticeOptions {
  notice: string;
  offer: UndoOffer | null;
}
/**
 * The notice line and the Undo it may offer. A different notice, or its Dismiss, withdraws the Undo. A notice goes by
 * itself after NOTICE_MS, or UNDO_MS with Undo (the Undo with it), unless the pointer or focus is on it.
 */
function useNotice() {
  const [state, setState] = useState<NoticeState>({ notice: '', offer: null });
  // The notice the owner is on; a newer notice is not held.
  const [held, setHeld] = useState<NoticeState | null>(null);
  const setNotice = useCallback<Setter<string>>((next) => {
    setState((current) => {
      const notice = typeof next === 'function' ? next(current.notice) : next;
      return { notice, offer: current.offer?.notice === notice ? current.offer : null };
    });
  }, []);
  /** Shows `message` with Undo (and Open, for `taskId`) for a while; the next notice, or its Dismiss, withdraws it. */
  const offerUndo = useCallback((message: string, run: () => Promise<void>, taskId?: string) => {
    setState({ notice: message, offer: { notice: message, run, taskId } });
  }, []);
  /** A mail action can open the resulting task, but filing has no inverse. */
  const report = useCallback((notice: string, options?: NoticeOptions) => {
    setState({ notice, offer: null, ...options });
  }, []);
  const holding = held === state;
  useEffect(() => {
    if (!state.notice || holding) return;
    const timer = window.setTimeout(
      () => setState((current) => (current === state ? { notice: '', offer: null } : current)),
      state.offer ? UNDO_MS : NOTICE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [state, holding]);
  /** The offered Undo, withdrawn with the notice; nothing when none is offered. */
  function takeUndo() {
    const offer = state.offer;
    if (!offer) return undefined;
    setState({ notice: '', offer: null });
    return offer;
  }
  return {
    notice: state.notice,
    setNotice,
    offerUndo,
    canUndo: state.offer !== null && state.offer.notice === state.notice,
    noticeTask: state.offer?.taskId ?? state.taskId,
    noticeFailed: state.failed,
    report,
    takeUndo,
    /** The pointer or focus is on the notice (true) or has left it (false). */
    holdNotice: (on: boolean) => setHeld(on ? state : null),
  };
}

/** Saving, adding and deleting tasks from the dialog and the list. */
function useTaskWrites(context: ActionContext) {
  const { list, routePage, setNotice, offerUndo, taskChanged, catalog } = context;
  /** The notice of a confirmed save, with the Undo that puts back what it changed or deletes what it added. */
  function saved(task: Task, original?: Task) {
    if (!original) {
      const undo = () => api.deleteTask({ name: task.name, etag: task.etag, requestId: crypto.randomUUID() });
      offerUndo(addedNotice(task, catalog), () => undo().then(() => undefined), task.id);
      return;
    }
    const values = valuesToRestore(original, task);
    if (Object.keys(values).length) offerUndo('Task saved', restoreWrite(original, task, values));
    else setNotice('Task saved');
  }
  /**
   * One write of the task: its content and the planning paths the dialog changed (`planning`). It answers once the
   * write is confirmed; the view is read again behind it.
   */
  async function saveTask(
    draft: TaskDraft,
    original?: Task,
    requestId: string = crypto.randomUUID(),
    planning?: ReturnType<typeof planningChanges>,
  ) {
    const planned = planning ?? { paths: [], values: {} };
    // Steps inherit their parent's goal. Never serialize a direct assignment for them.
    const { keyResultId, ...content } = draft;
    const writable =
      draft.kind === 'step'
        ? content
        : {
            ...content,
            keyResultId: keyResultId ?? original?.keyResultId ?? '',
          };
    if (original && !planned.paths.length && sameContent(writable, original)) {
      setNotice('Task saved');
      return original;
    }
    const task = original
      ? await api
          .updateTask({
            requestId,
            etag: original.etag,
            task: {
              ...writable,
              ...planned.values,
              name: original.name,
              etag: original.etag,
            },
            updateMask: {
              paths: [
                ...TASK_EDIT_FIELDS.filter((field) => field !== 'key_result_id' || draft.kind !== 'step'),
                ...planned.paths,
              ],
            },
          })
          .catch((reason: unknown) => {
            // The form puts its changes over what the task is now (task-merge.ts); the view behind it shows that too.
            if (changedElsewhere(reason)) void context.readAgain();
            throw reason;
          })
      : await api.createTask({
          requestId,
          taskId: requestId,
          task: { ...writable, ...planned.values },
        });
    taskChanged();
    if (original) list.replace(task);
    saved(task, original);
    // Membership can change with date, labels or parent. Re-read this bounded view only.
    if (showsList(routePage)) void list.refresh();
    return task;
  }
  async function deleteTask(task: Task, requestId: string = crypto.randomUUID()) {
    await context.guarded(() => api.deleteTask({ name: task.name, etag: task.etag, requestId }));
    taskChanged();
    list.remove(task.id);
    context.deselect(task.id);
    offerUndo('Task deleted', () =>
      api.undeleteTask({ name: task.name, requestId: crypto.randomUUID() }).then(() => undefined),
    );
    // A deleted subtask or step changes its parent's counts, which only a re-read of the view shows.
    if (task.parentId && showsList(routePage)) await list.refresh();
  }
  /**
   * Tasks created together from pasted lines, each under the request ID its line keeps, so a retry after a failure
   * creates none twice. One read of the view afterwards; Undo deletes them.
   */
  async function addTasks(
    drafts: readonly { draft: TaskDraft; requestId: string }[],
    planning?: ReturnType<typeof planningChanges>,
  ) {
    const planned = planning ?? { paths: [], values: {} };
    const created: Task[] = [];
    try {
      for (const { draft, requestId } of drafts) {
        const { keyResultId, ...content } = draft;
        const writable = draft.kind === 'step' ? content : { ...content, keyResultId: keyResultId ?? '' };
        created.push(
          await api.createTask({
            requestId,
            taskId: requestId,
            task: { ...writable, ...planned.values },
          }),
        );
      }
    } finally {
      if (created.length) {
        taskChanged();
        offerUndo(`${created.length} ${created.length === 1 ? 'task' : 'tasks'} added`, async () => {
          for (const task of created.toReversed())
            await api.deleteTask({
              name: task.name,
              etag: task.etag,
              requestId: crypto.randomUUID(),
            });
        });
        if (showsList(routePage)) await list.refresh();
      }
    }
  }
  /** A subtask or step added from a list's expanded branch: its parent's counts change. */
  function childAdded() {
    taskChanged();
    setNotice('Task added');
    if (showsList(routePage)) void list.refresh();
  }
  return { saveTask, deleteTask, addTasks, childAdded };
}

/** Completing and reopening tasks, from the list and from Plan and Focus. */
function useCompletion(context: ActionContext, setMutationRevision: Setter<number>) {
  const { page, setNotice, offerUndo, taskChanged, guarded, setBusyIds, deselect } = context;
  const { replace, remove, refresh } = context.list;
  const completionRequests = useRef(new Map<string, KeptRequest>());
  /**
   * Completes or reopens the task. A completion from Plan or Focus brings its request ID and Focus day, whose
   * queue Tasks settles in the same write; the task list sends no day, which Tasks reads as its today.
   */
  const writeCompletion = useCallback(
    async (task: CompletedTask, reopen = false, requestId?: string, focusDay?: string) => {
      const action = reopen ? 'reopen' : 'complete';
      const key = `${requestId ? 'queued' : action}:${task.id}`;
      let completion = completionRequests.current.get(key);
      const retried =
        completion &&
        (requestId
          ? completion.requestId === requestId
          : completion.etag === task.etag || Date.now() - completion.at < RETRY_MS);
      if (!completion || !retried) {
        completion = {
          requestId: requestId || crypto.randomUUID(),
          etag: task.etag,
          at: Date.now(),
        };
        completionRequests.current.set(key, completion);
      }
      try {
        const write = {
          name: task.name,
          etag: completion.etag,
          requestId: completion.requestId,
        };
        const result = reopen ? await api.reopenTask(write) : await api.completeTask({ ...write, focusDay });
        // Planning views supply one identity per queued operation; retain only the latest baseline per task.
        if (!requestId) completionRequests.current.delete(key);
        return { task: result, requestId: completion.requestId };
      } catch (error) {
        if (error instanceof RpcStatusError && [400, 409].includes(error.status.httpStatus))
          completionRequests.current.delete(key);
        throw error;
      }
    },
    [],
  );
  /** `planned` is a completion from Plan or Focus, with its request ID and Focus day. Each completion offers Undo. */
  const applyCompletion = useCallback(
    async (
      task: CompletedTask,
      reopen: boolean,
      planned?: { requestId: string; focusDay?: string },
    ): Promise<string | undefined> => {
      markBusy(setBusyIds, task.id);
      setNotice('');
      try {
        const written = await guarded(() => writeCompletion(task, reopen, planned?.requestId, planned?.focusDay));
        const result = written.task;
        if (planned) setMutationRevision((revision) => revision + 1);
        else taskChanged();
        if (result.completed === (page.current === 'completed')) replace(result);
        else remove(task.id);
        if (!reopen) deselect(task.id);
        if (showsList(page.current)) await refresh();
        if (reopen) setNotice('Task reopened');
        else
          offerUndo(
            result.recurrence ? 'Occurrence completed · next date scheduled' : 'Task completed',
            restoreCompletion(task, written, planned?.focusDay),
          );
        return undefined;
      } catch (reason) {
        const message = describeError(reason);
        setNotice(message);
        return message;
      } finally {
        clearBusy(setBusyIds, task.id);
      }
    },
    [
      page,
      replace,
      remove,
      refresh,
      setBusyIds,
      setNotice,
      setMutationRevision,
      taskChanged,
      guarded,
      writeCompletion,
      offerUndo,
      deselect,
    ],
  );
  function complete(task: Task) {
    return applyCompletion(task, task.completed);
  }
  const finishTask = useCallback(
    (task: CompletedTask, requestId: string, focusDay?: string) =>
      applyCompletion(task, false, { requestId, focusDay }),
    [applyCompletion],
  );
  return { writeCompletion, complete, finishTask };
}

/** The narrow edits of one task from its row and menu: each notice offers Undo. */
function useTaskEdits(context: ActionContext) {
  const { list, setNotice, offerUndo, taskChanged, guarded, setBusyIds } = context;
  const duplicateRequests = useRef(new Map<string, KeptRequest>());
  /** One narrow write from the list; its notice (`message`) offers Undo. */
  async function patchTask(task: Task, values: TaskValues, fields: string[], message = 'Task updated') {
    markBusy(setBusyIds, task.id);
    setNotice('');
    try {
      const result = await guarded(() =>
        api.updateTask({
          requestId: crypto.randomUUID(),
          etag: task.etag,
          task: { name: task.name, ...values },
          updateMask: { paths: fields },
        }),
      );
      taskChanged();
      list.replace(result);
      await list.refresh();
      offerUndo(message, restoreWrite(task, result, values));
    } catch (reason) {
      setNotice(describeError(reason));
      throw reason;
    } finally {
      clearBusy(setBusyIds, task.id);
    }
  }
  function setPriority(task: Task, priority: number) {
    return patchTask(task, { priority }, ['priority']);
  }
  async function scheduleTask(task: Task, date: string, timeZone: string) {
    const zone = task.dueTimezone || timeZone;
    const schedule = await scheduledDate(date, scheduledTime(task.dueDatetime, zone), zone);
    return patchTask(task, { ...schedule, ...(!date ? { recurrence: '' } : {}) }, [
      'due_date',
      'due_datetime',
      'due_timezone',
      ...(!date ? ['recurrence'] : []),
    ]);
  }
  /** A typed date from the row's menu; `keepTime` makes the task Standalone in the same write, to keep its time. */
  function saveTypedSchedule(task: Task, { values, dropped }: TypedSchedule, keepTime = false) {
    const fields = ['due_date', 'due_datetime', 'due_timezone', 'recurrence'];
    if (!keepTime || !dropped) return patchTask(task, values, fields);
    const { dueDatetime, dueTimezone } = dropped;
    const { planningFlags } = standaloneChanges(task).values;
    return patchTask(task, { ...values, dueDatetime, dueTimezone, planningFlags }, [...fields, 'planning_flags']);
  }
  /** Clearing the deadline clears its start-ahead days in the same write. */
  function setDeadline(task: Task, deadline: string) {
    return patchTask(task, { deadline }, ['deadline']);
  }
  function moveTask(task: Task, projectId: string, sectionId: string) {
    return patchTask(
      task,
      {
        projectId,
        sectionId,
        parentId: task.projectId === projectId ? task.parentId : '',
      },
      ['project_id', 'section_id', 'parent_id'],
    );
  }
  /** Answers what its notice says, as Copy link does. */
  async function duplicateTask(task: Task): Promise<string> {
    markBusy(setBusyIds, task.id);
    setNotice('');
    try {
      let request = duplicateRequests.current.get(task.id);
      if (!request || Date.now() - request.at >= RETRY_MS) {
        request = { requestId: crypto.randomUUID(), etag: task.etag, at: Date.now() };
        duplicateRequests.current.set(task.id, request);
      }
      const { etag, requestId } = request;
      await guarded(() => api.duplicateTask({ name: task.name, etag, requestId }));
      duplicateRequests.current.delete(task.id);
      taskChanged();
      await list.refresh();
      setNotice('Task duplicated');
      return 'Task duplicated';
    } catch (reason) {
      if (reason instanceof ReadAgain || (reason instanceof RpcStatusError && reason.status.httpStatus < 500))
        duplicateRequests.current.delete(task.id);
      setNotice(describeError(reason));
      return describeError(reason);
    } finally {
      clearBusy(setBusyIds, task.id);
    }
  }
  async function copyTaskLink(task: Task): Promise<string> {
    let message = 'Task link copied';
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/?task=${encodeURIComponent(task.id)}`);
    } catch {
      message = 'Could not copy the link. Open the task and copy its address.';
    }
    setNotice(message);
    return message;
  }
  return {
    patchTask,
    setPriority,
    scheduleTask,
    saveTypedSchedule,
    setDeadline,
    moveTask,
    duplicateTask,
    copyTaskLink,
  };
}

/** A write that reverses one confirmed write of a batch. */
type Reversal = () => Promise<void>;

/**
 * The tasks a batch writes: each selected task's topmost selected ancestor stands for it (writing a covered
 * descendant again would only fail on its now stale etag). Answers each written task's ID with the selected IDs it
 * covers. An ancestor that is not one of the list's rows, such as Today's undated middle parent, is read once per
 * batch, before any write.
 */
async function coveringTasks(
  chosen: readonly Task[],
  known: readonly Task[],
  options: { subtree: boolean },
): Promise<Map<string, string[]>> {
  const byId = new Map([...known, ...chosen].map((task) => [task.id, task]));
  const ancestor = async (id: string) => {
    if (!id) return undefined;
    const found = byId.get(id);
    if (found) return found;
    const read = await api.getTask({ name: `tasks/${id}` });
    byId.set(id, read);
    return read;
  };
  if (options.subtree && chosen.length > 1) {
    for (const task of chosen) {
      let parent = await ancestor(task.parentId);
      for (let depth = 0; parent && depth < 32; depth++) parent = await ancestor(parent.parentId);
    }
  }
  return coveringRoots(
    chosen.map((task) => task.id),
    (id) => byId.get(id)?.parentId || undefined,
    options.subtree,
  ).covered;
}

/**
 * The tasks of `ids` that a batch still has something to do for: the list's row, or one read of a subtask selected in
 * an expanded branch, which is not one of the rows. A task that is gone, or that `action` completes and is complete
 * already, is left out, so it does not stop the rest.
 */
async function batchTasks(ids: readonly string[], rows: readonly Task[], action: BatchAction): Promise<Task[]> {
  const found = await Promise.all(
    ids.map(async (id) => {
      try {
        return rows.find((task) => task.id === id) ?? (await api.getTask({ name: `tasks/${id}` }));
      } catch (reason) {
        if (reason instanceof RpcStatusError && reason.status.httpStatus === 404) return undefined;
        throw reason;
      }
    }),
  );
  return found.filter((task): task is Task => batchEligible(action, task?.completed));
}

/** A batch's write of one task's fields; answers the write that reverses it. */
async function writeFields(task: Task, values: TaskValues, paths: string[]): Promise<Reversal> {
  const result = await api.updateTask({
    etag: task.etag,
    task: { name: task.name, etag: task.etag, ...values },
    updateMask: { paths },
    requestId: crypto.randomUUID(),
  });
  return restoreWrite(task, result, values);
}

/**
 * A copy goes in right after its source, which renumbers the siblings after it; an earlier copy in this batch may
 * have changed this task's etag, so the copy is made from a fresh read.
 */
async function duplicateFresh(task: Task): Promise<Reversal> {
  const source = await api.getTask({ name: task.name });
  const copy = await api.duplicateTask({
    name: source.name,
    etag: source.etag,
    requestId: crypto.randomUUID(),
  });
  // A later copy in the batch may renumber this one too, so its Undo deletes it at its current etag.
  return async () => {
    const current = await api.getTask({ name: copy.name });
    await api.deleteTask({
      name: current.name,
      etag: current.etag,
      requestId: crypto.randomUUID(),
    });
  };
}

/** A timed step keeps its clock on the new day, as the row menu's date does; no date clears its repeat. */
async function rescheduleFields(task: Task, date: string, timeZone: string): Promise<Reversal> {
  const zone = task.dueTimezone || timeZone;
  const schedule = await scheduledDate(date, scheduledTime(task.dueDatetime, zone), zone);
  return writeFields(task, { ...schedule, ...(!date ? { recurrence: '' } : {}) }, [
    'due_date',
    'due_datetime',
    'due_timezone',
    ...(!date ? ['recurrence'] : []),
  ]);
}

/** One task's write in a batch; answers the write that reverses it, or nothing when nothing was written. */
async function writeBatch(
  task: Task,
  job: Omit<BatchJob, 'notice'>,
  writeCompletion: (task: CompletedTask) => Promise<WrittenCompletion>,
): Promise<Reversal | undefined> {
  const { action, value, sectionId = '' } = job;
  switch (action) {
    case 'complete':
      return restoreCompletion(task, await writeCompletion(task));
    case 'delete':
      await api.deleteTask({
        name: task.name,
        etag: task.etag,
        requestId: crypto.randomUUID(),
      });
      return () => api.undeleteTask({ name: task.name, requestId: crypto.randomUUID() }).then(() => undefined);
    case 'move':
      return writeFields(task, { projectId: String(value), sectionId, parentId: '' }, [
        'project_id',
        'section_id',
        'parent_id',
      ]);
    case 'priority':
      return writeFields(task, { priority: Number(value) }, ['priority']);
    case 'deadline':
      return writeFields(task, { deadline: String(value) }, ['deadline']);
    case 'duplicate':
      return duplicateFresh(task);
    case 'label':
      if (task.labelIds.includes(String(value))) return undefined;
      return writeFields(task, { labelIds: [...task.labelIds, String(value)] }, ['label_ids']);
    default:
      return rescheduleFields(task, String(value), job.timeZone);
  }
}

/** What a batch does: the action with its value (see `batch`) and the view's time zone, and the notice it ends with. */
interface BatchJob {
  action: BatchAction;
  value: string | number;
  /** The section of a move's project. */
  sectionId?: string;
  timeZone: string;
  notice: string;
}

/** One action on every selected task, or a new date for a group of tasks, with one Undo for all of it. */
function useBatch(
  context: ActionContext,
  selection: { selected: ReadonlySet<string>; setSelected: Setter<ReadonlySet<string>> },
  writeCompletion: (task: CompletedTask) => Promise<WrittenCompletion>,
) {
  const { list, setNotice, offerUndo, taskChanged, setBusyIds } = context;
  const { selected, setSelected } = selection;
  async function run(ids: readonly string[], { notice, ...job }: BatchJob) {
    if (!ids.length) return;
    const { action } = job;
    setBusyIds(new Set(ids));
    setNotice('');
    // Completing, moving, duplicating or deleting a task changes or copies its descendants too; the other edits are
    // each task's own.
    const subtree = isSubtreeBatchAction(action);
    // Rescheduled, completed, moved, duplicated and deleted tasks leave the selection; a deadline, priority or
    // label change keeps it for the next edit.
    const keepsSelection = batchKeepsSelection(action);
    // Each confirmed write's reversal, so Undo also covers the part of a batch that ran before a failure.
    const reversals: Reversal[] = [];
    const undoAll = async () => {
      for (const reverse of reversals.toReversed()) await reverse();
    };
    try {
      const chosen = await batchTasks(ids, list.tasks, action);
      const over = ids.filter((id) => !chosen.some((task) => task.id === id));
      if (over.length) setSelected((current) => new Set([...current].filter((id) => !over.includes(id))));
      const covered = await coveringTasks(chosen, list.tasks, { subtree });
      for (const task of chosen.filter((item) => covered.has(item.id))) {
        const reverse = await writeBatch(task, job, writeCompletion);
        if (reverse) reversals.push(reverse);
        if (keepsSelection) continue;
        const done = covered.get(task.id) ?? [task.id];
        setSelected((current) => new Set([...current].filter((id) => !done.includes(id))));
      }
      const left = over.length ? ` (${over.length} ${over.length === 1 ? 'was' : 'were'} deleted or done already)` : '';
      if (reversals.length) offerUndo(notice + left, undoAll);
      else setNotice(nothingLeft(action));
    } catch (reason) {
      const message = describeError(changedElsewhere(reason) ? new ReadAgain() : reason);
      if (reversals.length) offerUndo(message, undoAll);
      else setNotice(message);
    } finally {
      taskChanged();
      await list.refresh();
      // The bar stays busy until the rows carry their new etags, so a next bulk action on a kept selection never
      // writes over a stale one.
      setBusyIds(new Set());
    }
  }
  /**
   * `value` is the destination project (move), date (date, "" clears it), deadline (deadline, "" clears it),
   * priority (priority) or label (label); `timeZone` is the view's, for a timed step's clock; `sectionId` is the
   * section of the destination project.
   */
  function batch(action: BatchAction, value: string | number = '', timeZone = '', sectionId = '') {
    return run([...selected], { action, value, timeZone, sectionId, notice: BATCH_NOTICES[action] });
  }
  // feature: task.reschedule-overdue
  /** Every overdue task of a group to `date` ("" clears it), without selecting them. */
  function rescheduleOverdue(ids: readonly string[], date: string, timeZone = '') {
    return run(ids, { action: 'date', value: date, timeZone, notice: rescheduledNotice(ids.length) });
  }
  return { batch, rescheduleOverdue };
}

/** What a drop needs besides the shared context: the selection, today, the list's order and the edits. */
interface DropOptions {
  selected: ReadonlySet<string>;
  today: string;
  orderBy: string;
  batch: ReturnType<typeof useBatch>['batch'];
  edits: ReturnType<typeof useTaskEdits>;
}

/** The sort order a task dropped on a row takes: first inside it, or between its siblings. */
async function dropOrder(task: Task, target: TaskRowDrop): Promise<number | undefined> {
  if (target.position === 'inside') {
    // Insert first, including when this parent's children have never been expanded.
    const children = await api.listTasks({
      parentId: target.task.id,
      pageSize: 1,
      orderBy: 'sort_order',
      includeCompleted: true,
    });
    return (children.tasks[0]?.sortOrder ?? 0) - 1;
  }
  const siblings = target.peers
    .filter(
      (item) =>
        item.parentId === target.task.parentId &&
        item.sectionId === target.task.sectionId &&
        item.projectId === target.task.projectId,
    )
    .sort((left, right) => (left.sortOrder ?? 0) - (right.sortOrder ?? 0));
  return taskDropOrder(siblings, task.id, target.task.id, target.position === 'after');
}

/** Drags onto the sidebar, Upcoming's days and the list's rows. */
function useTaskDrops(context: ActionContext, options: DropOptions) {
  const { list, setNotice } = context;
  const { selected, today, orderBy, batch } = options;
  const { patchTask, scheduleTask } = options.edits;
  async function dropOnCategory(id: string, target: TaskDropTarget, timeZone: string) {
    // A selected row dragged with others selected carries the whole selection, as one batch.
    if (selected.has(id) && selected.size > 1) {
      if (target.page === 'today') await batch('date', today, timeZone);
      else if (target.page === 'label') await batch('label', target.id);
      else await batch('move', target.page === 'project' ? target.id : '');
      return;
    }
    try {
      const task = await api.getTask({ name: `tasks/${id}` });
      if (target.page === 'today') {
        await scheduleTask(task, today, timeZone);
      } else if (target.page === 'label') {
        if (task.labelIds.includes(target.id)) {
          setNotice('Label already applied');
          return;
        }
        await patchTask(task, { labelIds: [...task.labelIds, target.id] }, ['label_ids']);
      } else {
        await patchTask(
          task,
          {
            projectId: target.page === 'project' ? target.id : '',
            sectionId: '',
            parentId: '',
          },
          ['project_id', 'section_id', 'parent_id'],
        );
      }
    } catch (reason) {
      setNotice(describeError(reason));
    }
  }
  /**
   * A task dropped on a day of Upcoming's board: that date, at the same clock time for a timed task. A selected task
   * dragged with others selected carries the whole selection.
   */
  async function dropOnDay(task: Task, date: string, timeZone: string) {
    if (selected.has(task.id) && selected.size > 1) {
      await batch('date', date, timeZone);
      return true;
    }
    if ((task.dueDate || task.dueDatetime.slice(0, 10)) === date) return false;
    await scheduleTask(task, date, timeZone);
    return true;
  }
  async function dropInList(task: Task, target: TaskRowDrop) {
    if (task.id === target.task.id) return false;
    const inside = target.position === 'inside';
    const parentId = inside ? target.task.id : target.task.parentId;
    const sameGroup =
      task.parentId === parentId &&
      task.projectId === target.task.projectId &&
      task.sectionId === target.task.sectionId;
    if (inside && sameGroup) return false;
    if (!inside && sameGroup && orderBy !== 'sort_order') {
      setNotice('Choose Custom order before dragging tasks.');
      return false;
    }
    const sortOrder = await dropOrder(task, target);
    if (sortOrder === undefined || (sameGroup && sortOrder === task.sortOrder)) return false;
    await patchTask(
      task,
      {
        parentId,
        projectId: target.task.projectId,
        sectionId: target.task.sectionId,
        sortOrder,
      },
      ['parent_id', 'project_id', 'section_id', 'sort_order'],
    );
    return true;
  }
  /** A task dropped on a section without rows goes into it. */
  async function dropInSection(task: Task, { id, projectId }: Section) {
    await patchTask(task, { parentId: '', projectId, sectionId: id }, ['parent_id', 'project_id', 'section_id']);
    return true;
  }
  async function detach(task: Task) {
    if (!task.parentId || task.kind === 'step') return false;
    const sortOrder =
      Math.max(
        0,
        ...list.tasks
          .filter(
            (other) => !other.parentId && other.projectId === task.projectId && other.sectionId === task.sectionId,
          )
          .map((other) => other.sortOrder ?? 0),
      ) + 1;
    await patchTask(task, { parentId: '', sortOrder }, ['parent_id', 'sort_order'], 'Task moved out of its parent');
    return true;
  }
  return { dropOnCategory, dropOnDay, dropInList, dropInSection, detach };
}

/** "Do today in Focus", from the lists and details, and from Focus' empty day. */
function useToday(context: ActionContext, today: RefObject<string>, setMutationRevision: Setter<number>) {
  const { page, setNotice, offerUndo, taskChanged, readAgain, setBusyIds } = context;
  const { refresh } = context.list;
  // feature: task.do-today
  /** Answers what its notice says. `planned`: Focus asked, and reads its own write back. */
  const planTask = useCallback(
    async (task: TodayTask, planned = false): Promise<{ told: string; refused?: boolean }> => {
      markBusy(setBusyIds, task.id);
      setNotice('');
      try {
        const { notice, undo } = await planToday(task, today.current);
        if (!undo) {
          setNotice(notice);
          return { told: notice };
        }
        if (planned) setMutationRevision((revision) => revision + 1);
        else taskChanged();
        // The task may have become Standalone, which its row's next write needs to know.
        if (showsList(page.current)) await refresh();
        offerUndo(notice, undo);
        return { told: notice };
      } catch (reason) {
        // So does a refused one, which became Standalone and went back.
        await readAgain();
        const message = describeError(changedElsewhere(reason) ? new ReadAgain() : reason);
        setNotice(message);
        return { told: message, refused: true };
      } finally {
        clearBusy(setBusyIds, task.id);
      }
    },
    [today, page, refresh, setBusyIds, setNotice, offerUndo, setMutationRevision, taskChanged, readAgain],
  );
  const doToday = (task: Task) =>
    planTask({ ...task, openChildren: task.childCount > task.completedChildCount }).then(({ told }) => told);
  /** Answers why it failed. */
  const planFromFocus = useCallback(
    (task: TodayTask) => planTask(task, true).then(({ told, refused }) => (refused ? told : undefined)),
    [planTask],
  );
  return { doToday, planFromFocus };
}

/** Archives a project, or brings an archived one back; the notice says what went with it and offers Undo. */
function useArchive({ catalog, guarded, offerUndo, readAgain, setNotice }: ActionContext) {
  async function write(project: Project, etag: string, archived: boolean) {
    const saved = await api.updateProject({
      etag,
      requestId: crypto.randomUUID(),
      project: { name: project.name, archived },
      updateMask: { paths: ['archived'] },
    });
    return saved.etag;
  }
  return async (project: Project) => {
    try {
      const etag = await guarded(() => write(project, project.etag, !project.archived));
      await readAgain();
      offerUndo(archiveNotice(catalog.projects, project), async () => {
        await write(project, etag, project.archived);
      });
    } catch (reason) {
      setNotice(describeError(reason));
    }
  };
}

// feature: task.complete
// feature: task.delete
// feature: task.undo
export function useTaskActions(
  route: Route,
  orderBy: string,
  list: TaskList,
  today = todayDate(),
  catalog = EMPTY_CATALOG,
) {
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const { takeUndo, ...notices } = useNotice();
  const { setNotice } = notices;
  // Every confirmed write, after which the sidebar's counts are read again.
  const [mutationRevision, setMutationRevision] = useState(0);
  // The writes Plan and Focus did not issue, after which they read again. They read their own writes back
  // themselves, so a completion from Plan is read once, not again for this revision.
  const [planRevision, setPlanRevision] = useState(0);
  // Read when a write is made or confirmed, so the actions Plan holds keep one identity: a new finishTask or
  // planFromFocus would make Plan read again when the owner switches between Plan and Focus, and when the catalog
  // brings the account's time zone, whose day may differ.
  const page = useRef(route.page);
  const day = useRef(today);
  useLayoutEffect(() => {
    page.current = route.page;
    day.current = today;
  });
  const taskChanged = useCallback(() => {
    setMutationRevision((revision) => revision + 1);
    setPlanRevision((revision) => revision + 1);
  }, []);
  const { refresh } = list;
  const readAgain = useCallback(async () => {
    taskChanged();
    if (showsList(page.current)) await refresh();
  }, [taskChanged, refresh]);
  const guarded = useCallback(
    async <T>(write: () => Promise<T>): Promise<T> => {
      try {
        return await write();
      } catch (reason) {
        if (!changedElsewhere(reason)) throw reason;
        await readAgain();
        throw new ReadAgain();
      }
    },
    [readAgain],
  );
  const deselect = useCallback(
    (id: string) =>
      setSelected((current) => (current.has(id) ? new Set([...current].filter((item) => item !== id)) : current)),
    [],
  );
  const context: ActionContext = {
    list,
    catalog,
    routePage: route.page,
    page,
    ...notices,
    taskChanged,
    readAgain,
    guarded,
    setBusyIds,
    deselect,
  };
  const writes = useTaskWrites(context);
  const { writeCompletion, ...completion } = useCompletion(context, setMutationRevision);
  const edits = useTaskEdits(context);
  const todayActions = useToday(context, day, setMutationRevision);
  const { batch, rescheduleOverdue } = useBatch(context, { selected, setSelected }, writeCompletion);
  const archiveProject = useArchive(context);
  const drops = useTaskDrops(context, { selected, today, orderBy, batch, edits });
  /** Answers what its notice says. */
  async function undo(): Promise<string> {
    const offer = takeUndo();
    if (!offer) return '';
    let message = 'Undone';
    try {
      await offer.run();
    } catch (reason) {
      message = changedElsewhere(reason)
        ? 'Could not undo: it was changed on another device since.'
        : `Could not undo: ${describeError(reason)}`;
    }
    await readAgain();
    setNotice(message);
    return message;
  }
  const { patchTask: _patch, ...rowEdits } = edits;
  return {
    ...writes,
    ...completion,
    ...drops,
    ...rowEdits,
    ...todayActions,
    batch,
    rescheduleOverdue,
    busyIds,
    selected,
    setSelected,
    notice: notices.notice,
    setNotice,
    offerUndo: notices.offerUndo,
    canUndo: notices.canUndo,
    noticeTask: notices.noticeTask,
    noticeFailed: notices.noticeFailed,
    report: notices.report,
    holdNotice: notices.holdNotice,
    undo,
    mutationRevision,
    planRevision,
    taskChanged,
    archiveProject,
  };
}
