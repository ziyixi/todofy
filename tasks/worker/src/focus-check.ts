/**
 * CheckFocusStep (proto/tasks/ui/v1/tasks_ui_service.proto): one step of a day's queue set done or open by a client
 * that holds no etag, a phone's widget or the owner's assistant. The day's row says whether the step is done, not the
 * task: a repeating task is open again as soon as an occurrence is completed, so going by the task would complete the
 * next one on a second tap. A step already as asked writes nothing; anything else goes through completeTask and
 * reopenTask, which keep their rules, receipts and undo.
 */
import { create } from '@ziyixi/proto/protobuf';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import {
  CheckFocusStepResponseSchema,
  CommandFocusTimerRequest_Action as Action,
  CommandFocusTimerRequestSchema,
  CompleteTaskRequestSchema,
  GetFocusTimerRequestSchema,
  ListFocusDaysRequestSchema,
  ReopenTaskRequestSchema,
  type CheckFocusStepRequest,
} from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { invalid, missing, precondition, storage } from './errors.ts';
import { checkedRecorded } from './focus-ask.ts';
import { commandFocusTimer, getFocusTimer } from './focus-timer.ts';
import { checkedDay, listFocusDays } from './focus.ts';
import { checkedId } from './model.ts';
import { completeTask, reopenTask } from './task-write.ts';

const NOT_QUEUED = "This step is not in the day's queue any more. Refresh and try again.";
const REPEATS = 'A repeating step can only be undone in Tasks.';

interface StepRow {
  completed: number;
  completed_at: number | null;
  revision: number;
  /** The step's live row on the day: 1 when there is one, and when it was done. */
  queued: number;
  done_at: number | null;
  /** The day the timer counts this step on; null when it times nothing or another task. */
  timed_day: string | null;
  timer_revision: number;
}
interface Check {
  taskId: string;
  day: string;
  done: boolean;
  recordedSeconds: number | undefined;
  now: number;
  zone: string;
}

async function readStep(db: D1Database, { taskId, day }: Check): Promise<StepRow> {
  const row = await storage(() =>
    db
      .prepare(
        `SELECT t.completed,t.completed_at,t.revision,s.day IS NOT NULL AS queued,s.done_at,
          CASE WHEN f.state<>'idle' AND f.task_id=t.id THEN f.day END AS timed_day,f.revision AS timer_revision
        FROM tasks t JOIN focus_timer f ON f.id='timer'
        LEFT JOIN day_steps s ON s.day=? AND s.task_id=t.id AND s.deleted_at IS NULL
        WHERE t.id=? AND t.deleted_at IS NULL`,
      )
      .bind(day, taskId)
      .first<StepRow>(),
  );
  if (!row) missing();
  return row;
}

async function setDone(db: D1Database, step: StepRow, check: Check): Promise<void> {
  const { taskId, day, recordedSeconds, now, zone } = check;
  if (step.completed || step.done_at !== null) {
    // A repeating step done on this day and timed again: only its new session ends.
    if (step.timed_day === null) return;
    await commandFocusTimer(
      db,
      create(CommandFocusTimerRequestSchema, {
        name: 'focusTimer',
        requestId: crypto.randomUUID(),
        etag: String(step.timer_revision),
        action: Action.STOP,
        taskId,
        ...(recordedSeconds === undefined ? {} : { recordedSeconds }),
      }),
      now,
      zone,
    );
    return;
  }
  if (!step.queued && step.timed_day !== day) precondition(NOT_QUEUED);
  await completeTask(
    db,
    create(CompleteTaskRequestSchema, {
      name: `tasks/${taskId}`,
      etag: String(step.revision),
      requestId: crypto.randomUUID(),
      focusDay: day,
    }),
    now,
    zone,
    { recordedSeconds, alsoDay: day },
  );
}

/** The request that completed the task when it was, so its undo also withdraws the completion from history. */
async function completionRequest(db: D1Database, taskId: string, at: number | null): Promise<string | undefined> {
  const id = await storage(() =>
    db
      .prepare('SELECT id FROM completions WHERE task_id=? AND completed_at=? AND imported=0 ORDER BY sequence DESC')
      .bind(taskId, at)
      .first<string>('id'),
  );
  return id?.slice(0, -(taskId.length + 1));
}

async function setOpen(db: D1Database, step: StepRow, { taskId, now, zone }: Check): Promise<void> {
  if (!step.queued) {
    if (step.completed) precondition(NOT_QUEUED);
    return;
  }
  if (step.done_at === null) return;
  if (!step.completed) precondition(REPEATS);
  const reopen = (undoCompletionId?: string) =>
    reopenTask(
      db,
      create(ReopenTaskRequestSchema, {
        name: `tasks/${taskId}`,
        etag: String(step.revision),
        requestId: crypto.randomUUID(),
        ...(undoCompletionId === undefined ? {} : { undoCompletionId }),
      }),
      now,
      zone,
    );
  const request = await completionRequest(db, taskId, step.completed_at);
  if (request === undefined) {
    await reopen();
    return;
  }
  try {
    await reopen(request);
  } catch (error) {
    // A parent's completion closed it, or it was edited since: it reopens, and the completion stays in history.
    if (!(error instanceof RpcError) || error.code !== Code.FAILED_PRECONDITION) throw error;
    await reopen();
  }
}

export async function checkFocusStep(db: D1Database, input: CheckFocusStepRequest, now: number, zone: string) {
  if (input.done === undefined) invalid('Say whether the step is done');
  const check: Check = {
    taskId: checkedId(input.taskId),
    day: checkedDay(input.day, 'day'),
    done: input.done,
    recordedSeconds: checkedRecorded(input.recordedSeconds),
    now,
    zone,
  };
  const apply = async () => {
    const step = await readStep(db, check);
    await (check.done ? setDone(db, step, check) : setOpen(db, step, check));
  };
  try {
    await apply();
  } catch (error) {
    // Another write came between the read and this one: what it left may be what is asked, or needs its new etag.
    if (!(error instanceof RpcError) || error.code !== Code.ABORTED) throw error;
    await apply();
  }
  const [focusDays, timer] = await Promise.all([
    listFocusDays(db, create(ListFocusDaysRequestSchema, { startDay: check.day, endDay: check.day }), zone, now),
    getFocusTimer(db, create(GetFocusTimerRequestSchema, { name: 'focusTimer' })),
  ]);
  return create(CheckFocusStepResponseSchema, { focusDays, timer });
}
