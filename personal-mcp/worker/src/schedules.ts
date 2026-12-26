/**
 * The schedule registry of the owner's assistant (docs/assistant-records.md): its scheduled tasks, and one run for each
 * time a task was due. A scheduled run that finds the subscription's quota spent simply does not happen, and the
 * scheduler's own "succeeded" says only that a session ended. So a task says here that it starts and that it is done,
 * and what is missing is worked out from the clock when the registry is read: nothing has to be running to notice it.
 *
 * - A run is due at the task's own cron times, from the first time the task ever reported (`watched_since`); before
 *   that nothing is known of it.
 * - A run that did not start within its grace is owed while it is still worth making up. The next task of the assistant
 *   that starts is handed the owed runs and fires each once (`offer`), so a made-up run needs quota only when there is
 *   some again; a run handed out and still not started is handed out again after OFFER_MS.
 * - Only the newest run is made up: once the task is due again, one before it that was not done stays missed.
 * - A run is done once: a second start is told to stop while the first runs or once it is done.
 * - An assistant whose scheduler is only an alarm holds none of the times: it asks what is due (`next`) and is handed its
 *   tasks one by one, an owed one like any other. A task is one assistant's (`assistant`) until it is handed over (`hand`).
 *
 * - A reminder (`once_at`) is a task that comes once. Nobody has to stop it: it is over once it was told, or is too late
 *   to be. Only `set` adds one, so no scheduler's list knows it: `sync` leaves it alone, and `offer` hands it to nobody.
 *
 * Only the assistant's own tasks belong here. The scheduled runs of the owner's Claude projects, the GitHub workflows
 * and the apps' own crons are watched by Home and never mixed in. Every name and code is data from the assistant.
 */
import { ProtocolError } from '@modelcontextprotocol/server';
import type * as records from '@ziyixi/proto/assistant/records/v1/records_service_wire';
import { dueBetween, lastDue, nextDue, onceAt, parseSchedule, type Schedule } from './cron.ts';
import { firstSlotOf, limitsOf, type OffSlot, offSlots, slotFrom, SlotStore } from './slots.ts';

export type ScheduleStorage = Pick<DurableObjectStorage, 'sql' | 'transactionSync'>;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** How a missed run is made up (assistant.records.v1 ScheduledTask.make_up). */
export const MAKE_UPS = ['rerun', 'rerun_unstarted', 'none'] as const;
export type MakeUp = (typeof MAKE_UPS)[number];
/**
 * What tells the registry that a task runs: the task itself (`checkin`), or a call only that task makes, which the
 * server records by itself: the morning's full day_brief and the full ops_brief.
 */
export const EVIDENCE = ['checkin', 'day_brief', 'ops_brief'] as const;
export type Evidence = (typeof EVIDENCE)[number];

export const TASKS_MAX = 40;
/** The channel of a task that was given none: the alarms of the real channels never do it. */
export const NO_CHANNEL = 'own';
/** A task may start this long before its time and still be that run: a scheduler may be five minutes early. */
export const EARLY_MS = 7 * MINUTE_MS;
/** A start that says nothing for this long did not finish. */
export const RUNNING_MS = 90 * MINUTE_MS;
/** A start repeated this soon is the same one, asking again. */
export const REPLAY_MS = 10 * MINUTE_MS;
/** An owed run handed out is not handed out again before this. */
export const OFFER_MS = 45 * MINUTE_MS;
/** The scheduled start and one made up. */
export const STARTS_MAX = 2;
/** What a read shows, and what is kept. */
export const VIEW_MS = 28 * DAY_MS;
export const KEEP_MS = 120 * DAY_MS;
/** A channel's list older than this is asked for again. */
export const SYNC_MS = 7 * DAY_MS;
/** A task runs at most hourly. */
const RUNS_A_DAY = 24;
/** What a task is given where the caller says nothing; how long its runs are worth making up is then `limitsOf`'s. */
const RULE_DEFAULTS = { make_up: 'rerun', grace_minutes: 30, valid_minutes: 12 * 60, evidence: 'checkin' } as const;
/** A reminder told late is still better than one that never comes. */
const REMINDER_DEFAULTS = { ...RULE_DEFAULTS, valid_minutes: 24 * 60 } as const;

/** A registered task with who runs it, for the assistant's own reads. */
export type RegisteredTask = records.ReadSchedulesResponse['tasks'][number] &
  Pick<TaskRow, 'channel' | 'assistant' | 'evidence'>;

/** The registry's rule for a task, where the caller sets one. */
export interface TaskRule {
  readonly make_up?: MakeUp | undefined;
  readonly grace_minutes?: number | undefined;
  readonly valid_minutes?: number | undefined;
  readonly evidence?: Evidence | undefined;
}

/** A task as the assistant's own list has it. */
export interface ListedTask extends TaskRule {
  readonly trigger_id: string;
  readonly name: string;
  readonly cron: string;
  readonly enabled: boolean;
  readonly task?: string | undefined;
}

/** What `set` changes of a task; what is left out stays. */
export interface TaskChange extends TaskRule {
  readonly task: string;
  readonly channel?: string | undefined;
  readonly name?: string | undefined;
  readonly cron?: string | undefined;
  /** The one time a reminder comes at, in place of a cron. */
  readonly at?: number | undefined;
  readonly enabled?: boolean | undefined;
}

type TaskRow = {
  task: string;
  trigger_id: string;
  channel: string;
  /** Which assistant's scheduler holds the trigger (only its own runs can fire it); null when that is not known. */
  assistant: string | null;
  name: string;
  cron: string;
  zone: string;
  enabled: number;
  make_up: MakeUp;
  grace_minutes: number;
  valid_minutes: number;
  evidence: Evidence;
  watched_since: number | null;
  settled_to: number;
  seen_at: number;
  /** The one time of a reminder; null for a task that comes again. */
  once_at: number | null;
  /**
   * 1 where nobody set `valid_minutes`: a run then ends by how often the task comes (slots.ts `limitsOf`), and only the
   * alarms worked out from the tasks' times go by that number. Null in a row written before this was kept (`rowRead`).
   */
  valid_default: number | null;
};
type RunRow = {
  task: string;
  due_at: number;
  late_at: number;
  valid_until: number;
  starts: number;
  made_up: number;
  started_at: number | null;
  finished_at: number | null;
  outcome: 'done' | 'failed' | null;
  code: string | null;
  offered_at: number | null;
};
export type RunState = 'waiting' | 'owed' | 'running' | 'done' | 'failed' | 'unfinished' | 'missed';
/** A run that is still to be done, or being done. */
const OPEN: ReadonlySet<RunState> = new Set(['waiting', 'owed', 'running']);

export interface OwedRun {
  task: string;
  name: string;
  trigger_id: string;
  due_at: string;
}
export interface StartAnswer {
  task: string;
  channel: string;
  /** The due time this start is for; null when none is open (an extra run). */
  due_at: string | null;
  go: boolean;
  reason: 'start' | 'made_up' | 'extra' | 'done' | 'running' | 'too_late';
  owed: OwedRun[];
  sync_due: boolean;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const isoOrNull = (ms: number | null): string | null => (ms === null ? null : iso(ms));
const scheduleOf = (row: Pick<TaskRow, 'cron' | 'zone' | 'once_at'>): Schedule => ({
  cron: row.cron,
  zone: row.zone,
  once: row.once_at ?? undefined,
});

// A reminder keeps its original alarm when only its label or make-up rule changes.
function seenAt(before: TaskRow | undefined, once: number | undefined, channel: string, enabled: boolean, now: number) {
  if (once === undefined || before?.once_at !== once || before.channel !== channel) return now;
  return before.enabled === 1 && enabled ? before.seen_at : now;
}

/**
 * How long before its time a task may start. A reminder for a few minutes on (「五分钟后再提醒我」) waits at least half of
 * them: the run that set it asks for the next task at once.
 */
export const earlyMs = ({ once_at, seen_at }: Pick<TaskRow, 'once_at' | 'seen_at'>): number =>
  once_at === null ? EARLY_MS : Math.min(EARLY_MS, Math.max(0, (once_at - seen_at) / 2));

/** As earlyMs, with the fixed times of its channel: a reminder due at one of them that was still to ring is for that alarm. */
const earlyFor = (row: TaskRow, times: readonly string[]): number => {
  const slot = row.once_at === null ? null : firstSlotOf(times, row.once_at, row.seen_at);
  return slot !== null && row.once_at !== null && slot <= row.once_at ? EARLY_MS : earlyMs(row);
};

/**
 * A row as it was read. One without a mark has a time that someone set, unless it is the one every task was given. One
 * whose evidence no call gives any more has nothing left to do and is stopped: Home's ops round, in a row of an older
 * release.
 */
function rowRead(row: TaskRow): TaskRow {
  const given = row.once_at === null ? RULE_DEFAULTS : REMINDER_DEFAULTS;
  const valid_default = row.valid_default ?? (row.valid_minutes === given.valid_minutes ? 1 : 0);
  return EVIDENCE.includes(row.evidence)
    ? { ...row, valid_default }
    : { ...row, valid_default, enabled: 0, evidence: RULE_DEFAULTS.evidence };
}

/** Whether the run may start (again) at `now` by the task's rule. */
function canMakeUp(run: RunRow, makeUp: MakeUp, now: number): boolean {
  if (makeUp === 'none' || now >= run.valid_until || run.starts >= STARTS_MAX) return false;
  return run.starts === 0 || makeUp === 'rerun';
}

/** How a run stands at `now` (assistant.records.v1 ScheduledRun.state). */
export function stateOf(run: RunRow, makeUp: MakeUp, now: number): RunState {
  if (run.outcome === 'done') return 'done';
  if (run.started_at !== null && run.outcome === null && now - run.started_at < RUNNING_MS) return 'running';
  if (run.starts === 0 && now < run.late_at) return 'waiting';
  if (canMakeUp(run, makeUp, now)) return 'owed';
  if (run.starts === 0) return 'missed';
  return run.outcome === 'failed' ? 'failed' : 'unfinished';
}

export type TaskEdit = (before: TaskRow, after: TaskRow) => void;

export class ScheduleStore {
  private readonly storage: ScheduleStorage;
  /** The fixed times at which the alarms of a channel ring; `setSlots` changes them. */
  readonly slots: SlotStore;

  constructor(storage: ScheduleStorage) {
    this.storage = storage;
    this.slots = new SlotStore(storage);
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS scheduled_tasks (
        task TEXT PRIMARY KEY,
        trigger_id TEXT NOT NULL UNIQUE,
        channel TEXT NOT NULL,
        name TEXT NOT NULL,
        cron TEXT NOT NULL,
        zone TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        make_up TEXT NOT NULL,
        grace_minutes INTEGER NOT NULL,
        valid_minutes INTEGER NOT NULL,
        evidence TEXT NOT NULL,
        watched_since INTEGER,
        settled_to INTEGER NOT NULL,
        seen_at INTEGER NOT NULL,
        assistant TEXT,
        once_at INTEGER,
        valid_default INTEGER
      );
      CREATE TABLE IF NOT EXISTS scheduled_runs (
        task TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        late_at INTEGER NOT NULL,
        valid_until INTEGER NOT NULL,
        starts INTEGER NOT NULL DEFAULT 0,
        made_up INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER,
        finished_at INTEGER,
        outcome TEXT,
        code TEXT,
        offered_at INTEGER,
        PRIMARY KEY (task, due_at)
      );
    `);
    const columns = storage.sql.exec<{ name: string }>('PRAGMA table_info(scheduled_tasks)').toArray();
    for (const [name, type] of [
      ['assistant', 'TEXT'],
      ['once_at', 'INTEGER'],
      ['valid_default', 'INTEGER'],
    ] as const)
      if (!columns.some((column) => column.name === name))
        storage.sql.exec(`ALTER TABLE scheduled_tasks ADD COLUMN ${name} ${type}`);
  }

  /** The task says it starts; the answer says whether to go on, and which other runs are owed to `assistant`. */
  start(key: string, now: number, assistant: string | null = null): StartAnswer {
    return this.storage.transactionSync(() => {
      const row = this.known(key);
      if (row.assistant === null && assistant !== null) {
        row.assistant = assistant;
        this.storage.sql.exec('UPDATE scheduled_tasks SET assistant=? WHERE task=?', assistant, row.task);
      }
      const begun = this.begin(row, now);
      return {
        task: row.task,
        channel: row.channel,
        ...begun,
        due_at: isoOrNull(begun.due_at),
        owed: this.offer(row.task, assistant ?? row.assistant, now),
        // In no scheduler's list, a reminder says nothing of how old the last one is.
        sync_due: row.once_at === null && now - row.seen_at > SYNC_MS,
      };
    });
  }

  /**
   * The start the server itself saw (`evidence`), recorded for the task that has it; null when none does. The task may
   * have said so already, so one that runs goes on.
   */
  startBy(evidence: Evidence, now: number, assistant: string | null = null): StartAnswer | null {
    const row = this.byEvidence(evidence);
    if (row === undefined) return null;
    const begun = this.start(row.task, now, assistant);
    return begun.reason === 'running' ? { ...begun, go: true } : begun;
  }

  /**
   * The enabled tasks, but for the reminders that are over. Alarm dispatch needs them without settling runs in other
   * channels as `registered` does.
   */
  enabledTasks(now: number): TaskRow[] {
    return this.tasks().filter((row) => row.enabled === 1 && !this.over(row, now));
  }

  /**
   * What the reminder `task` is about, in its name, the owner's zone, and when the alarm rings that tells it (`slots`);
   * null for a task that comes again.
   */
  reminder(task: string): (Pick<TaskRow, 'name' | 'zone'> & { rings_at: number }) | null {
    const { once_at, name, zone, channel, seen_at } = this.known(task);
    return once_at === null ? null : { name, zone, rings_at: slotFrom(this.slots.of(channel), once_at, seen_at) };
  }

  /**
   * Starts the run `assistant` is to do next, of its own tasks alone: one that is due, or owed. A reminder goes first: it
   * is one sentence, and tied to the minute. Then the one that is worth making up for the shortest time; null when there
   * is none left.
   */
  next(assistant: string, now: number, channel?: string): StartAnswer | null {
    return this.storage.transactionSync(() => {
      const open = this.enabledTasks(now)
        .filter((row) => row.assistant === assistant && (channel === undefined || row.channel === channel))
        .flatMap((row) => {
          this.settle(row, Math.max(now, lastDue(scheduleOf(row), now + this.early(row)) ?? now));
          const run = this.newest(row.task);
          const state = run === undefined ? null : stateOf(run, row.make_up, now);
          return run !== undefined && (state === 'waiting' || state === 'owed')
            ? [{ row, until: run.valid_until }]
            : [];
        })
        .sort((a, b) => Number(a.row.once_at === null) - Number(b.row.once_at === null) || a.until - b.until)[0];
      this.purge(now);
      if (open === undefined) return null;
      // There is no list to compare with here: the registry is the schedule, and handing a task out confirms it. A
      // reminder keeps the time it was set at (earlyMs).
      this.storage.sql.exec(
        'UPDATE scheduled_tasks SET seen_at=? WHERE task=? AND once_at IS NULL',
        now,
        open.row.task,
      );
      const begun = this.begin(open.row, now);
      return {
        task: open.row.task,
        channel: open.row.channel,
        ...begun,
        due_at: isoOrNull(begun.due_at),
        owed: [],
        sync_due: false,
      };
    });
  }

  /** `tasks` are `assistant`'s from now on. One nobody ever reported on is watched from now, as its new owner reports. */
  hand(tasks: readonly string[], assistant: string, now: number): void {
    this.storage.transactionSync(() => {
      for (const task of tasks) {
        const row = this.known(task);
        this.settle(row, now);
        this.watched(row, now);
        this.storage.sql.exec('UPDATE scheduled_tasks SET assistant=? WHERE task=?', assistant, task);
      }
    });
  }

  /**
   * Changes one task, or adds one, where the registry itself is the schedule and no scheduler's list says it: the new
   * time holds from now on, and a reminder that gets one comes again, also one that was over or called off. Refused with
   * a reason a caller can act on.
   */
  set(
    change: TaskChange,
    assistant: string,
    now: number,
    edited?: TaskEdit,
  ): { created: boolean; next_at: string | null } {
    return this.storage.transactionSync(() => {
      const before = this.tasks().find((row) => row.task === change.task);
      const name = change.name ?? before?.name;
      if (name === undefined || (before ?? change.cron ?? change.at) === undefined)
        throw new ProtocolError(
          -32602,
          'A new task needs its name and its cron, or its name and the time it comes at.',
        );
      const schedule = timeOf(change, before, now);
      const defaults = before ?? { trigger_id: `own-${change.task}`, enabled: 1, channel: NO_CHANNEL, assistant };
      const entry = {
        ...change,
        name,
        enabled: change.enabled ?? (change.at !== undefined || defaults.enabled === 1),
        trigger_id: defaults.trigger_id,
      };
      const reason = this.refusal(before, schedule, now);
      if (schedule === null || reason !== null)
        throw new ProtocolError(-32602, `The task was not changed: ${reason ?? 'cron_not_read'}.`);
      if (before !== undefined) {
        this.settle(before, now);
        if (change.enabled === true && change.at === undefined) this.refusePast(before, now);
      }
      const channel = change.channel ?? defaults.channel;
      const after = this.merged(before, entry, schedule, { channel, assistant: defaults.assistant }, now);
      this.put(after);
      if (before === undefined) this.watched(after, now);
      this.rehoused(before, after, now, edited);
      if (after.once_at !== null) this.reminderChanged(after, change, now);
      return {
        created: before === undefined,
        next_at: after.enabled === 1 ? isoOrNull(nextDue(schedule, now)) : null,
      };
    });
  }

  /**
   * Makes room for `added` new tasks and names what is gone, with its runs: the reminders that were over VIEW_MS ago, and
   * while the registry is full the oldest others that are over.
   */
  dropReminders(now: number, added = 1): string[] {
    return this.storage.transactionSync(() => {
      const rows = this.tasks();
      const full = rows.length - (TASKS_MAX - added);
      const gone = rows
        .filter((row) => row.once_at !== null && (row.enabled === 0 || this.over(row, now)))
        .sort((a, b) => (a.once_at ?? 0) - (b.once_at ?? 0))
        .filter((row, index) => index < full || (row.once_at ?? 0) < now - VIEW_MS)
        .map((row) => row.task);
      for (const task of gone) {
        this.storage.sql.exec('DELETE FROM scheduled_tasks WHERE task=?', task);
        this.storage.sql.exec('DELETE FROM scheduled_runs WHERE task=?', task);
      }
      return gone;
    });
  }

  /** How many of the tasks a scheduler lists are not registered yet. */
  unknownOf(listed: readonly ListedTask[]): number {
    return listed.filter((entry) => this.rowOf(entry) === undefined).length;
  }

  /** Which assistant `task` belongs to; null when that is not known. */
  ownerOf(task: string): string | null {
    return this.known(task).assistant;
  }

  /** Includes stopped tasks still shown in the registry. Does not settle or start a run. */
  hasTask(task: string): boolean {
    return this.storage.sql.exec('SELECT 1 FROM scheduled_tasks WHERE task=?', task).toArray().length > 0;
  }

  /** Whether any task, also a stopped one, is in `channel`; NO_CHANNEL is none. */
  hasChannel(channel: string): boolean {
    if (channel === NO_CHANNEL) return false;
    return this.storage.sql.exec('SELECT 1 FROM scheduled_tasks WHERE channel=?', channel).toArray().length > 0;
  }

  /** Sets when the alarms of `channel` ring. What is due already waits for the next of them. */
  setSlots(channel: string, times: readonly string[], now: number): void {
    this.storage.transactionSync(() => {
      const rows = this.tasks().filter((row) => row.channel === channel);
      const before = this.slots.of(channel);
      for (const row of rows) this.settle(row, now);
      const open = rows.filter((row) => row.enabled === 1 && !this.over(row, now));
      this.slots.set(channel, times, now);
      const after = this.slots.of(channel);
      for (const row of open) {
        // A newly added alarm cannot have handed out a reminder before the owner set the alarm.
        if (row.once_at !== null) {
          const first = firstSlotOf(after, row.once_at, row.seen_at);
          if (first !== null && first < now && first !== firstSlotOf(before, row.once_at, row.seen_at)) {
            row.seen_at = now;
            this.storage.sql.exec('UPDATE scheduled_tasks SET seen_at=? WHERE task=?', now, row.task);
          }
        }
        this.awaitAlarm(row, now);
      }
    });
  }

  /** The times at which `task` is due between two alarms of its channel; none when they follow its tasks. */
  offSlots(task: string, now: number): OffSlot[] {
    const row = this.known(task);
    return row.enabled === 0 || this.over(row, now)
      ? []
      : offSlots(scheduleOf(row), this.slots.of(row.channel), now, row.seen_at);
  }

  /** The call that proves `task` runs. */
  evidenceOf(task: string): Evidence {
    return this.known(task).evidence;
  }

  /** The start of the latest completed run before this slot, even when this slot has already finished. */
  lastDoneStart(evidence: Evidence, now: number): number | null {
    const row = this.byEvidence(evidence);
    if (row === undefined) return null;
    const due = lastDue(scheduleOf(row), now + EARLY_MS);
    if (due === null) return null;
    return (
      this.storage.sql
        .exec<{ at: number | null }>(
          "SELECT MAX(started_at) AS at FROM scheduled_runs WHERE task=? AND outcome='done' AND due_at<?",
          row.task,
          due,
        )
        .toArray()[0]?.at ?? null
    );
  }

  /** The task that has `evidence` with the assistant it belongs to, or null when none has it. */
  holderOf(evidence: Evidence): { task: string; assistant: string | null } | null {
    const row = this.byEvidence(evidence);
    return row === undefined ? null : { task: row.task, assistant: row.assistant };
  }

  /**
   * The task says how it ended. That is the run under way, also when the task's next time has come meanwhile. One that
   * was due and never said it started is taken as started now, unless an end was just told: that one is told again. Not
   * so a reminder: an end without a start is of the time it was moved away from, and it is still to be told.
   */
  finish(key: string, outcome: 'done' | 'failed', code: string | null, now: number): Record<string, unknown> {
    return this.storage.transactionSync(() => {
      const row = this.known(key);
      this.settle(row, now);
      let run = this.newest(row.task);
      if ((run?.starts ?? 0) === 0) {
        run = this.underWay(row.task, now);
        if (run === undefined && row.once_at === null && !this.justEnded(row.task, now)) {
          this.begin(row, now);
          run = this.newest(row.task);
        }
      }
      if (run === undefined || run.started_at === null || run.outcome !== null)
        return { task: row.task, recorded: false };
      this.storage.sql.exec(
        'UPDATE scheduled_runs SET finished_at=?, outcome=?, code=? WHERE task=? AND due_at=?',
        now,
        outcome,
        outcome === 'failed' ? code : null,
        row.task,
        run.due_at,
      );
      return { task: row.task, recorded: true, due_at: iso(run.due_at), outcome };
    });
  }

  /**
   * One channel's scheduled tasks as the assistant's own list has them: a new one is registered, a changed one follows
   * its new time from now on, and one the channel no longer lists is stopped. Its past runs stay. A registered task
   * listed with another trigger has moved, to another channel or to another `assistant`, and keeps its past.
   */
  sync(
    channel: string,
    listed: readonly ListedTask[],
    now: number,
    assistant: string | null = null,
    edited?: TaskEdit,
  ): Record<string, unknown> {
    return this.storage.transactionSync(() => {
      const registered: string[] = [];
      const changed: string[] = [];
      const refused: { trigger_id: string; reason: string }[] = [];
      for (const entry of listed) {
        const before = this.rowOf(entry);
        const schedule = parseSchedule(entry.cron);
        const reason = (before?.once_at ?? null) !== null ? 'comes_once' : this.refusal(before, schedule, now);
        if (schedule === null || reason !== null) {
          refused.push({ trigger_id: entry.trigger_id, reason: reason ?? 'cron_not_read' });
          continue;
        }
        if (before !== undefined) this.settle(before, now);
        const after = this.merged(before, entry, schedule, { channel, assistant }, now);
        this.put(after);
        this.rehoused(before, after, now, edited);
        if (before === undefined) registered.push(after.task);
        else if (differs(before, after)) changed.push(after.task);
      }
      const listedIds = new Set(listed.map((entry) => entry.trigger_id));
      const stopped = this.tasks()
        .filter((row) => row.channel === channel && row.enabled === 1 && row.once_at === null)
        .filter((row) => !listedIds.has(row.trigger_id))
        .map((row) => {
          this.settle(row, now);
          this.storage.sql.exec('UPDATE scheduled_tasks SET enabled=0 WHERE task=?', row.task);
          return row.task;
        });
      this.purge(now);
      return { channel, registered, changed, stopped, refused };
    });
  }

  /** The registry with each run judged at `now` (assistant.records.v1 ReadSchedules). */
  view(now: number, since = now - VIEW_MS): records.ReadSchedulesResponse {
    return this.storage.transactionSync(() => {
      const rows = this.tasks();
      // A reminder is in no scheduler's list, so setting one compares nothing.
      const seen = rows.filter((row) => row.once_at === null).map((row) => row.seen_at);
      const tasks = rows.map((row) => {
        this.settle(row, now);
        const enabled = row.enabled === 1 && !this.over(row, now);
        return {
          task: row.task,
          name: row.name,
          channel: row.channel,
          cron: row.cron,
          time_zone: row.zone,
          enabled,
          make_up: row.make_up,
          grace_minutes: row.grace_minutes,
          valid_minutes: this.validMinutes(row, now),
          watched_since: isoOrNull(row.watched_since),
          next_at: enabled ? isoOrNull(nextDue(scheduleOf(row), now)) : null,
          runs: this.runs(row.task, since).map((run) => ({
            due_at: iso(run.due_at),
            state: stateOf(run, row.enabled === 1 ? row.make_up : 'none', now),
            made_up: run.made_up === 1,
            starts: run.starts,
            started_at: isoOrNull(run.started_at),
            finished_at: isoOrNull(run.finished_at),
            code: run.code,
          })),
          last_done_at: isoOrNull(this.lastDone(row.task)),
          upcoming: enabled ? dueBetween(scheduleOf(row), now, now + DAY_MS).map(iso) : [],
          ...(row.once_at === null ? {} : { once_at: iso(row.once_at) }),
        };
      });
      return {
        generated_at: iso(now),
        last_sync_at: seen.length === 0 ? null : iso(Math.max(...seen)),
        // A reminder that is over is still switched on in its row.
        tasks: tasks.toSorted((a, b) => Number(b.enabled) - Number(a.enabled)),
      };
    });
  }

  /** The registered tasks as `view` has them, each with its channel, its evidence and the assistant that runs it. */
  registered(now: number): RegisteredTask[] {
    const rows = new Map(this.tasks().map((row) => [row.task, row]));
    return this.view(now).tasks.flatMap((view) => {
      const row = rows.get(view.task);
      return row === undefined
        ? []
        : [{ ...view, channel: row.channel, assistant: row.assistant, evidence: row.evidence }];
    });
  }

  /** The registry in short, for the assistant: the channels' fixed times, and each task's rule, who runs it, its next time and its last three runs. */
  summary(now: number) {
    const { generated_at, last_sync_at } = this.view(now);
    const tasks = this.registered(now).map((task) => ({ ...task, runs: task.runs.slice(-3) }));
    return { generated_at, last_sync_at, slots: this.slots.all(), tasks };
  }

  private tasks(): TaskRow[] {
    return this.storage.sql
      .exec<TaskRow>('SELECT * FROM scheduled_tasks ORDER BY enabled DESC, name, task')
      .toArray()
      .map(rowRead);
  }

  /** From when on the run of `row` due at `due` is late, and until when it is worth making up. */
  private limits(row: TaskRow, due: number): { late_at: number; valid_until: number } {
    const earliest = row.once_at === null ? undefined : row.seen_at;
    return limitsOf(row, scheduleOf(row), due, this.slots.of(row.channel), earliest);
  }

  /** How long after its time the next run of `row` is worth making up. */
  private validMinutes(row: TaskRow, now: number): number {
    if (row.valid_default === 0) return row.valid_minutes;
    const due = nextDue(scheduleOf(row), now) ?? row.once_at;
    return due === null ? row.valid_minutes : Math.round((this.limits(row, due).valid_until - due) / MINUTE_MS);
  }

  private early(row: TaskRow): number {
    return earlyFor(row, this.slots.of(row.channel));
  }

  /** After the alarms of `row` changed: its last run, if it never started, waits for the one that now hands it out. */
  private awaitAlarm(row: TaskRow, now: number): void {
    const run = this.newest(row.task);
    if (run === undefined || run.starts > 0 || !OPEN.has(stateOf(run, row.make_up, now))) return;
    const { late_at, valid_until } = this.limits(row, run.due_at);
    this.storage.sql.exec(
      'UPDATE scheduled_runs SET late_at=MAX(late_at,?), valid_until=MAX(valid_until,?) WHERE task=? AND due_at=?',
      late_at,
      valid_until,
      row.task,
      run.due_at,
    );
  }

  private rehoused(before: TaskRow | undefined, after: TaskRow, now: number, edited?: TaskEdit): void {
    if (before === undefined) return;
    if (before.channel !== after.channel) this.awaitAlarm(after, now);
    edited?.(before, after);
  }

  /** Whether a reminder was told, also a few minutes early, or is too late to be. */
  private over(row: TaskRow, now: number): boolean {
    if (row.once_at === null) return false;
    const run = this.newest(row.task);
    if (run?.due_at !== row.once_at) return now >= this.limits(row, row.once_at).valid_until;
    return !OPEN.has(stateOf(run, row.make_up, now));
  }

  /** A reminder whose time has come, and which was told or called off, is not switched on again: it would never come. */
  private refusePast(row: TaskRow, now: number): void {
    if (row.once_at === null || row.once_at > now || (row.enabled === 1 && !this.over(row, now))) return;
    throw new ProtocolError(
      -32602,
      `The time of this reminder is past: it is ${iso(now)} now. Nothing was changed: send the new time as at.`,
    );
  }

  /**
   * What `change` makes of a reminder's runs. The time it was moved away from is owed no more; one it was told for early,
   * which is not before the new time, keeps the moment it was told, else it would stand for the new one. One called off
   * after its time, before it was told, was not missed.
   */
  private reminderChanged({ task, make_up }: TaskRow, { at, enabled }: TaskChange, now: number): void {
    const { sql } = this.storage;
    if (at !== undefined) {
      sql.exec("DELETE FROM scheduled_runs WHERE task=? AND outcome IS NOT 'done'", task);
      sql.exec('UPDATE OR REPLACE scheduled_runs SET due_at=finished_at WHERE task=? AND due_at>=?', task, at);
    } else if (enabled === false) {
      const run = this.newest(task);
      if (run?.starts === 0 && OPEN.has(stateOf(run, make_up, now)))
        sql.exec('DELETE FROM scheduled_runs WHERE task=? AND due_at=?', task, run.due_at);
    }
  }

  private known(key: string): TaskRow {
    const row = this.storage.sql.exec<TaskRow>('SELECT * FROM scheduled_tasks WHERE task=?', key).toArray()[0];
    if (row === undefined)
      throw new ProtocolError(-32602, 'No scheduled task is registered under this key. Read schedule_list.');
    return rowRead(row);
  }

  private byEvidence(evidence: Evidence): TaskRow | undefined {
    return this.tasks().find((row) => row.evidence === evidence && row.enabled === 1);
  }

  /** The registered row of a listed task: the one with its trigger, else the one it names (its trigger is new). */
  private rowOf(entry: ListedTask): TaskRow | undefined {
    const rows = this.tasks();
    return rows.find((row) => row.trigger_id === entry.trigger_id) ?? rows.find((row) => row.task === entry.task);
  }

  /** Why a listed task cannot be registered, or null. */
  private refusal(before: TaskRow | undefined, schedule: Schedule | null, now: number): string | null {
    if (schedule === null) return 'cron_not_read';
    if (dueBetween(schedule, now, now + DAY_MS).length > RUNS_A_DAY) return 'too_often';
    return before === undefined && this.tasks().length >= TASKS_MAX ? 'registry_full' : null;
  }

  private merged(
    before: TaskRow | undefined,
    entry: Omit<ListedTask, 'cron'>,
    schedule: Schedule,
    { channel, assistant }: Pick<TaskRow, 'channel' | 'assistant'>,
    now: number,
  ): TaskRow {
    const rule = before ?? (schedule.once === undefined ? RULE_DEFAULTS : REMINDER_DEFAULTS);
    return {
      task: before?.task ?? entry.task ?? keyOf(entry.trigger_id),
      trigger_id: entry.trigger_id,
      channel,
      assistant: assistant ?? (before?.trigger_id === entry.trigger_id ? before.assistant : null),
      name: entry.name,
      cron: schedule.cron,
      zone: schedule.zone,
      enabled: entry.enabled ? 1 : 0,
      make_up: entry.make_up ?? rule.make_up,
      grace_minutes: entry.grace_minutes ?? rule.grace_minutes,
      valid_minutes: entry.valid_minutes ?? rule.valid_minutes,
      valid_default: entry.valid_minutes === undefined ? (before?.valid_default ?? 1) : 0,
      evidence: entry.evidence ?? rule.evidence,
      watched_since: before?.watched_since ?? null,
      settled_to: now,
      seen_at: seenAt(before, schedule.once, channel, entry.enabled, now),
      once_at: schedule.once ?? null,
    };
  }

  private put(row: TaskRow): void {
    this.storage.sql.exec(
      `INSERT OR REPLACE INTO scheduled_tasks (task, trigger_id, channel, name, cron, zone, enabled, make_up,
        grace_minutes, valid_minutes, evidence, watched_since, settled_to, seen_at, assistant, once_at, valid_default)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      row.task,
      row.trigger_id,
      row.channel,
      row.name,
      row.cron,
      row.zone,
      row.enabled,
      row.make_up,
      row.grace_minutes,
      row.valid_minutes,
      row.evidence,
      row.watched_since,
      row.settled_to,
      row.seen_at,
      row.assistant,
      row.once_at,
      row.valid_default,
    );
  }

  /** Watches a task that never reported from now on. */
  private watched(row: TaskRow, now: number): void {
    if (row.watched_since !== null) return;
    row.watched_since = now;
    row.settled_to = now;
    this.storage.sql.exec('UPDATE scheduled_tasks SET watched_since=?, settled_to=? WHERE task=?', now, now, row.task);
  }

  /** Writes a run for each time the task was due since the last time this ran, under its rule as it stands. */
  private settle(row: TaskRow, until: number): void {
    if (row.watched_since === null || row.enabled === 0 || until <= row.settled_to) return;
    const dues = dueBetween(scheduleOf(row), row.settled_to, until);
    if (dues[0] !== undefined) this.supersede(row.task, dues[0]);
    for (const due of dues) {
      const { late_at, valid_until } = this.limits(row, due);
      this.storage.sql.exec(
        'INSERT OR IGNORE INTO scheduled_runs (task, due_at, late_at, valid_until) VALUES (?,?,?,?)',
        row.task,
        due,
        late_at,
        valid_until,
      );
    }
    row.settled_to = until;
    this.storage.sql.exec('UPDATE scheduled_tasks SET settled_to=? WHERE task=?', until, row.task);
  }

  /**
   * Once `task` is due again, a run before it is not made up any more, also one of the time it had before a change. One
   * that was still waiting for its alarm then was never late: the new time took its place.
   */
  private supersede(task: string, due: number): void {
    const { sql } = this.storage;
    sql.exec('DELETE FROM scheduled_runs WHERE task=? AND due_at<? AND starts=0 AND late_at>?', task, due, due);
    sql.exec(
      `UPDATE scheduled_runs SET late_at=MIN(late_at,?), valid_until=?
       WHERE task=? AND due_at<? AND valid_until>? AND outcome IS NOT 'done'`,
      due,
      due,
      task,
      due,
      due,
    );
  }

  /** From its first start on, the task is watched: from the time it is due for, or from the next one when that is past. */
  private watch(row: TaskRow, due: number, now: number): void {
    const open = now < this.limits(row, due).valid_until;
    const first = open ? due : (nextDue(scheduleOf(row), now) ?? now);
    row.watched_since = first;
    row.settled_to = open ? due - 1 : now;
    this.storage.sql.exec(
      'UPDATE scheduled_tasks SET watched_since=?, settled_to=? WHERE task=?',
      first,
      row.settled_to,
      row.task,
    );
  }

  /**
   * Starts the run that is due by the task's time, else the newest one while it is still open: a run of the time the
   * task had before a change is owed like any other. With neither, it is an extra run and nothing is recorded; a
   * reminder has none, so that a trigger left behind by one that was moved or called off tells nothing.
   */
  private begin(row: TaskRow, now: number): { due_at: number | null; go: boolean; reason: StartAnswer['reason'] } {
    const extra =
      row.once_at === null
        ? ({ due_at: null, go: true, reason: 'extra' } as const)
        : ({ due_at: null, go: false, reason: 'too_late' } as const);
    if (row.enabled === 0) return extra;
    const last = lastDue(scheduleOf(row), now + this.early(row));
    if (last !== null && row.watched_since === null) this.watch(row, last, now);
    this.settle(row, Math.max(now, last ?? now));
    const run = this.newest(row.task);
    if (run === undefined) return extra;
    const due = run.due_at;
    const state = stateOf(run, row.make_up, now);
    if ((last === null || due < last) && !OPEN.has(state)) return extra;
    if (state === 'done') return { due_at: due, go: false, reason: 'done' };
    if (state === 'running') return { due_at: due, go: now - (run.started_at ?? 0) < REPLAY_MS, reason: 'running' };
    if (now >= run.valid_until || run.starts >= STARTS_MAX) return { due_at: due, go: false, reason: 'too_late' };
    const madeUp = run.starts > 0 || now >= run.late_at;
    this.storage.sql.exec(
      `UPDATE scheduled_runs SET starts=starts+1, made_up=?, started_at=?, finished_at=NULL, outcome=NULL, code=NULL,
        offered_at=NULL WHERE task=? AND due_at=?`,
      madeUp ? 1 : 0,
      now,
      row.task,
      due,
    );
    return { due_at: due, go: true, reason: madeUp ? 'made_up' : 'start' };
  }

  /**
   * The other tasks' owed runs, each handed out at most once in OFFER_MS, the one that expires first first. Those of
   * another assistant are left to it: `assistant` cannot fire their triggers.
   */
  private offer(self: string, assistant: string | null, now: number): OwedRun[] {
    const owed: (OwedRun & { until: number })[] = [];
    for (const row of this.tasks()) {
      if (row.task === self || row.enabled === 0 || row.once_at !== null) continue;
      if (assistant !== null && row.assistant !== null && row.assistant !== assistant) continue;
      this.settle(row, now);
      const run = this.newest(row.task);
      if (run === undefined || stateOf(run, row.make_up, now) !== 'owed') continue;
      if (run.offered_at !== null && now - run.offered_at < OFFER_MS) continue;
      this.storage.sql.exec(
        'UPDATE scheduled_runs SET offered_at=? WHERE task=? AND due_at=?',
        now,
        row.task,
        run.due_at,
      );
      owed.push({
        task: row.task,
        name: row.name,
        trigger_id: row.trigger_id,
        due_at: iso(run.due_at),
        until: run.valid_until,
      });
    }
    return owed.sort((a, b) => a.until - b.until).map(({ until: _until, ...run }) => run);
  }

  /** Drops the runs past KEEP_MS. A task's last done one stays, so that a yearly task is still known to have been done. */
  private purge(now: number): void {
    this.storage.sql.exec(
      `DELETE FROM scheduled_runs WHERE due_at<? AND due_at IS NOT
        (SELECT MAX(done.due_at) FROM scheduled_runs AS done WHERE done.task=scheduled_runs.task AND done.outcome='done')`,
      now - KEEP_MS,
    );
  }

  /** The latest run that started a while ago at most and has not ended. */
  private underWay(task: string, now: number): RunRow | undefined {
    return this.storage.sql
      .exec<RunRow>(
        'SELECT * FROM scheduled_runs WHERE task=? AND outcome IS NULL AND started_at>? ORDER BY due_at DESC LIMIT 1',
        task,
        now - RUNNING_MS,
      )
      .toArray()[0];
  }

  /** Whether a run of `task` ended so lately that another end is the same one, said again. */
  private justEnded(task: string, now: number): boolean {
    return (
      this.storage.sql
        .exec('SELECT 1 FROM scheduled_runs WHERE task=? AND finished_at>?', task, now - REPLAY_MS)
        .toArray().length > 0
    );
  }

  private runs(task: string, since: number): RunRow[] {
    return this.storage.sql
      .exec<RunRow>('SELECT * FROM scheduled_runs WHERE task=? AND due_at>=? ORDER BY due_at', task, since)
      .toArray();
  }

  private lastDone(task: string): number | null {
    const last = this.storage.sql
      .exec<{
        at: number | null;
      }>("SELECT MAX(finished_at) AS at FROM scheduled_runs WHERE task=? AND outcome='done'", task)
      .toArray()[0];
    return last?.at ?? null;
  }

  private newest(task: string): RunRow | undefined {
    return this.storage.sql
      .exec<RunRow>('SELECT * FROM scheduled_runs WHERE task=? ORDER BY due_at DESC LIMIT 1', task)
      .toArray()[0];
  }
}

/** The time `change` gives a task, or the one it has. A reminder stays one, and a task that comes again never ends as one. */
function timeOf({ at, cron }: TaskChange, before: TaskRow | undefined, now: number): Schedule | null {
  if (before !== undefined && at === undefined && cron === undefined) return scheduleOf(before);
  const once = at !== undefined;
  if ((once && cron !== undefined) || (before !== undefined && (before.once_at !== null) !== once))
    throw new ProtocolError(
      -32602,
      'A task either comes again by its cron or comes once, and stays that. Nothing was changed: add a new task instead.',
    );
  if (!once) return parseSchedule(cron ?? '');
  const schedule = onceAt(at);
  if ((schedule.once ?? 0) <= now)
    throw new ProtocolError(-32602, `This time is past: it is ${iso(now)} now. Nothing was changed.`);
  return schedule;
}

/** A task's time as it is written: the zone before the five fields. */
export const cronOf = ({ cron, zone }: Pick<TaskRow, 'cron' | 'zone'>): string => `CRON_TZ=${zone} ${cron}`;

/** The key of a task registered without one: from its trigger, so a second list finds the same. */
function keyOf(trigger: string): string {
  return `task-${trigger
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(-10)}`;
}

function differs(before: TaskRow, after: TaskRow): boolean {
  const { settled_to: _s, seen_at: _a, watched_since: _w, ...old } = before;
  return Object.entries(old).some(([name, value]) => after[name as keyof typeof old] !== value);
}
