/**
 * The one Focus timer (proto/tasks/ui/v1/focus.proto). Every command is guarded by the timer's revision. A session
 * counts on Tasks' today when it starts and is saved as one record of whole minutes when it stops, finishes or its
 * task completes (task-write.ts), and only when it reaches a minute. Count up stops counting at 4 hours, a pomodoro
 * at its target; count up asks after a while whether it still goes on (focus-ask.ts). Pause and Resume may take effect earlier than now (effective_time): away detection pauses at the
 * moment the owner left, and keeping that time resumes at the moment the session paused.
 */
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs, timestampMs } from '@ziyixi/proto/protobuf/wkt';
import { FocusTimer_State, FocusTimerSchema, type FocusTimer } from '@ziyixi/proto/tasks/ui/v1/focus_pb';
import {
  CommandFocusTimerRequest_Action as Action,
  CommandFocusTimerResponseSchema,
  type CommandFocusTimerRequest,
  type GetFocusTimerRequest,
} from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import { localDate } from '@ziyixi/task-dates';
import { conflict, invalid, precondition, storage } from './errors.ts';
import {
  askAfterKeep,
  askAtStart,
  checkedRecorded,
  COUNT_UP_SECONDS,
  savedSeconds,
  type AskTimes,
} from './focus-ask.ts';
import { DAY_ENTRIES, checkedArea, commitChecked, entryMessage, type Check, type EntryRow } from './focus.ts';
import { checkedId } from './model.ts';
import { fingerprint, replay } from './receipts.ts';

const NAME = 'focusTimer';
const STATES = { idle: FocusTimer_State.IDLE, running: FocusTimer_State.RUNNING, paused: FocusTimer_State.PAUSED };

interface TimerRow extends AskTimes {
  state: keyof typeof STATES;
  task_id: string;
  day: string;
  area: string;
  target_seconds: number | null;
  started_at: number | null;
  segment_start: number | null;
  saved_seconds: number;
  finished_task_id: string;
  finished_seconds: number;
  /** When a paused session paused; NULL unless paused, and for a pause made before 0007_timer_pause.sql. */
  paused_at: number | null;
  off_computer: number;
  revision: number;
}
/** The timer as a command reads it, with the estimate in minutes and the area of the task the command is about. */
interface ReadRow extends TimerRow {
  estimate: number | null;
  task_area: string | null;
}
const IDLE = {
  state: 'idle',
  task_id: '',
  day: '',
  area: '',
  target_seconds: null,
  started_at: null,
  segment_start: null,
  saved_seconds: 0,
  paused_at: null,
  ask_after_seconds: null,
  suggested_seconds: null,
  off_computer: 0,
} as const;

function timerMessage(row: TimerRow): FocusTimer {
  return create(FocusTimerSchema, {
    name: NAME,
    state: STATES[row.state],
    taskId: row.task_id,
    day: row.day,
    area: row.area,
    ...(row.target_seconds === null ? {} : { targetSeconds: row.target_seconds }),
    savedSeconds: row.saved_seconds,
    ...(row.segment_start === null ? {} : { segmentStartTime: timestampFromMs(row.segment_start) }),
    ...(row.started_at === null ? {} : { startTime: timestampFromMs(row.started_at) }),
    finishedTaskId: row.finished_task_id,
    finishedSeconds: row.finished_seconds,
    etag: String(row.revision),
    ...(row.paused_at === null ? {} : { pauseTime: timestampFromMs(row.paused_at) }),
    ...(row.ask_after_seconds === null ? {} : { askAfterSeconds: row.ask_after_seconds }),
    ...(row.suggested_seconds === null ? {} : { suggestedSeconds: row.suggested_seconds }),
    offComputer: row.off_computer === 1,
  });
}
/** The session's seconds at `now`: closed time plus the running segment, at most its limit. */
function elapsed(row: TimerRow, now: number): number {
  const running =
    row.state === 'running' && row.segment_start !== null ? Math.floor((now - row.segment_start) / 1000) : 0;
  return Math.min(row.saved_seconds + Math.max(0, running), row.target_seconds ?? COUNT_UP_SECONDS);
}
const present = <T>(row: T | null): T => {
  if (!row) throw new Error('The Focus timer row is missing');
  return row;
};
/** The timer alone, one row: what every open page asks for once a minute. */
export async function getFocusTimer(db: D1Database, input: GetFocusTimerRequest) {
  if (input.name !== NAME) invalid('The timer is focusTimer');
  const read = () => db.prepare("SELECT * FROM focus_timer WHERE id='timer'").first<TimerRow>();
  return timerMessage(present(await storage(read)));
}
/**
 * The timer and, in the same read, the estimate and area of `taskId`, or of the session's task when it is empty. An area
 * is the task's own or its nearest ancestor's, as planning-ui's effectiveArea has it.
 */
async function readTimer(db: D1Database, taskId: string): Promise<ReadRow> {
  const read = () =>
    db
      .prepare(
        `SELECT f.*,(SELECT duration_minutes FROM tasks WHERE id=COALESCE(NULLIF(?1,''),f.task_id)) AS estimate,
          (WITH RECURSIVE up(parent_id,area,depth) AS (
            SELECT parent_id,area,0 FROM tasks WHERE id=COALESCE(NULLIF(?1,''),f.task_id)
            UNION ALL SELECT t.parent_id,t.area,up.depth+1 FROM up JOIN tasks t ON t.id=up.parent_id
              WHERE up.area NOT IN ('work','personal') AND up.depth<32)
          SELECT area FROM up WHERE area IN ('work','personal') LIMIT 1) AS task_area
        FROM focus_timer f WHERE f.id='timer'`,
      )
      .bind(taskId)
      .first<ReadRow>();
  return present(await storage(read));
}

function commandResult(text: string) {
  return fromWire(CommandFocusTimerResponseSchema, JSON.parse(text)).message;
}
/** A command's effect: the timer row it leaves, the time record it saves, and the conditions its commit checks. */
interface Transition {
  next: TimerRow;
  entry: EntryRow | undefined;
  checks: Check[];
}
interface CommandContext {
  input: CommandFocusTimerRequest;
  old: ReadRow;
  /** The old row with its revision advanced. */
  next: TimerRow;
  now: number;
  zone: string;
}

/** The checks every command passes against the stored timer before its action. */
function checkCommand(input: CommandFocusTimerRequest, old: TimerRow): void {
  if (String(old.revision) !== input.etag) conflict();
  if (input.action !== Action.START && input.taskId && input.taskId !== old.task_id)
    precondition('The timer is timing another step.');
  if (input.effectiveTime && input.action !== Action.PAUSE && input.action !== Action.RESUME)
    invalid('Only PAUSE and RESUME take an effective_time');
  if (input.recordedSeconds !== undefined && input.action !== Action.STOP) invalid('Only STOP takes recorded_seconds');
  if (input.offComputer && input.action !== Action.START) invalid('Only START takes off_computer');
}

/** When a PAUSE or RESUME takes effect, moved into the range it may: never before what it follows, never after now. */
function effectiveAt({ input, now }: CommandContext, earliest: number): number {
  return Math.min(Math.max(input.effectiveTime ? timestampMs(input.effectiveTime) : now, earliest), now);
}

function startTimer({ input, old, next, now, zone }: CommandContext): Transition {
  if (old.state !== 'idle') precondition('The timer is already running.');
  const target = input.targetSeconds;
  if (target !== undefined && (!Number.isInteger(target) || target < 60 || target > COUNT_UP_SECONDS))
    invalid('A pomodoro lasts 60 to 14400 seconds');
  const taskId = checkedId(input.taskId);
  const day = localDate(now, zone);
  return {
    next: {
      ...next,
      state: 'running',
      task_id: taskId,
      day,
      area: checkedArea(input.area || (old.task_area ?? '')),
      target_seconds: target ?? null,
      started_at: now,
      segment_start: now,
      saved_seconds: 0,
      finished_task_id: '',
      finished_seconds: 0,
      paused_at: null,
      ...(target === undefined ? askAtStart(old.estimate) : { ask_after_seconds: null, suggested_seconds: null }),
      off_computer: input.offComputer ? 1 : 0,
    },
    entry: undefined,
    // The session holds a place on its day, so its record always fits when it ends.
    checks: [
      {
        sql: `(SELECT count(*) FROM focus_entries WHERE day=? AND deleted_at IS NULL)<${String(DAY_ENTRIES)}`,
        values: [day],
        message: `Today already has ${String(DAY_ENTRIES)} time records.`,
      },
      {
        sql: 'EXISTS(SELECT 1 FROM tasks WHERE id=? AND completed=0 AND deleted_at IS NULL)',
        values: [taskId],
        message: 'Only an open step can be timed.',
      },
    ],
  };
}

function pauseTimer(context: CommandContext): Transition {
  const { old, next, now } = context;
  if (old.state !== 'running') precondition('The timer is not running.');
  const pausedAt = effectiveAt(context, old.segment_start ?? now);
  return {
    next: { ...next, state: 'paused', saved_seconds: elapsed(old, pausedAt), segment_start: null, paused_at: pausedAt },
    entry: undefined,
    checks: [],
  };
}

function resumeTimer(context: CommandContext): Transition {
  const { old, next, now } = context;
  if (old.state !== 'paused') precondition('The timer is not paused.');
  // A pause made before 0007_timer_pause.sql has no paused_at, so it resumes now.
  return {
    next: { ...next, state: 'running', segment_start: effectiveAt(context, old.paused_at ?? now), paused_at: null },
    entry: undefined,
    checks: [],
  };
}

/** KEEP: the owner is still at it, so the question comes later and a session left alone is saved with this much. */
function keepTimer({ old, next, now }: CommandContext): Transition {
  if (old.state === 'idle') precondition('The timer is not running.');
  if (old.target_seconds !== null) precondition('A pomodoro ends by itself.');
  const counted = elapsed(old, now);
  if (counted >= COUNT_UP_SECONDS) precondition('The timer has counted its 4 hours.');
  return { next: { ...next, ...askAfterKeep(old, counted, old.estimate) }, entry: undefined, checks: [] };
}

/** STOP or FINISH: the timer goes idle and a session of at least a minute is saved as whole minutes. */
function endTimer({ input, old, next, now }: CommandContext): Transition {
  if (old.state === 'idle') precondition('The timer is not running.');
  const finish = input.action === Action.FINISH;
  if (finish && old.target_seconds === null) precondition('Only a pomodoro finishes.');
  const counted = Math.floor(elapsed(old, now) / 60) * 60;
  const seconds = savedSeconds(old, counted, checkedRecorded(input.recordedSeconds));
  const idle: TimerRow = { ...next, ...IDLE };
  const entry: EntryRow | undefined =
    seconds >= 60
      ? {
          id: crypto.randomUUID(),
          task_id: old.task_id,
          day: old.day,
          seconds,
          started_at: old.started_at,
          source: 'timer',
          area: old.area,
          clock_seconds: counted,
          revision: 1,
        }
      : undefined;
  return {
    next: finish ? { ...idle, finished_task_id: old.task_id, finished_seconds: seconds } : idle,
    entry,
    checks: [],
  };
}

function transition(context: CommandContext): Transition {
  switch (context.input.action) {
    case Action.START:
      return startTimer(context);
    case Action.PAUSE:
      return pauseTimer(context);
    case Action.RESUME:
      return resumeTimer(context);
    case Action.KEEP:
      return keepTimer(context);
    case Action.STOP:
    case Action.FINISH:
      return endTimer(context);
    default:
      return invalid('Unknown timer action');
  }
}

function timerWrites(db: D1Database, { next, entry }: Transition, now: number): D1PreparedStatement[] {
  const writes = [
    db
      .prepare(
        `UPDATE focus_timer SET state=?,task_id=?,day=?,area=?,target_seconds=?,started_at=?,segment_start=?,
          saved_seconds=?,finished_task_id=?,finished_seconds=?,paused_at=?,ask_after_seconds=?,suggested_seconds=?,
          off_computer=?,revision=revision+1,updated_at=? WHERE id='timer'`,
      )
      .bind(
        next.state,
        next.task_id,
        next.day,
        next.area,
        next.target_seconds,
        next.started_at,
        next.segment_start,
        next.saved_seconds,
        next.finished_task_id,
        next.finished_seconds,
        next.paused_at,
        next.ask_after_seconds,
        next.suggested_seconds,
        next.off_computer,
        now,
      ),
  ];
  if (entry)
    writes.push(
      db
        .prepare(
          `INSERT INTO focus_entries(id,task_id,day,seconds,clock_seconds,started_at,source,area,created_at,updated_at)
          VALUES(?,?,?,?,?,?,'timer',?,?,?)`,
        )
        .bind(
          entry.id,
          entry.task_id,
          entry.day,
          entry.seconds,
          entry.clock_seconds,
          entry.started_at,
          entry.area,
          now,
          now,
        ),
    );
  return writes;
}

export async function commandFocusTimer(db: D1Database, input: CommandFocusTimerRequest, now: number, zone: string) {
  const hash = await fingerprint('commandFocusTimer', input);
  const previous = await replay(db, input.requestId, hash);
  if (previous !== null) return commandResult(previous);
  if (input.name !== NAME) invalid('The timer is focusTimer');
  if (!input.etag) invalid('An etag is required');
  const old = await readTimer(db, input.taskId);
  checkCommand(input, old);
  const result = transition({ input, old, next: { ...old, revision: old.revision + 1 }, now, zone });
  const response = create(CommandFocusTimerResponseSchema, {
    timer: timerMessage(result.next),
    ...(result.entry ? { entry: entryMessage(result.entry) } : {}),
  });
  return commandResult(
    await commitChecked(
      db,
      {
        requestId: input.requestId,
        hash,
        table: 'focus_timer',
        id: 'timer',
        revision: old.revision,
        response: JSON.stringify(toWire(CommandFocusTimerResponseSchema, response)),
        now,
      },
      timerWrites(db, result, now),
      result.checks,
    ),
  );
}
