/**
 * The app's own monthly restore drill: its newest complete backup, restored by its own restore code (restore.ts's drill
 * mode) into a scratch object of its Durable Object class named DRILL_OBJECT. The app's main object keeps the drill's
 * record in its KV under DRILL_KEY: it starts a drill in the scratch every DRILL_INTERVAL_MS (DRILL_RETRY_MS after one
 * that failed), reads the scratch's state back every DRILL_POLL_MS while one runs, and reports two Ops conditions,
 * restore_drill_failed (the newest drill failed) and restore_drill_stale (no passed drill for DRILL_STALE_MS, counted
 * from the first drill while none has passed). The record also names the backup the newest passed drill restored
 * (`passed_backup`): applyRetention never deletes it (provenBackup), so a copy known to restore exists from the first
 * passed drill on, whatever later drills find (contracts/backup-retention-v1, rule 4). The scratch runs the drill from
 * its own Alarm and empties itself at its
 * end (restore.ts); one still running after DRILL_DEADLINE_MS fails `drill_timeout`. A call to the scratch that throws
 * is tried again DRILL_POLL_MS later and never counts as a failed drill. An app that passes its release (BUILD_SHA) to
 * drillTick and drillDue has a failed drill tried again at once under a new release, not a day later: a fix is proved
 * when it ships.
 *
 * An app whose backups turn over sooner than that gives its own pace (DrillPace) to drillDue and drillOps.
 *
 * Each app wires three things: its class answers drillStart() and drillState() only in the scratch (startDrill and its
 * restore's restoreState), lets the scratch's Alarm run the restore's steps, and has its main object's Alarm call
 * drillTick() when drillDue() comes. Logs carry codes, counts and times only, never row content.
 */
import type { RestoreState, SqlRestore } from './restore.ts';
import type { BackupStorage } from './job.ts';

// Plain literals: a bundler keeps a computed top-level constant even in an app that never imports this module.
/** The scratch object's name, in the app's own Durable Object namespace. */
export const DRILL_OBJECT = 'restore-drill-own';
/** The main object's record of its drills, in its KV. */
export const DRILL_KEY = 'own_restore_drill';
/** A passed drill is repeated after 30 days. */
export const DRILL_INTERVAL_MS = 2_592_000_000;
/** A failed drill, or one whose start was refused, is repeated after a day. */
export const DRILL_RETRY_MS = 86_400_000;
/** While a drill runs, the main object reads the scratch back every 5 minutes. */
export const DRILL_POLL_MS = 300_000;
/** A drill still running after 6 hours fails `drill_timeout`. */
export const DRILL_DEADLINE_MS = 21_600_000;
/** restore_drill_stale: no passed drill for 35 days. */
export const DRILL_STALE_MS = 3_024_000_000;

/** How often a passed drill is repeated, and after how long without one restore_drill_stale says so. */
export interface DrillPace {
  readonly intervalMs: number;
  readonly staleMs: number;
}
const MONTHLY: DrillPace = { intervalMs: DRILL_INTERVAL_MS, staleMs: DRILL_STALE_MS };

/** A drill's end, as the main object keeps it. */
export interface DrillOutcome {
  readonly started_at: number;
  readonly finished_at: number;
  /** The backup the scratch restored (`backups/<job start>/`), '' when it did not start. */
  readonly backup: string;
  /** '' for a passed drill; else the restore's error code, its start's refusal or `drill_timeout`. */
  readonly code: string;
  /** Rows (and KV keys) the scratch loaded and read back. */
  readonly rows: number;
  /** The release that kept this end, when the app passes one (drillTick's `build`). */
  readonly build?: string;
}

export interface DrillRecord {
  /** When the first drill was due: restore_drill_stale counts from here while none has passed. */
  readonly since: number;
  /** The drill running in the scratch: when it started and when the scratch was last read. */
  readonly running: { readonly started_at: number; readonly checked_at: number } | null;
  readonly last: DrillOutcome | null;
  readonly last_passed_at: number | null;
  /** The backup the newest passed drill restored (`backups/<job start>/`); absent in records from before it was kept. */
  readonly passed_backup?: string;
  /** A call to the scratch threw: the next one is due then. */
  readonly retry_at?: number;
}

/**
 * What drillTick reads of the scratch's restore state: sqlRestore's own, or the view an app with a restore of its own
 * makes of its state (Mailsort's and Watch's restore.ts drillView).
 */
export type DrillState = Pick<RestoreState, 'backup' | 'phase' | 'drill' | 'loaded' | 'error_code' | 'verification'>;

/** The scratch's two calls; the app's class answers them only in the object named DRILL_OBJECT. */
export interface DrillScratch {
  /** Starts (or resumes) a drill of the newest complete backup: null, or the start's refusal code. */
  drillStart(): Promise<string | null>;
  /** The scratch's restore state, or null before its first drill. */
  drillState(): Promise<DrillState | null>;
}

export interface DrillCondition<S> {
  readonly code: 'restore_drill_failed' | 'restore_drill_stale';
  readonly severity: S;
  readonly metrics: Record<string, number>;
}

function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ event: 'own_restore_drill', ...fields }));
}

/** In the scratch: starts (or resumes) a drill of the newest complete backup; the caller arms its Alarm on null. */
export async function startDrill(
  restore: Pick<SqlRestore, 'startRestore'>,
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  now: number,
): Promise<string | null> {
  const started = await restore.startRestore(storage, bucket, '', now, { drill: true });
  return started.ok ? null : started.code;
}

/** The main object's record, or null before its first drill. */
export function drillRecord(kv: Pick<BackupStorage['kv'], 'get'>): DrillRecord | null {
  return kv.get<DrillRecord>(DRILL_KEY) ?? null;
}

/**
 * When the main object's next drill call is due: at once before the first drill, and at once after a failed one kept
 * under another release than `build` (when the app passes it).
 */
export function drillDue(record: DrillRecord | null, now: number, build?: string, pace = MONTHLY): number {
  if (record === null) return now;
  if (record.retry_at !== undefined) return record.retry_at;
  if (record.running !== null) return record.running.checked_at + DRILL_POLL_MS;
  if (record.last === null) return record.since;
  if (build !== undefined && record.last.code !== '' && record.last.build !== build) return now;
  return record.last.finished_at + (record.last.code === '' ? pace.intervalMs : DRILL_RETRY_MS);
}

function loadedRows(state: DrillState | null): number {
  return state === null ? 0 : Object.values(state.loaded).reduce((sum, rows) => sum + rows, 0);
}

/** The main object's drill call: its time and the app's release, when it passes one. */
interface TickAt {
  readonly now: number;
  readonly build: string | undefined;
}

function ended(record: DrillRecord, started: number, code: string, state: DrillState | null, at: TickAt): DrillRecord {
  const { now, build } = at;
  const last: DrillOutcome = {
    started_at: started,
    finished_at: now,
    backup: state?.backup ?? '',
    code,
    rows: loadedRows(state),
    ...(build === undefined ? {} : { build }),
  };
  log({ ok: code === '', code, backup: last.backup, rows: last.rows, seconds: Math.round((now - started) / 1000) });
  const passed = code === '' && last.backup !== '' ? last.backup : record.passed_backup;
  return {
    since: record.since,
    running: null,
    last,
    last_passed_at: code === '' ? now : record.last_passed_at,
    ...(passed === undefined ? {} : { passed_backup: passed }),
  };
}

/**
 * The backup a drill proved, which retention keeps: the newest passed drill's, or, in a record from before that was
 * kept, the last drill's when it passed. Undefined before any drill passed.
 */
export function provenBackup(record: DrillRecord | null): string | undefined {
  if (record === null) return undefined;
  if (record.passed_backup !== undefined) return record.passed_backup;
  return record.last !== null && record.last.code === '' && record.last.backup !== '' ? record.last.backup : undefined;
}

/** A drill's code once the scratch's state ended: '' when it is done and every verification holds. */
function endCode(state: DrillState): string {
  if (state.phase === 'failed') return state.error_code || 'restore_failed';
  return (state.verification ?? []).every((check) => check.ok) ? '' : 'verification_failed';
}

/**
 * The main object's drill step at `now`, when drillDue() has come: start a drill in the scratch, or read the running
 * one back and keep its end, with the app's release `build` when it passes one. Writes and answers the record; the
 * caller arms its Alarm for drillDue().
 */
export async function drillTick(
  kv: Pick<BackupStorage['kv'], 'get' | 'put'>,
  scratch: DrillScratch,
  now: number,
  build?: string,
): Promise<DrillRecord> {
  const stored = drillRecord(kv);
  const base: DrillRecord =
    stored === null
      ? { since: now, running: null, last: null, last_passed_at: null }
      : {
          since: stored.since,
          running: stored.running,
          last: stored.last,
          last_passed_at: stored.last_passed_at,
          ...(stored.passed_backup === undefined ? {} : { passed_backup: stored.passed_backup }),
        };
  const at: TickAt = { now, build };
  let record: DrillRecord;
  try {
    if (base.running !== null) {
      const state = await scratch.drillState();
      if (state !== null && state.drill === true && state.phase !== 'running')
        record = ended(base, base.running.started_at, endCode(state), state, at);
      else if (now - base.running.started_at >= DRILL_DEADLINE_MS)
        record = ended(base, base.running.started_at, 'drill_timeout', state, at);
      else record = { ...base, running: { started_at: base.running.started_at, checked_at: now } };
    } else {
      const refused = await scratch.drillStart();
      if (refused === null) {
        record = { ...base, running: { started_at: now, checked_at: now } };
        log({ started: true });
      } else {
        record = ended(base, now, refused, null, at);
      }
    }
  } catch {
    // The scratch could not be reached: not the backup's fault, so no failed drill; the same call again later.
    record = { ...base, retry_at: now + DRILL_POLL_MS };
    log({ unavailable: true });
  }
  kv.put(DRILL_KEY, record);
  return record;
}

/**
 * Ops' view of the drills: the counter restore_drill_age_hours once one has passed, and two warnings,
 * restore_drill_failed (the newest drill failed; its code is a metric) and restore_drill_stale (no passed drill for
 * DRILL_STALE_MS, counted from the first drill while none has). Nothing before the first drill.
 */
export function drillOps<S>(record: DrillRecord | null, now: number, severity: { warning: S }, pace = MONTHLY) {
  const counters: Record<string, number> = {};
  const signals: DrillCondition<S>[] = [];
  if (record === null) return { counters, signals };
  const passed = record.last_passed_at;
  const hours = (since: number): number => Math.max(Math.floor((now - since) / 3_600_000), 0);
  if (passed !== null) counters.restore_drill_age_hours = hours(passed);
  const last = record.last;
  if (last !== null && last.code !== '')
    signals.push({
      code: 'restore_drill_failed',
      severity: severity.warning,
      metrics: { [last.code]: 1, age_hours: hours(last.finished_at) },
    });
  if (now - (passed ?? record.since) > pace.staleMs)
    signals.push({
      code: 'restore_drill_stale',
      severity: severity.warning,
      metrics: passed === null ? { has_passed: 0 } : { age_hours: hours(passed), has_passed: 1 },
    });
  return { counters, signals };
}
