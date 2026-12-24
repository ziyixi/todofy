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
 * - A run is done once: a second start is told to stop while the first runs or once it is done.
 * - An assistant whose scheduler is only an alarm holds none of the times: it asks what is due (`next`) and is handed its
 *   tasks one by one, an owed one like any other. A task is one assistant's (`assistant`) until it is handed over (`hand`).
 *
 * Only the assistant's own tasks belong here. The scheduled runs of the owner's Claude projects, the GitHub workflows
 * and the apps' own crons are watched by Home and never mixed in. Every name and code is data from the assistant.
 */
import { ProtocolError } from '@modelcontextprotocol/server';
import type * as records from '@ziyixi/proto/assistant/records/v1/records_service_wire';
import { dueBetween, lastDue, nextDue, parseSchedule, type Schedule } from './cron.ts';

export type ScheduleStorage = Pick<DurableObjectStorage, 'sql' | 'transactionSync'>;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** How a missed run is made up (assistant.records.v1 ScheduledTask.make_up). */
export const MAKE_UPS = ['rerun', 'rerun_unstarted', 'none'] as const;
export type MakeUp = (typeof MAKE_UPS)[number];
/**
 * What tells the registry that a task runs: the task itself (`checkin`), or a call only that task makes, which the
 * server records by itself: the morning's full day_brief, the ops round's check-in and the full ops_brief.
 */
export const EVIDENCE = ['checkin', 'day_brief', 'ops_round', 'ops_brief'] as const;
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
const RULE_DEFAULTS = { make_up: 'rerun', grace_minutes: 30, valid_minutes: 12 * 60, evidence: 'checkin' } as const;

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
const scheduleOf = (row: Pick<TaskRow, 'cron' | 'zone'>): Schedule => ({ cron: row.cron, zone: row.zone });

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

export class ScheduleStore {
  private readonly storage: ScheduleStorage;

  constructor(storage: ScheduleStorage) {
    this.storage = storage;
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
        assistant TEXT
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
    if (!columns.some((column) => column.name === 'assistant'))
      storage.sql.exec('ALTER TABLE scheduled_tasks ADD COLUMN assistant TEXT');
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
        sync_due: now - row.seen_at > SYNC_MS,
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

  /** As startBy, for a caller that is handed no owed run (the ops round). */
  noteStart(evidence: Evidence, now: number): void {
    const row = this.byEvidence(evidence);
    if (row !== undefined)
      this.storage.transactionSync(() => {
        this.begin(row, now);
      });
  }

  /** Alarm dispatch needs the enabled tasks without settling runs in other channels as `registered` does. */
  enabledTasks(): TaskRow[] {
    return this.tasks().filter((row) => row.enabled === 1);
  }

  /**
   * Starts the run `assistant` is to do next, of its own tasks alone: one that is due, or owed. The one that is worth
   * making up for the shortest time goes first; null when there is none left.
   */
  next(assistant: string, now: number, channel?: string): StartAnswer | null {
    return this.storage.transactionSync(() => {
      const open = this.enabledTasks()
        .filter((row) => row.assistant === assistant && (channel === undefined || row.channel === channel))
        .flatMap((row) => {
          this.settle(row, Math.max(now, lastDue(scheduleOf(row), now + EARLY_MS) ?? now));
          const run = this.newest(row.task);
          const state = run === undefined ? null : stateOf(run, row.make_up, now);
          return run !== undefined && (state === 'waiting' || state === 'owed')
            ? [{ row, until: run.valid_until }]
            : [];
        })
        .sort((a, b) => a.until - b.until)[0];
      this.purge(now);
      if (open === undefined) return null;
      // There is no list to compare with here: the registry is the schedule, and handing a task out confirms it.
      this.storage.sql.exec('UPDATE scheduled_tasks SET seen_at=? WHERE task=?', now, open.row.task);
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
   * time holds from now on. Refused with a reason a caller can act on.
   */
  set(change: TaskChange, assistant: string, now: number): { created: boolean; next_at: string | null } {
    return this.storage.transactionSync(() => {
      const before = this.tasks().find((row) => row.task === change.task);
      const name = change.name ?? before?.name;
      const cron = change.cron ?? (before === undefined ? undefined : cronOf(before));
      if (name === undefined || cron === undefined)
        throw new ProtocolError(-32602, 'A new task needs its name and its cron.');
      const defaults = before ?? { trigger_id: `own-${change.task}`, enabled: 1, channel: NO_CHANNEL, assistant };
      const entry = {
        ...change,
        name,
        cron,
        enabled: change.enabled ?? defaults.enabled === 1,
        trigger_id: defaults.trigger_id,
      };
      const schedule = parseSchedule(cron);
      const reason = this.refusal(before, schedule, now);
      if (schedule === null || reason !== null)
        throw new ProtocolError(-32602, `The task was not changed: ${reason ?? 'cron_not_read'}.`);
      if (before !== undefined) this.settle(before, now);
      const channel = change.channel ?? defaults.channel;
      const after = this.merged(before, entry, schedule, { channel, assistant: defaults.assistant }, now);
      this.put(after);
      if (before === undefined) this.watched(after, now);
      return {
        created: before === undefined,
        next_at: after.enabled === 1 ? isoOrNull(nextDue(schedule, now)) : null,
      };
    });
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
   * was due and never said it started is taken as started now, unless an end was just told: that one is told again.
   */
  finish(key: string, outcome: 'done' | 'failed', code: string | null, now: number): Record<string, unknown> {
    return this.storage.transactionSync(() => {
      const row = this.known(key);
      this.settle(row, now);
      let run = this.newest(row.task);
      if ((run?.starts ?? 0) === 0) {
        run = this.underWay(row.task, now);
        if (run === undefined && !this.justEnded(row.task, now)) {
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

  /** The end the server itself saw, for the task that has `evidence`. */
  finishBy(evidence: Evidence, outcome: 'done' | 'failed', code: string | null, now: number): void {
    const row = this.byEvidence(evidence);
    if (row !== undefined) this.finish(row.task, outcome, code, now);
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
  ): Record<string, unknown> {
    return this.storage.transactionSync(() => {
      const registered: string[] = [];
      const changed: string[] = [];
      const refused: { trigger_id: string; reason: string }[] = [];
      for (const entry of listed) {
        const before = this.rowOf(entry);
        const schedule = parseSchedule(entry.cron);
        const reason = this.refusal(before, schedule, now);
        if (schedule === null || reason !== null) {
          refused.push({ trigger_id: entry.trigger_id, reason: reason ?? 'cron_not_read' });
          continue;
        }
        if (before !== undefined) this.settle(before, now);
        const after = this.merged(before, entry, schedule, { channel, assistant }, now);
        this.put(after);
        if (before === undefined) registered.push(after.task);
        else if (differs(before, after)) changed.push(after.task);
      }
      const listedIds = new Set(listed.map((entry) => entry.trigger_id));
      const stopped = this.tasks()
        .filter((row) => row.channel === channel && row.enabled === 1 && !listedIds.has(row.trigger_id))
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
      const seen = rows.map((row) => row.seen_at);
      return {
        generated_at: iso(now),
        last_sync_at: seen.length === 0 ? null : iso(Math.max(...seen)),
        tasks: rows.map((row) => {
          this.settle(row, now);
          return {
            task: row.task,
            name: row.name,
            channel: row.channel,
            cron: row.cron,
            time_zone: row.zone,
            enabled: row.enabled === 1,
            make_up: row.make_up,
            grace_minutes: row.grace_minutes,
            valid_minutes: row.valid_minutes,
            watched_since: isoOrNull(row.watched_since),
            next_at: row.enabled === 1 ? isoOrNull(nextDue(scheduleOf(row), now)) : null,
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
            upcoming: row.enabled === 1 ? dueBetween(scheduleOf(row), now, now + DAY_MS).map(iso) : [],
          };
        }),
      };
    });
  }

  /** The registered tasks as `view` has them, each with its channel, its evidence and the assistant that runs it. */
  registered(now: number): RegisteredTask[] {
    const views = new Map(this.view(now).tasks.map((task) => [task.task, task]));
    return this.tasks().flatMap(({ task, channel, assistant, evidence }) => {
      const view = views.get(task);
      return view === undefined ? [] : [{ ...view, channel, assistant, evidence }];
    });
  }

  /** The registry in short, for the assistant: each task's rule, who runs it, its next time and its last three runs. */
  summary(now: number): Record<string, unknown> {
    const { generated_at, last_sync_at } = this.view(now);
    const tasks = this.registered(now).map((task) => ({ ...task, runs: task.runs.slice(-3) }));
    return { generated_at, last_sync_at, tasks };
  }

  private tasks(): TaskRow[] {
    return this.storage.sql.exec<TaskRow>('SELECT * FROM scheduled_tasks ORDER BY enabled DESC, name, task').toArray();
  }

  private known(key: string): TaskRow {
    const row = this.storage.sql.exec<TaskRow>('SELECT * FROM scheduled_tasks WHERE task=?', key).toArray()[0];
    if (row === undefined)
      throw new ProtocolError(-32602, 'No scheduled task is registered under this key. Read schedule_list.');
    return row;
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
    entry: ListedTask,
    schedule: Schedule,
    { channel, assistant }: Pick<TaskRow, 'channel' | 'assistant'>,
    now: number,
  ): TaskRow {
    const rule = before ?? RULE_DEFAULTS;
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
      evidence: entry.evidence ?? rule.evidence,
      watched_since: before?.watched_since ?? null,
      settled_to: now,
      seen_at: now,
    };
  }

  private put(row: TaskRow): void {
    this.storage.sql.exec(
      `INSERT OR REPLACE INTO scheduled_tasks (task, trigger_id, channel, name, cron, zone, enabled, make_up,
        grace_minutes, valid_minutes, evidence, watched_since, settled_to, seen_at, assistant)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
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
    const schedule = scheduleOf(row);
    for (const due of dueBetween(schedule, row.settled_to, until)) {
      const valid = Math.min(due + row.valid_minutes * MINUTE_MS, nextDue(schedule, due) ?? Number.POSITIVE_INFINITY);
      this.storage.sql.exec(
        'INSERT OR IGNORE INTO scheduled_runs (task, due_at, late_at, valid_until) VALUES (?,?,?,?)',
        row.task,
        due,
        Math.min(due + row.grace_minutes * MINUTE_MS, valid),
        valid,
      );
    }
    row.settled_to = until;
    this.storage.sql.exec('UPDATE scheduled_tasks SET settled_to=? WHERE task=?', until, row.task);
  }

  /** From its first start on, the task is watched: from the time it is due for, or from the next one when that is past. */
  private watch(row: TaskRow, due: number, now: number): void {
    const open = now < due + row.valid_minutes * MINUTE_MS;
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
   * task had before a change is owed like any other. With neither, it is an extra run and nothing is recorded.
   */
  private begin(row: TaskRow, now: number): { due_at: number | null; go: boolean; reason: StartAnswer['reason'] } {
    const extra = { due_at: null, go: true, reason: 'extra' } as const;
    if (row.enabled === 0) return extra;
    const last = lastDue(scheduleOf(row), now + EARLY_MS);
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
      if (row.task === self || row.enabled === 0) continue;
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
