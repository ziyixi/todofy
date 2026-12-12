/**
 * MailsortState (../../docs/design.md §3): the single SQLite-backed Durable Object "mailsort-v1". It holds every label,
 * decision, example and ledger entry, schedules itself with setAlarm (no cron trigger), makes every request to
 * Gmail (gmail.ts) and Model Router, and serves the owner API (api.ts) through the shared transcoder: the Worker (http.ts)
 * authenticates the owner and checks CSRF, then forwards /api/v2/* here, so the Worker's own request stays far below
 * Workers Free's 10 ms of CPU, and the Gmail and model calls get the object's 30 s.
 *
 * Scheduling: `alarm()` runs `tick`: a step of a restore while one is unfinished (restore.ts), else a step of the
 * daily backup while a job runs or is due (backup.ts), else a step of its second copy when one is due (second-copy.ts),
 * else one pass (pipeline.ts) when its time has come;
 * then it arms the next alarm (soon while a backlog waits, a second while a backup or restore runs, else five
 * minutes). A pass error is caught, logged as a code and retried after ALARM_ERROR_RETRY_MS. Every API call and every
 * status() arms an alarm when none is set (the fallback for a lost one) or brings it forward to a backup due sooner.
 * Home's backup_now (ops.catalog.v1, op-runs.ts) queues the daily backup's job for its run, which the next step starts:
 * runOp brings the alarm forward the same way, and a pass that ends after it re-reads the backup's due time.
 * Only the object named MAILSORT_OBJECT works: after a switch to a new object (../../docs/backup.md), the former one's
 * alarm ends without a pass.
 *
 * Tests and local development: with DEV_MANUAL_ALARMS=true the object never arms an alarm and reads a clock the tests
 * set (`setClock`); `step(now)` runs one pass at that clock and `tick(now)` what an alarm at that clock would.
 * `sqlForTests`, `kvForTests` and `takeRowMeter` exist for the workerd suite only (never reachable over HTTP).
 */
import { DurableObject } from 'cloudflare:workers';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import { HttpTranscoder, type TranscoderOptions } from '@ziyixi/proto/http-transcoder';
import { MailsortUiService } from '@ziyixi/proto/mailsort/ui/v2/mailsort_ui_service_pb';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import type * as opsWire from '@ziyixi/proto/ops/v1/ops_wire';
import { RpcError } from '@ziyixi/proto/rpc-status';
import { backupHandlers, handlers, type ApiContext } from './api.ts';
import {
  backupFacts,
  backupSchedule,
  dropManual,
  manualFacts,
  manualProgress,
  queueManual,
  runBackup,
  type Kv,
} from './backup.ts';
import { buildSha, MAILSORT_OBJECT, modeCeiling, REQUEST_ID_HEADER, upstreamFetch, type Env } from './env.ts';
import type { DrillState } from '@ziyixi/backup-kit';
import type { AccessToken } from './gmail.ts';
import { ALARM_ERROR_RETRY_MS, ALARM_SUBREQUESTS, MAX_BODY_BYTES, WAKE_MS } from './limits.ts';
import { InvalidInput, LedgerFull, OpRunStore, parseRunId } from './op-runs.ts';
import { setGuard, sortStatus, type GuardOutcome } from './ops-status.ts';
import { runPass, type PassResult } from './pipeline.ts';
import { API_DOMAIN, localize, REASONS } from './reasons.ts';
import {
  DRILL_OBJECT,
  drillRecord,
  drillTick,
  drillView,
  restoreState,
  restoreUnfinished,
  runRestore,
  startDrill,
  storeDrillDue,
} from './restore.ts';
import { runSecondCopy, secondCopyDue, secondCopyFacts } from './second-copy.ts';
import { Budget, noteTokenOk, openSession } from './session.ts';
import { readSettings, writeSettings } from './settings.ts';
import { senderHashesToBackfill, Store, type RowMeter } from './store.ts';

/**
 * The transcoder's authorize hook: nothing left to check. Only the Worker's fetch handler reaches this object, after it
 * verified the owner's Access JWT and, for every method but GET, HEAD and OPTIONS, Origin and the CSRF token.
 */
function authorize(): void {
  // Checked by http.ts before forwarding.
}

const API_OPTIONS: TranscoderOptions<ApiContext> = {
  domain: API_DOMAIN,
  maxBodyBytes: MAX_BODY_BYTES,
  authorize,
  localize,
  onUnexpected: () => new RpcError(REASONS.INTERNAL.code, 'INTERNAL', REASONS.INTERNAL.message),
};
const api = new HttpTranscoder(MailsortUiService, handlers, API_OPTIONS);
/** common.backup.v1's BackupService beside it (/api/v1/backupStatus): the same context, domain and reasons. */
const backupApi = new HttpTranscoder(BackupService, backupHandlers, API_OPTIONS);

/** An ops.catalog.v1 answer of MailsortState to Ops (ops.ts): the run, or the code Ops rejects with. */
export type OpRunOutcome =
  { readonly ok: catalog.OpRun } | { readonly error: 'invalid_input' | 'unavailable' | 'not_found' };

export class MailsortState extends DurableObject<Env> {
  private readonly store: Store;
  /** ops.catalog.v1's run ledger (op-runs.ts): backup_now over the daily backup's job. */
  private readonly runs: OpRunStore;
  private chain: Promise<unknown> = Promise.resolve();
  private passRunning = false;
  private mutationsInFlight = 0;
  private testClock: number | null = null;
  /** When the next pass is due; in memory only: a new isolate runs one at its first alarm, as an alarm always did. */
  private passAt = 0;
  /** The Gmail access token, cached in memory only (never stored): a new isolate refreshes it once. */
  private token: AccessToken | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new Store(ctx.storage.sql);
    this.runs = new OpRunStore(this.store, this.transact, {
      facts: (now) => manualFacts(this.env.BACKUPS, this.kv, this.store, now),
      start: (runId) => {
        queueManual(this.kv, runId);
      },
      // Without the bucket no step starts a job: a run still waiting ends now (backup_unconfigured), never queued
      // forever. A job already copying stays in the state and goes on when the binding is back, so its run reads
      // running until that job ends.
      progress: (runId) => {
        const progress = manualProgress(this.kv, runId);
        if (progress !== 'queued' || this.env.BACKUPS !== undefined) return progress;
        dropManual(this.kv, runId);
        return null;
      },
      lost: () => (this.env.BACKUPS === undefined ? 'backup_unconfigured' : 'run_lost'),
      ceiling: () => modeCeiling(this.env),
      setMode: (mode, now) => {
        const settings = readSettings(this.store);
        if (settings.mode === mode) return false;
        writeSettings(this.store, { ...settings, mode }, now);
        return true;
      },
    });
    // The sender hashes a migration to version 5 needs are computed first (hashing is asynchronous); the migration
    // itself is one transaction. An unfinished restore holds the backup's own schema: it migrates when it ends.
    void ctx.blockConcurrencyWhile(async () => {
      if (restoreUnfinished(this.kv)) return;
      const hashes = await senderHashesToBackfill(this.store);
      this.store.migrate(this.transact, hashes);
    });
  }

  /** The object's key-value storage: the backup's and the restore's state, outside the tables they copy. */
  private get kv(): Kv {
    return this.ctx.storage.kv;
  }

  private manual(): boolean {
    return this.env.DEV_MANUAL_ALARMS === 'true';
  }

  private now(): number {
    return this.manual() && this.testClock !== null ? this.testClock : Date.now();
  }

  private transact = <T>(fn: () => T): T => this.ctx.storage.transactionSync(fn);

  // ---- scheduling -------------------------------------------------------------------------------------------------

  /**
   * When a backup step or job, a step of its second copy or the restore drill's call to its scratch is due: never while
   * a restore is unfinished.
   */
  private backupDue(): number {
    if (restoreUnfinished(this.kv)) return Infinity;
    const backup = backupSchedule(this.env.BACKUPS, this.kv);
    return Math.min(backup.due, secondCopyDue(this.env, this.kv, backup.running), this.drillDue());
  }

  /** When the store's next call to its restore drill's scratch is due (restore.ts storeDrillDue). */
  private drillDue(now = this.now()): number {
    return storeDrillDue(this.env.BACKUPS, this.kv, now);
  }

  /**
   * The monthly restore drill's scratch (restore.ts; ../../docs/backup.md "Restore drill"), in the object named
   * DRILL_OBJECT only: starts (or resumes) a drill of the newest complete backup, restored by this same restore into
   * this empty object, and arms its Alarm, whose ticks run only the restore's steps; at its end the object holds only
   * the drill's state. Null, or the start's refusal. The store calls it from its Alarm (drillStep).
   */
  async drillStart(): Promise<string | null> {
    this.onlyDrillScratch();
    const now = this.now();
    const refused = await startDrill(
      { store: this.store, kv: this.kv, bucket: this.env.BACKUPS, transact: this.transact },
      now,
    );
    if (refused === null && !this.manual()) await this.ctx.storage.setAlarm(Date.now());
    return refused;
  }

  /** The drill's scratch only: its drill's state as @ziyixi/backup-kit reads it, or null before a drill. */
  drillState(): DrillState | null {
    this.onlyDrillScratch();
    const state = restoreState(this.kv);
    return state === null ? null : drillView(state);
  }

  /** Whether this is the restore drill's scratch object (never the store, which the caller checks first). */
  private isDrillScratch(): boolean {
    return this.ctx.id.equals(this.env.MAILSORT.idFromName(DRILL_OBJECT));
  }

  private onlyDrillScratch(): void {
    if (this.ctx.id.equals(this.env.MAILSORT.idFromName(MAILSORT_OBJECT)) || !this.isDrillScratch())
      throw new Error('not_drill_scratch');
  }

  /** The store's drill call (@ziyixi/backup-kit drillTick): start a drill in the scratch, or read the running one back. */
  private async drillStep(now: number): Promise<void> {
    const scratch = this.env.MAILSORT.get(this.env.MAILSORT.idFromName(DRILL_OBJECT));
    await drillTick(
      this.kv,
      {
        drillStart: () => scratch.drillStart(),
        drillState: () => scratch.drillState(),
      },
      now,
    );
  }

  private async ensureAlarm(): Promise<void> {
    if (this.manual()) return;
    const at = await this.ctx.storage.getAlarm();
    const due = this.backupDue();
    if (at === null) await this.ctx.storage.setAlarm(Date.now() + WAKE_MS);
    else if (due < at) await this.ctx.storage.setAlarm(Math.max(due, Date.now() + WAKE_MS));
  }

  /** The next pass as soon as possible (a new mode, a review choice). */
  private async wake(): Promise<void> {
    this.passAt = 0;
    if (this.manual()) return;
    const at = await this.ctx.storage.getAlarm();
    const soon = Date.now() + WAKE_MS;
    if (at === null || at > soon) await this.ctx.storage.setAlarm(soon);
  }

  override async alarm(): Promise<void> {
    await this.tick(Date.now());
  }

  /** One unit of work at a time, then the next alarm (none in manual mode, none when nothing is due). */
  private serial<T extends { next: number }>(now: number, work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(async () => {
      if (this.manual()) this.testClock = now;
      const result = await work();
      if (!this.manual() && Number.isFinite(result.next))
        await this.ctx.storage.setAlarm(Math.max(result.next, Date.now() + WAKE_MS));
      return result;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** What an alarm at `now` does: a restore step, else a backup step or a pass, whichever is due. */
  async tick(now: number): Promise<{ next: number; code: string }> {
    if (!this.ctx.id.equals(this.env.MAILSORT.idFromName(MAILSORT_OBJECT))) {
      // The restore drill's scratch runs only its drill's restore steps; none is armed once the drill ended.
      if (this.isDrillScratch()) {
        return this.serial(now, async () => ({
          next: await runRestore(
            { store: this.store, kv: this.kv, bucket: this.env.BACKUPS, transact: this.transact },
            now,
          ),
          code: 'restore_drill',
        }));
      }
      // A former object, after the app moved to a new one (../../docs/backup.md): its alarm ends here, never armed again.
      console.log(JSON.stringify({ event: 'alarm_retired_object' }));
      return { next: Infinity, code: 'retired_object' };
    }
    return this.serial(now, async () => {
      if (restoreUnfinished(this.kv)) {
        const next = await runRestore(
          { store: this.store, kv: this.kv, bucket: this.env.BACKUPS, transact: this.transact },
          now,
        );
        // Once it succeeded, the new backup and the pipeline start at the next alarm; a failed one arms none.
        return { next: restoreUnfinished(this.kv) ? next : now, code: 'restore' };
      }
      const bucket = this.env.BACKUPS;
      const backup = backupSchedule(bucket, this.kv);
      if (bucket !== undefined && (backup.running || backup.due <= now)) {
        // While a job runs the pipeline waits, so the copy holds one moment of it.
        const after =
          backup.due <= now
            ? await runBackup(
                {
                  store: this.store,
                  kv: this.kv,
                  bucket,
                  object: MAILSORT_OBJECT,
                  transact: this.transact,
                  // A backup_now job's end goes into the run ledger with the state that ends it.
                  ended: (end) => {
                    this.runs.finish(end, now);
                  },
                },
                now,
              )
            : backup;
        return {
          next: after.running
            ? after.due
            : Math.min(after.due, this.passAt, secondCopyDue(this.env, this.kv, false), this.drillDue(now)),
          code: 'backup',
        };
      }
      // A step of the backup's second copy (second-copy.ts) when one is due: no backup job runs here.
      const copyAt = secondCopyDue(this.env, this.kv, false);
      if (copyAt <= now) {
        const next = await runSecondCopy(this.env, this.kv, now, false);
        return { next: Math.min(next, this.passAt, backup.due, this.drillDue(now)), code: 'second_copy' };
      }
      if (this.passAt > now) {
        // The monthly restore drill's call to its scratch (restore.ts) when due, between passes: a pass due goes first.
        if (this.drillDue(now) <= now) {
          await this.drillStep(now);
          return { next: Math.min(this.passAt, backup.due, copyAt, this.drillDue(now)), code: 'restore_drill' };
        }
        return { next: Math.min(this.passAt, backup.due, copyAt, this.drillDue(now)), code: 'waiting' };
      }
      const pass = await this.pass(now);
      return { ...pass, next: Math.min(pass.next, this.backupDue()) };
    });
  }

  /** One pass at `now`, then the next alarm (one pass at a time). */
  async step(now: number): Promise<PassResult | { next: number; code: string }> {
    return this.serial(now, async () => {
      const pass = await this.pass(now);
      return { ...pass, next: Math.min(pass.next, this.backupDue()) };
    });
  }

  /** One pass (pipeline.ts), never during a restore; it says when the next is due. */
  private async pass(now: number): Promise<PassResult | { next: number; code: string }> {
    if (restoreUnfinished(this.kv)) return { next: Infinity, code: 'restoring' };
    this.passRunning = true;
    let result: PassResult | { next: number; code: string };
    try {
      const pass = await runPass({
        store: this.store,
        env: this.env,
        fetch: upstreamFetch(this.env),
        now: () => this.now(),
        transact: this.transact,
        token: this.token,
        saveToken: (token) => {
          this.token = token;
        },
      });
      // Counts and codes only: never a subject, a sender or a label name.
      console.log(
        JSON.stringify({
          event: 'alarm',
          mode: pass.mode,
          synced: pass.synced,
          decided: pass.decided,
          applied: pass.applied,
          deferred: pass.deferred,
          code: pass.code,
        }),
      );
      result = pass;
    } catch {
      console.log(JSON.stringify({ event: 'alarm_failed', code: 'pass_error' }));
      result = { next: now + ALARM_ERROR_RETRY_MS, code: 'pass_error' };
    } finally {
      this.passRunning = false;
    }
    this.passAt = result.next;
    return result;
  }

  /** Test hook: the clock API calls and passes read (DEV_MANUAL_ALARMS only). */
  setClock(now: number): void {
    if (this.manual()) this.testClock = now;
  }

  alarmAt(): Promise<number | null> {
    return this.ctx.storage.getAlarm();
  }

  /** Test hook: one SQL query's rows (DEV_MANUAL_ALARMS only; never reachable over HTTP). Not metered. */
  sqlForTests(query: string, ...params: (string | number | null)[]): Record<string, SqlStorageValue>[] {
    if (!this.manual()) throw new Error('not_available');
    const meter = this.store.takeMeter();
    const rows = this.store.all(query, ...params);
    this.store.takeMeter();
    this.store.addMeter(meter);
    return rows;
  }

  /** Test hook: one key of the object's key-value storage (DEV_MANUAL_ALARMS only). */
  kvForTests(key: string): unknown {
    if (!this.manual()) throw new Error('not_available');
    return this.kv.get(key) ?? null;
  }

  /** Test hook: the rows read and written since the last call (DEV_MANUAL_ALARMS only). */
  takeRowMeter(): RowMeter {
    if (!this.manual()) throw new Error('not_available');
    return this.store.takeMeter();
  }

  // ---- ops-v1 (ops.ts, the dashboard's service binding) ---------------------------------------------------------------

  /** status(): counts and codes (ops-status.ts). Its one write: an alarm when none is set. */
  async opsStatus(): Promise<opsWire.OpsStatus> {
    await this.ensureAlarm();
    return sortStatus(this.store, this.env, this.now(), {
      backup: backupFacts(this.env.BACKUPS, this.kv),
      copy: secondCopyFacts(this.env, this.kv),
      drill: drillRecord(this.kv),
    });
  }

  opsSetGuard(input: unknown): GuardOutcome {
    return this.transact(() => setGuard(this.store, input, !restoreUnfinished(this.kv)));
  }

  /**
   * ops.catalog.v1 runOp(input) (op-runs.ts), from Ops, which read the input strictly first: the ledger records or
   * answers the run, and a started backup_now brings the alarm forward, whose next step starts the job. While a restore
   * is unfinished it answers `unavailable` before the ledger is read or written: `op_runs` is a table the restore drops,
   * loads and then counts against the backup's manifest.
   */
  async opsRunOp(input: unknown): Promise<OpRunOutcome> {
    if (restoreUnfinished(this.kv)) return { error: 'unavailable' };
    let run: catalog.OpRun;
    try {
      run = this.runs.run(input, this.now());
    } catch (error) {
      if (error instanceof InvalidInput) return { error: 'invalid_input' };
      if (error instanceof LedgerFull) return { error: 'unavailable' };
      throw error;
    }
    if (run.state === 'queued' || run.state === 'running') await this.ensureAlarm();
    // A mode operation changed the owner's mode: the next pass runs under it soon, as after UpdateSettings.
    else if (run.state === 'succeeded' && run.counters.changed === 1) await this.wake();
    return { ok: run };
  }

  /**
   * ops.catalog.v1 getOpRun(runId): `not_found` when this store has no such run; `unavailable` while a restore is
   * unfinished, as runOp (a read may record a lost run's end).
   */
  opsGetOpRun(runId: unknown): OpRunOutcome {
    if (restoreUnfinished(this.kv)) return { error: 'unavailable' };
    let id: string;
    try {
      id = parseRunId(runId);
    } catch (error) {
      if (error instanceof InvalidInput) return { error: 'invalid_input' };
      throw error;
    }
    const run = this.runs.read(id, this.now());
    return run === null ? { error: 'not_found' } : { ok: run };
  }

  // ---- the owner API --------------------------------------------------------------------------------------------------

  override async fetch(request: Request): Promise<Response> {
    await this.ensureAlarm();
    const requestId = request.headers.get(REQUEST_ID_HEADER) ?? '';
    const now = this.now();
    const budget = new Budget(ALARM_SUBREQUESTS);
    const ctx: ApiContext = {
      store: this.store,
      now,
      build: buildSha(this.env),
      ceiling: modeCeiling(this.env),
      env: this.env,
      transact: this.transact,
      wake: () => this.wake(),
      alarmAt: () => this.ctx.storage.getAlarm(),
      budget,
      kv: this.kv,
      backups: this.env.BACKUPS,
      secondCopy: () => secondCopyFacts(this.env, this.kv),
      // This Start request is itself one mutation. Reads and emergency settings stay responsive.
      busy: () => this.passRunning || this.mutationsInFlight > 1,
      gmail: async () => {
        const session = await openSession({
          store: this.store,
          env: this.env,
          fetch: upstreamFetch(this.env),
          now: () => this.now(),
          budget,
          token: this.token,
        });
        if ('reason' in session) return session.reason;
        const fresh = this.token === null;
        const token = await session.client.ensureToken().catch(() => null);
        if (token !== null) {
          this.token = token;
          if (fresh)
            this.transact(() => {
              noteTokenOk(this.store, token);
            });
        }
        return session.client;
      },
    };
    const mutation = request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'OPTIONS';
    if (mutation) this.mutationsInFlight++;
    let result;
    try {
      result = (await backupApi.handle(request, ctx, requestId)) ?? (await api.handle(request, ctx, requestId));
    } finally {
      if (mutation) this.mutationsInFlight--;
    }
    if (result === null)
      return api.errorResponse(
        new RpcError(REASONS.NOT_FOUND.code, 'NOT_FOUND', REASONS.NOT_FOUND.message),
        requestId,
        request.method === 'HEAD',
      );
    if (result.error !== undefined) {
      // One line per refused request: the request ID, status and reason only (never a path, query or body).
      console.log(
        JSON.stringify({ request_id: requestId, status: result.response.status, reason: result.error.reason }),
      );
    }
    return result.response;
  }
}
