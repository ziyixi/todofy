/**
 * The `jobs` plugin of the service framework for a Worker (docs/jobs.md): which slot of a declared job runs, when it is
 * tried again, when it is given up and what is recorded of it. packages/go-jobkit/durable keeps the same rules on the
 * VPS; packages/go-jobkit/durable/testdata/slots.json holds both to them.
 *
 * The app's Durable Object calls `look` from its Alarm and sets the next Alarm to what it answers. The job's own code
 * only does the work, and says that it is done, when it wants to go on, or why it failed.
 */
import { Cron } from 'croner';
import type { Job as JobReport } from '@ziyixi/proto/common/jobs/v1/jobs_wire';
import type { Operation } from '@ziyixi/proto/common/operations/v1/operations_wire';

/** What a status says of a job: `ScheduledJob.report`. */
export type { JobReport };

/** One `[[jobs]]` row of the app's app.toml, as the service catalog writes it into the app's source. */
export interface Job {
  readonly id: string;
  /** Five cron fields, read in `timeZone`. */
  readonly schedule: string;
  readonly timeZone: string;
  /** `latest` runs only the newest slot; `each` runs every slot that was not done, oldest first. */
  readonly catchUp: 'latest' | 'each';
  /** What one try may take, and how long after its time a slot is still tried. */
  readonly timeoutMinutes: number;
  readonly giveUpHours: number;
}

export type SlotState = 'owed' | 'running' | 'failed' | 'done' | 'missed';

/** One scheduled time of a job and how it went; times are epoch ms. */
export interface Slot {
  /** The scheduled time: the same for every try, so names and keys made from it repeat. */
  readonly at: number;
  readonly state: SlotState;
  /** Why the last try failed or the slot was missed; empty when neither happened. */
  readonly code: string;
  readonly tries: number;
  /** When it wants its next piece of work. */
  readonly next: number;
  /** When the first and the last try started, and when the last one ended; 0 before. */
  readonly started: number;
  readonly tried: number;
  readonly ended: number;
  readonly counts: Readonly<Record<string, number>>;
}

/** Where a job's slots are kept, one value a job: a Durable Object's `ctx.storage.kv`. */
export interface JobStore {
  get(key: string): unknown;
  put(key: string, value: unknown): void;
}

/** What the job's code says after a piece of work: done with its counts, the time of its next piece, or a code. */
export type Progress =
  { readonly done: Readonly<Record<string, number>> } | { readonly next: number } | { readonly failed: string };
export type Work = (slot: Slot) => Promise<Progress>;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** How long after a failed try the next one starts; the VPS looks once an hour. */
export const RETRY_MS = HOUR_MS;
/** How long after its time (and one full run) a slot that is not done counts as late. */
const LATE_MS = 2 * HOUR_MS;
const KEPT_SLOTS = 40;
/** What `common.jobs.v1.Job.recent_runs` holds at most. */
export const REPORTED_SLOTS = 8;

/**
 * Whether an object that starts has to set its Alarm for `due`: it has none, or a later one. A release may add a job or
 * move its time, and the Alarm the former code left knows nothing of it.
 */
export async function alarmLate(storage: { getAlarm(): Promise<number | null> }, due: number): Promise<boolean> {
  const set = await storage.getAlarm();
  return set === null || set > due;
}

/** The key of a job's slots, which an app that backs up its KV leaves out. */
export const jobKey = ({ id }: Pick<Job, 'id'>): string => `job:${id}`;

const clocks = new Map<string, Cron>();

function clock({ schedule, timeZone }: Job): Cron {
  const key = `${timeZone} ${schedule}`;
  const known = clocks.get(key) ?? new Cron(schedule, { timezone: timeZone, mode: '5-part' });
  clocks.set(key, known);
  return known;
}

/** The first scheduled time after `after`; null for a schedule that never comes again. */
export function nextSlot(job: Job, after: number): number | null {
  return clock(job).nextRun(new Date(after))?.getTime() ?? null;
}

/** The last scheduled time up to `until`, that time included. */
export function newestSlot(job: Job, until: number): number | null {
  return (
    clock(job)
      .previousRuns(1, new Date(until + 1))[0]
      ?.getTime() ?? null
  );
}

/** The scheduled times after `after` and up to `until`, oldest first and at most the newest KEPT_SLOTS of them. */
function slotsBetween(job: Job, after: number, until: number): number[] {
  const found: number[] = [];
  let at = newestSlot(job, until);
  while (at !== null && at > after && found.length < KEPT_SLOTS) {
    found.push(at);
    at = newestSlot(job, at - 1);
  }
  return found.reverse();
}

const EMPTY = { code: '', tries: 0, started: 0, tried: 0, ended: 0, counts: {} } as const;
const owe = (at: number): Slot => ({ at, next: at, state: 'owed', ...EMPTY });
const open = (slot: Slot): boolean => slot.state !== 'done' && slot.state !== 'missed';
const limitOf = (job: Job, slot: Slot): number => slot.tried + job.timeoutMinutes * MINUTE_MS;

/**
 * Slots brought up to `now`, oldest first: new ones owed, those too old or replaced by a newer one given up. A slot
 * under way keeps its place until its limit, since its pieces go on from one look to the next.
 */
function upToDate(job: Job, slots: readonly Slot[], now: number): Slot[] {
  const newest = newestSlot(job, now);
  const last = slots.at(-1);
  // A job seen for the first time owes no past.
  const fresh = last ? slotsBetween(job, last.at, now) : newest === null ? [] : [newest];
  const all = [...slots, ...fresh.map(owe)];
  const latest = all.findLast(open);
  return all.map((slot): Slot => {
    if (!open(slot)) return slot;
    const missed = (code: string): Slot => ({ ...slot, state: 'missed', code: slot.code || code, ended: now });
    if (now >= slot.at + job.giveUpHours * HOUR_MS) return missed(last ? 'job_too_late' : 'job_first_seen');
    const underWay = slot.state === 'running' && now < limitOf(job, slot);
    return job.catchUp === 'latest' && slot !== latest && !underWay ? missed('job_superseded') : slot;
  });
}

const iso = (ms: number): string => new Date(ms).toISOString();

const STATES = {
  owed: 'queued',
  running: 'running',
  failed: 'running', // another try follows until the slot is given up
  done: 'succeeded',
  missed: 'failed',
} as const satisfies Record<SlotState, Operation['state']>;

function operation(job: Job, slot: Slot): Operation {
  const over = !open(slot);
  return {
    name: `operations/${job.id}-${iso(slot.at).slice(0, 16).replace(/[-:]/g, '').toLowerCase()}`,
    kind: job.id,
    state: STATES[slot.state],
    create_time: iso(slot.at),
    ...(slot.started ? { start_time: iso(slot.started) } : {}),
    ...(over ? { end_time: iso(slot.ended) } : {}),
    expire_time: iso(slot.at + job.giveUpHours * HOUR_MS),
    ...(slot.code ? { error: { reason: slot.code, retryable: !over } } : {}),
    counters: { ...slot.counts },
    attempt_count: slot.tries,
  };
}

/** Whatever the work throws is recorded without its text. */
async function attempt(work: Work, slot: Slot): Promise<Progress> {
  try {
    return await work(slot);
  } catch {
    return { failed: 'internal' };
  }
}

/**
 * One declared job and its slots in the store. A Durable Object runs one call at a time, so two looks never share a
 * slot; the app makes this object anew for every call.
 */
export class ScheduledJob {
  private readonly job: Job;
  private readonly store: JobStore;

  constructor(job: Job, store: JobStore) {
    this.job = job;
    this.store = store;
  }

  /** The slots kept, oldest first, as the last look left them. */
  slots(): readonly Slot[] {
    return (this.store.get(jobKey(this.job)) ?? []) as readonly Slot[];
  }

  private save(slots: readonly Slot[]): void {
    this.store.put(jobKey(this.job), slots.slice(-KEPT_SLOTS));
  }

  private replace(slot: Slot): void {
    this.save(this.slots().map((known) => (known.at === slot.at ? slot : known)));
  }

  /** The slot of the scheduled time `at` as the last look left it; undefined for one not kept. */
  slot(at: number): Slot | undefined {
    return this.slots().find((slot) => slot.at === at);
  }

  /** When the next look is due: at once for a job never looked at, Infinity for one that never comes again. */
  due(): number {
    const slots = this.slots();
    const last = slots.at(-1);
    if (!last) return 0;
    const waiting = slots.filter(open);
    // The others wait for the slot under way, also when their time has come.
    const underWay = waiting.filter((slot) => slot.state === 'running');
    const turns = underWay.length > 0 ? underWay : waiting;
    return Math.min(nextSlot(this.job, last.at) ?? Infinity, ...turns.map((slot) => slot.next));
  }

  /** Owes one more slot, at the current minute: a run on demand. The next look runs it. */
  owe(now: number): Slot {
    const at = Math.floor(now / MINUTE_MS) * MINUTE_MS;
    const slots = upToDate(this.job, this.slots(), now);
    const known = slots.find((slot) => slot.at === at);
    this.save(known ? slots : [...slots, owe(at)]);
    return known ?? owe(at);
  }

  /**
   * One look at the job: brings its slots up to now, does a piece of the one under way or else of the oldest whose time
   * has come, and answers when to look again. Whatever the work throws is recorded, never thrown; only a failure of the
   * store itself is.
   */
  async look(now: number, work: Work): Promise<number> {
    this.save(upToDate(this.job, this.slots(), now));
    const waiting = this.slots().filter(open);
    const turn = waiting.find((slot) => slot.state === 'running') ?? waiting.find((slot) => slot.next <= now);
    if (turn && turn.next <= now) await this.piece(turn, now, work);
    return Math.max(now, this.due());
  }

  private async piece(before: Slot, now: number, work: Work): Promise<void> {
    let slot = before;
    if (slot.state !== 'running') {
      const started = slot.started || now;
      slot = { ...slot, state: 'running', code: '', tries: slot.tries + 1, started, tried: now };
      this.replace(slot);
    }
    const limit = limitOf(this.job, slot);
    const progress = now < limit ? await attempt(work, slot) : { failed: 'job_timeout' };
    if ('next' in progress) slot = { ...slot, next: Math.min(progress.next, limit) };
    else if ('done' in progress) slot = { ...slot, state: 'done', ended: now, counts: progress.done };
    else slot = { ...slot, state: 'failed', code: progress.failed, ended: now, next: now + RETRY_MS };
    this.replace(slot);
  }

  report(now: number): JobReport {
    return jobReport(this.job, this.slots(), now);
  }
}

/**
 * A job as `common.jobs.v1` tells it: from the clock and its slots, oldest first, so also for a job that never ran. A job
 * whose record is elsewhere (the website's check, whose runs GitHub keeps) gives the slots it reads there.
 */
export function jobReport(job: Job, slots: readonly Slot[], now: number): JobReport {
  const next = nextSlot(job, now);
  const expected = newestSlot(job, now - LATE_MS - job.timeoutMinutes * MINUTE_MS);
  return {
    name: `jobs/${job.id}`,
    ...(next === null ? {} : { next_run_time: iso(next) }),
    ...(expected === null ? {} : { expected_run_time: iso(expected) }),
    late: expected !== null && isLate(slots, expected),
    recent_runs: slots
      .slice(-REPORTED_SLOTS)
      .reverse()
      .map((slot) => operation(job, slot)),
  };
}

/** Whether the slot of `expected` is not done, by it or a newer one; a job younger than it is only new. */
function isLate(slots: readonly Slot[], expected: number): boolean {
  if (slots.length === 0) return true;
  const done = slots.some((slot) => slot.at >= expected && (slot.state === 'done' || slot.code === 'job_first_seen'));
  return !done && slots.some((slot) => slot.at <= expected);
}
