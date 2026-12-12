/**
 * WatchState (../../docs/design.md §6): the single SQLite-backed Durable Object "watch-v1". It holds every watch,
 * snapshot and change, schedules itself with setAlarm (no cron trigger), makes every request to a watched site, and
 * serves the owner API (api.ts) through the shared transcoder: the Worker (http.ts) authenticates the owner and checks
 * CSRF, then forwards /api/v1/* here, so the Worker's own request stays far below Workers Free's 10 ms of CPU.
 *
 * Scheduling: `alarm()` runs one scheduler pass (scheduler.ts) and arms the next alarm; an error is caught, logged as a
 * code and re-armed after ALARM_ERROR_RETRY_MS. Every API call arms an alarm when none is set (a fallback for a lost
 * one), and writes that need a check soon bring it forward.
 *
 * Backup and restore (../../docs/backup.md): while a restore runs (restore.ts) or a backup job copies the store
 * (backup.ts), each alarm runs one of its steps instead of a pass, and every owner write is refused (RESTORE_RUNNING,
 * BACKUP_RUNNING), so the copy is one consistent point and a restore's rows are never mixed with new ones. Otherwise a
 * step of the newest backup's second copy into Dropbox (second-copy.ts) takes an alarm when one is due. Home's
 * backup_now (ops.catalog.v1, op-runs.ts) queues the same job for its run, which the next step starts. An object
 * the Worker no longer addresses (WATCH_OBJECT moved to a new, empty object for a restore) keeps its data and stops:
 * its alarm is not armed again.
 *
 * Tests and local development: with DEV_MANUAL_ALARMS=true the object never arms an alarm and reads a clock the tests
 * set (`setClock`). A pass of `step(now)` reads its own clock, starting at `now`; a `setClock` during the pass moves
 * it too (a test's fake site may, while a request is out). The workerd suite calls `step(now)`, `sqlForTests` and
 * `takeRowMeter` through the binding (never reachable over HTTP).
 */
import { DurableObject } from 'cloudflare:workers';
import { HttpTranscoder, type TranscoderOptions } from '@ziyixi/proto/http-transcoder';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import { WatchUiService } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import { backupHandlers, handlers, type ApiContext } from './api.ts';
import type { DrillState } from '@ziyixi/backup-kit';
import { backupDue, backupRunning, dropManual, manualFacts, manualProgress, queueManual, runBackup } from './backup.ts';
import { puppeteerRenderer, type BrowserRenderer } from './browser.ts';
import {
  buildSha,
  devFetch,
  publicHost,
  PRIVATE_API_HEADER,
  REQUEST_ID_HEADER,
  WATCH_OBJECT,
  type Env,
} from './env.ts';
import { cleanEvidence } from './evidence.ts';
import { supportedSelector } from './extract/html.ts';
import type { FetchFn } from './fetcher.ts';
import { NO_JUDGE } from './judge.ts';
import {
  ALARM_ERROR_RETRY_MS,
  ALARM_IDLE_MS,
  FETCH_MAX_BYTES,
  FETCH_TIMEOUT_MS,
  MAX_BODY_BYTES,
  WAKE_MS,
} from './limits.ts';
import { PreviewCache, preview } from './preview.ts';
import { API_DOMAIN, localize, REASONS, watchError } from './reasons.ts';
import {
  DRILL_OBJECT,
  drillRecord,
  drillTick,
  drillView,
  restoreBlocking,
  restoreState,
  runRestore,
  startDrill,
  startRestore,
  storeDrillDue,
  type RestoreDeps,
} from './restore.ts';
import { runSecondCopy, secondCopyDue, secondCopyFacts } from './second-copy.ts';
import { errorCode, runAlarm, type AlarmResult } from './scheduler.ts';
import { HostLocks } from './host-locks.ts';
import { Store, type RowMeter } from './store.ts';
import { TasksSink } from './tasks.ts';
import type { NotificationSink } from './notify.ts';
import { setGuard, watchStatus, type GuardOutcome } from './ops-status.ts';
import { InvalidInput, LedgerFull, OpRunStore, parseRunId } from './op-runs.ts';
import type * as opsWire from '@ziyixi/proto/ops/v1/ops_wire';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';

/**
 * Public requests were authenticated by http.ts; the private feed additionally requires WatchApi, and a restore is the
 * owner's alone (never the private binding's).
 */
function authorize(_request: Request, route: { method: { localName: string } }, ctx: ApiContext): void {
  if (route.method.localName === 'pollWatchEvents' && !ctx.privateApi) {
    throw new RpcError(Code.PERMISSION_DENIED, 'FORBIDDEN', 'The Watch event feed requires a private service binding');
  }
  if (route.method.localName === 'restoreBackup' && ctx.privateApi === true) {
    throw new RpcError(Code.PERMISSION_DENIED, 'FORBIDDEN', "A restore is the owner's alone");
  }
}

/** An ops.catalog.v1 answer of WatchState to Ops (ops.ts): the run, or the code Ops rejects with. */
export type OpRunOutcome =
  { readonly ok: catalog.OpRun } | { readonly error: 'invalid_input' | 'unavailable' | 'not_found' };

/** What a step of the alarm did: a scheduler pass, a backup's or a restore's step, or a caught failure. */
export type StepResult =
  | AlarmResult
  | { next: number; error: string }
  | { next: number; job: 'backup' | 'restore' | 'second_copy' | 'restore_drill' };

/** Both services' options: one host, one set of gates and one copy of every reason. */
const API_OPTIONS: TranscoderOptions<ApiContext> = {
  domain: API_DOMAIN,
  maxBodyBytes: MAX_BODY_BYTES,
  authorize,
  localize,
  onUnexpected: () => new RpcError(REASONS.INTERNAL.code, 'INTERNAL', REASONS.INTERNAL.message),
};
const api = new HttpTranscoder(WatchUiService, handlers, API_OPTIONS);
/** WatchState's own backup: common.backup.v1's BackupService (proto/README.md), beside the owner API. */
const backupApi = new HttpTranscoder(BackupService, backupHandlers, API_OPTIONS);

export class WatchState extends DurableObject<Env> {
  private readonly store: Store;
  private readonly cache: PreviewCache;
  /** ops.catalog.v1's run ledger (op-runs.ts): backup_now over the daily backup's job. */
  private readonly runs: OpRunStore;
  /** One request at a time per host, for the alarm and the owner API alike. */
  private readonly hosts = new HostLocks();
  private chain: Promise<unknown> = Promise.resolve();
  private testClock: number | null = null;
  /** The clock of the scheduler pass in progress under DEV_MANUAL_ALARMS (null between passes). */
  private passClock: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new Store(ctx.storage.sql);
    this.cache = new PreviewCache(this.store);
    this.runs = new OpRunStore(this.store, (fn) => this.transact(fn), {
      facts: (now) => manualFacts(this.store, this.env.BACKUPS !== undefined, now),
      start: (runId, now) => {
        queueManual(this.store, runId, now);
      },
      // Without the bucket no step starts a job: a run still waiting ends now (backup_unconfigured), never queued
      // forever. A job already copying stays in the state and goes on when the binding is back, so its run reads
      // running until that job ends.
      progress: (runId) => {
        const progress = manualProgress(this.store, runId);
        if (progress !== 'queued' || this.env.BACKUPS !== undefined) return progress;
        dropManual(this.store, runId);
        return null;
      },
      lost: () => (this.env.BACKUPS === undefined ? 'backup_unconfigured' : 'run_lost'),
    });
    void ctx.blockConcurrencyWhile(() => {
      this.store.migrate();
      return Promise.resolve();
    });
  }

  private manual(): boolean {
    return this.env.DEV_MANUAL_ALARMS === 'true';
  }

  private now(): number {
    return this.manual() && this.testClock !== null ? this.testClock : Date.now();
  }

  private fetchFn(): FetchFn {
    return devFetch(this.env) ?? ((request) => fetch(request));
  }

  private timeoutMs(): number {
    const override = Number(this.env.DEV_FETCH_TIMEOUT_MS ?? '');
    return this.manual() && Number.isInteger(override) && override > 0 ? override : FETCH_TIMEOUT_MS;
  }

  /** Browser Run through the official client (the workerd tests override this with a synthetic launcher). */
  protected browser(): BrowserRenderer | null {
    return this.env.BROWSER === undefined ? null : puppeteerRenderer(this.env.BROWSER, FETCH_MAX_BYTES);
  }

  private transact = <T>(fn: () => T): T => this.ctx.storage.transactionSync(fn);

  /** Why an owner write must wait now (a restore not finished, a backup copying the store), or null. */
  private writeBlock(): 'RESTORE_RUNNING' | 'BACKUP_RUNNING' | null {
    if (restoreBlocking(this.store)) return 'RESTORE_RUNNING';
    return backupRunning(this.store) ? 'BACKUP_RUNNING' : null;
  }

  private restoreDeps(): RestoreDeps {
    return { store: this.store, backups: this.env.BACKUPS, evidence: this.env.EVIDENCE_STORE, transact: this.transact };
  }

  /**
   * An object the Worker no longer addresses (its id is not WATCH_OBJECT's): it keeps its data and stops. Compared
   * by id, as Mailsort and Personal MCP do, never by `ctx.id.name`, which an invocation may not carry: an old object
   * read as current would go on checking and notifying next to the restored one.
   */
  private retired(): boolean {
    return !this.ctx.id.equals(this.env.WATCH.idFromName(WATCH_OBJECT));
  }

  // ---- the monthly restore drill (restore.ts; ../../docs/backup.md "Restore drill") -----------------------------------

  /** Whether this is the restore drill's scratch object, which the Worker never addresses. */
  private isDrillScratch(): boolean {
    return this.retired() && this.ctx.id.equals(this.env.WATCH.idFromName(DRILL_OBJECT));
  }

  private onlyDrillScratch(): void {
    if (!this.isDrillScratch()) throw new Error('not_drill_scratch');
  }

  /**
   * The drill's scratch only: starts (or resumes) a drill of the newest complete backup, restored by this same restore
   * into this empty object, and arms its alarm, which runs only the restore's steps; at its end the object keeps only the
   * drill's state. Null, or the start's refusal. The store calls it from its alarm (drillStep).
   */
  async drillStart(): Promise<string | null> {
    this.onlyDrillScratch();
    const refused = await startDrill(this.restoreDeps(), this.now());
    if (refused === null && !this.manual()) await this.ctx.storage.setAlarm(Date.now());
    return refused;
  }

  /** The drill's scratch only: its drill's state as @ziyixi/backup-kit reads it, or null before a drill. */
  drillState(): DrillState | null {
    this.onlyDrillScratch();
    const state = restoreState(this.store);
    return state === null ? null : drillView(state);
  }

  /**
   * The scratch's step: the drill's next restore step, then no alarm once the drill ended (Infinity), where the store's
   * step would re-arm one for a restore that failed.
   */
  private drillScratchStep(now: number): Promise<StepResult> {
    const run = this.chain.then(async () => {
      let next: number;
      if (this.manual()) this.passClock = now;
      try {
        next = (await runRestore(this.restoreDeps(), now)) ?? Infinity;
      } catch (error) {
        console.log(JSON.stringify({ event: 'alarm_failed', code: errorCode(error), drill: true }));
        next = now + ALARM_ERROR_RETRY_MS;
      }
      this.passClock = null;
      if (Number.isFinite(next) && !this.manual())
        await this.ctx.storage.setAlarm(Math.max(next, Date.now() + WAKE_MS));
      return { next, job: 'restore_drill' as const };
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** When the store's next call to its drill's scratch is due (restore.ts storeDrillDue). */
  private drillDue(now: number): number {
    return storeDrillDue(this.store, this.env.BACKUPS, this.ctx.storage.kv, now);
  }

  /** The store's drill call (@ziyixi/backup-kit drillTick): start a drill in the scratch, or read the running one back. */
  private async drillStep(now: number): Promise<void> {
    const scratch = this.env.WATCH.get(this.env.WATCH.idFromName(DRILL_OBJECT));
    await drillTick(
      this.ctx.storage.kv,
      {
        drillStart: () => scratch.drillStart(),
        drillState: () => scratch.drillState(),
      },
      now,
    );
  }

  /**
   * The notification sink: Tasks over the TASKS binding (its TaskInbox), with links to this app's host. Without either
   * (local development, most tests) the outbox only fills.
   */
  private sink(): NotificationSink | null {
    const host = publicHost(this.env);
    if (this.env.TASKS === undefined || host === null) return null;
    return new TasksSink(this.store, this.env.TASKS, host);
  }

  // ---- scheduling -------------------------------------------------------------------------------------------------

  /**
   * Arms the alarm when none is set (every API call: the fallback for a lost alarm), and brings it forward to a backup
   * due sooner (the first one after the release that bound the bucket starts at once).
   */
  private async ensureAlarm(): Promise<void> {
    if (this.manual()) return;
    const now = Date.now();
    const at = await this.ctx.storage.getAlarm();
    const held = backupRunning(this.store) || restoreBlocking(this.store);
    const copy = secondCopyDue(this.env, this.ctx.storage.kv, this.store, held);
    const backup =
      this.env.BACKUPS === undefined
        ? Infinity
        : Math.max(Math.min(backupDue(this.store, now), copy, held ? Infinity : this.drillDue(now)), now + WAKE_MS);
    if (at === null) await this.ctx.storage.setAlarm(now + WAKE_MS);
    else if (at > backup) await this.ctx.storage.setAlarm(backup);
  }

  /** Brings the alarm forward to a second from now. */
  private async wake(): Promise<void> {
    if (this.manual()) return;
    const at = await this.ctx.storage.getAlarm();
    const soon = Date.now() + WAKE_MS;
    if (at === null || at > soon) await this.ctx.storage.setAlarm(soon);
  }

  override async alarm(): Promise<void> {
    if (this.retired() && !this.isDrillScratch()) {
      // Not armed again: an old object never checks, notifies or backs up next to the one the Worker addresses.
      console.log(JSON.stringify({ event: 'retired' }));
      return;
    }
    await this.step(Date.now());
  }

  /**
   * One step at `now`, then the next alarm (one at a time): a restore's step while one runs (nothing else while one
   * failed), else a backup's step while a job runs or is due, else a scheduler pass.
   */
  async step(now: number): Promise<StepResult> {
    // The restore drill's scratch runs only its drill's restore steps.
    if (this.isDrillScratch()) return this.drillScratchStep(now);
    const run = this.chain.then(async () => {
      let result: StepResult;
      if (this.manual()) this.passClock = now;
      try {
        const restoring = await runRestore(this.restoreDeps(), now);
        const backup =
          restoring === null && !restoreBlocking(this.store) && this.env.BACKUPS !== undefined
            ? await runBackup(
                {
                  store: this.store,
                  kv: this.ctx.storage.kv,
                  bucket: this.env.BACKUPS,
                  evidence: this.env.EVIDENCE_STORE,
                  transact: this.transact,
                  // A backup_now job's end goes into the run ledger with the state that ends it.
                  ended: (end) => {
                    this.runs.finish(end, now);
                  },
                },
                now,
              )
            : null;
        if (restoring !== null) result = { next: restoring, job: 'restore' };
        // A failed restore: writes, checks and backups wait for a repeated RestoreBackup.
        else if (restoreBlocking(this.store)) result = { next: now + ALARM_IDLE_MS, job: 'restore' };
        else if (backup?.ran === true) result = { next: backup.next, job: 'backup' };
        else {
          // A step of the backup's second copy (second-copy.ts) when one is due: no backup job or restore runs here.
          const copyAt = secondCopyDue(this.env, this.ctx.storage.kv, this.store, false);
          if (copyAt <= now) {
            // The next alarm comes soon: the copy's next step if it is due by then, else a pass, which sets its own.
            await runSecondCopy(this.env, this.ctx.storage.kv, this.store, now, false);
            result = { next: now + WAKE_MS, job: 'second_copy' };
          } else if (this.drillDue(now) <= now) {
            // The monthly restore drill's call to its scratch (restore.ts); the next alarm comes soon, as after a copy.
            await this.drillStep(now);
            result = { next: now + WAKE_MS, job: 'restore_drill' };
          } else result = await this.pass(now, Math.min(backup?.next ?? Infinity, copyAt, this.drillDue(now)));
        }
      } catch (error) {
        const code = errorCode(error);
        console.log(JSON.stringify({ event: 'alarm_failed', code }));
        result = { next: now + ALARM_ERROR_RETRY_MS, error: code };
      }
      this.passClock = null;
      if (!this.manual()) await this.ctx.storage.setAlarm(Math.max(result.next, Date.now() + WAKE_MS));
      return result;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  /**
   * A scheduler pass at `now` (scheduler.ts); its next alarm no later than `backupAt`, when the backup is due, or than a
   * second away when a backup_now run queued its job while the pass ran (its wake() would be overwritten otherwise).
   */
  private async pass(now: number, backupAt: number): Promise<AlarmResult> {
    if (this.env.EVIDENCE_STORE) {
      try {
        await cleanEvidence(this.store, this.env.EVIDENCE_STORE);
      } catch {
        console.warn(JSON.stringify({ event: 'evidence_cleanup', error_code: 'UNAVAILABLE' }));
      }
    }
    const result = await runAlarm(
      {
        store: this.store,
        fetch: this.fetchFn(),
        browser: this.browser(),
        timeoutMs: this.timeoutMs(),
        now: () => (this.manual() ? (this.passClock ?? now) : Date.now()),
        hosts: this.hosts,
        transact: this.transact,
        judge: NO_JUDGE,
        evidenceStore: this.env.EVIDENCE_STORE,
        sink: this.sink(),
        elapsed: () => performance.now(),
      },
      now,
    );
    const outcomes = result.outcomes;
    // Counts only: never a watch's URL, its text or a diff.
    console.log(
      JSON.stringify({
        event: 'alarm',
        checks: Object.values(outcomes).reduce((a, b) => a + b, 0),
        changed: outcomes.changed ?? 0,
        failed: outcomes.failed ?? 0,
        errors: outcomes.error ?? 0,
        requests: result.requests,
        left: result.left,
      }),
    );
    const due = Number.isFinite(backupAt) ? Math.min(backupAt, backupDue(this.store, now)) : backupAt;
    return { ...result, next: Math.min(result.next, Math.max(due, now + WAKE_MS)) };
  }

  /** Test hook: the clock API calls read (DEV_MANUAL_ALARMS only). */
  setClock(now: number): void {
    if (!this.manual()) return;
    this.testClock = now;
    if (this.passClock !== null) this.passClock = now;
  }

  /** The armed alarm's time, or null (tests and the status view). */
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

  /** Test hook: the rows read and written since the last call (DEV_MANUAL_ALARMS only). */
  takeRowMeter(): RowMeter {
    if (!this.manual()) throw new Error('not_available');
    return this.store.takeMeter();
  }

  // ---- ops-v1 (ops.ts, the dashboard's service binding) -------------------------------------------------------------

  /**
   * status(): counts and codes from this object's SQLite (ops-status.ts). Its one write: an alarm when none is set, so
   * the dashboard's tick (every 30 minutes) re-arms a lost alarm as every owner API call does.
   */
  async opsStatus(): Promise<opsWire.OpsStatus> {
    await this.ensureAlarm();
    return watchStatus(
      this.store,
      this.env,
      this.now(),
      secondCopyFacts(this.env, this.ctx.storage.kv, this.store),
      drillRecord(this.ctx.storage.kv),
    );
  }

  /** setGuard(): shed or normal (ops-status.ts); the next alarm pass applies it. */
  opsSetGuard(input: unknown): GuardOutcome {
    // A restore counts its rows against the manifest, the guard's meta row too: Home's write waits (Ops: unavailable).
    if (restoreBlocking(this.store)) throw new Error('unavailable');
    return this.transact(() => setGuard(this.store, input, this.now()));
  }

  /**
   * ops.catalog.v1 runOp(input) (op-runs.ts), from Ops, which read the input strictly first: the ledger records or
   * answers the run, and a started backup_now brings the alarm forward, whose next step starts the job. A pause_checks
   * run brings it forward too: the alarm a pass armed while a pause held waits for that pause's end (or the idle cap), so
   * a run that ends or shortens it would otherwise leave the scheduled checks waiting; the next pass arms the alarm from
   * the pause now in force. While a restore is unfinished it answers `unavailable` before the ledger is read or written:
   * `op_runs` is a table the restore fills and then counts against the backup's manifest.
   */
  async opsRunOp(input: unknown): Promise<OpRunOutcome> {
    if (restoreBlocking(this.store)) return { error: 'unavailable' };
    let run: catalog.OpRun;
    try {
      run = this.runs.run(input, this.now());
    } catch (error) {
      if (error instanceof InvalidInput) return { error: 'invalid_input' };
      if (error instanceof LedgerFull) return { error: 'unavailable' };
      throw error;
    }
    if (run.state === 'queued' || run.state === 'running' || (run.op === 'pause_checks' && run.state === 'succeeded'))
      await this.wake();
    return { ok: run };
  }

  /** ops.catalog.v1 getOpRun(runId): `not_found` when this store has no such run; `unavailable` during a restore, as runOp
   * (a read may record a lost run's end). */
  opsGetOpRun(runId: unknown): OpRunOutcome {
    if (restoreBlocking(this.store)) return { error: 'unavailable' };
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

  // ---- the owner API ------------------------------------------------------------------------------------------------

  override async fetch(request: Request): Promise<Response> {
    await this.ensureAlarm();
    const requestId = request.headers.get(REQUEST_ID_HEADER) ?? '';
    const now = this.now();
    const writable = () => {
      const block = this.writeBlock();
      if (block !== null) throw watchError(block);
    };
    const ctx: ApiContext = {
      privateApi: request.headers.get(PRIVATE_API_HEADER) === 'true',
      evidenceStore: this.env.EVIDENCE_STORE,
      store: this.store,
      now,
      configEnv: { selectorOk: supportedSelector, browserEnabled: this.env.BROWSER !== undefined },
      build: buildSha(this.env),
      // Every owner write: refused while a restore is not finished or a backup copies the store.
      transact: (fn) =>
        this.transact(() => {
          writable();
          return fn();
        }),
      writable,
      backups: this.env.BACKUPS !== undefined,
      secondCopy: () => secondCopyFacts(this.env, this.ctx.storage.kv, this.store),
      restore: (backup) => startRestore(this.restoreDeps(), backup, now),
      wake: () => this.wake(),
      alarmAt: () => this.ctx.storage.getAlarm(),
      preview: (config, refresh, comparison) =>
        preview(
          {
            store: this.store,
            fetch: this.fetchFn(),
            browser: this.browser(),
            timeoutMs: this.timeoutMs(),
            now: () => this.now(),
            hosts: this.hosts,
            sleep: (ms) => this.sleep(ms),
          },
          this.cache,
          config,
          refresh,
          comparison,
        ),
    };
    const result = (await backupApi.handle(request, ctx, requestId)) ?? (await api.handle(request, ctx, requestId));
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

  /** Waits `ms`; under the test clock the wait only moves the clock. */
  private sleep(ms: number): Promise<void> {
    if (this.manual()) {
      if (this.testClock !== null) this.testClock += ms;
      return Promise.resolve();
    }
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
