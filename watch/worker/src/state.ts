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
 * step of the newest backup's second copy into Dropbox takes an alarm when one is due. Home's backup_now
 * (ops.catalog.v1, op-runs.ts) starts the same job for its run. An object the Worker no longer addresses (WATCH_OBJECT
 * moved to a new, empty object for a restore) keeps its data and stops: its alarm is not armed again.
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
import {
  DRILL_KEY,
  DRILL_OBJECT,
  drillDue,
  drillRecord,
  type DrillState,
  drillTick,
  dropTables,
  restoreView,
  type SqlRestore,
  startDrill,
} from '@ziyixi/backup-kit';
import { type BackupHost, backupHost } from '@ziyixi/backup-kit/host';
import { watchBackup } from './backup.ts';
import { puppeteerRenderer, type BrowserRenderer } from './browser.ts';
import { capture } from './capture.ts';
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
  BUCKET_WAIT_MS,
  FETCH_MAX_BYTES,
  FETCH_TIMEOUT_MS,
  MAX_BODY_BYTES,
  WAKE_MS,
} from './limits.ts';
import type { OwnerFetchDeps } from './owner-fetch.ts';
import { PreviewCache, preview } from './preview.ts';
import { API_DOMAIN, localize, REASONS, watchError } from './reasons.ts';
import { watchRestore } from './restore.ts';
import { errorCode, runAlarm, type AlarmResult } from './scheduler.ts';
import { HostLocks } from './host-locks.ts';
import { Store, type RowMeter } from './store.ts';
import { TasksSink } from './tasks.ts';
import type { NotificationSink } from './notify.ts';
import { setGuard, watchStatus, type GuardOutcome } from './ops-status.ts';
import { OPERATION_TABLE, pauseHosts } from './op-runs.ts';
import program from '../page/page.txt';
import type * as opsWire from '@ziyixi/proto/ops/v1/ops_wire';
import type { OpRunOutcome } from '@ziyixi/ops-kit';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import { limited } from '@ziyixi/worker-kit/dependency';
import { ownerResponse } from '@ziyixi/worker-kit/status';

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
export type { OpRunOutcome };

/** What a step of the alarm did: a scheduler pass, a backup's or a restore's step, or a caught failure. */
export type StepResult =
  AlarmResult | { next: number; error: string } | { next: number; job: 'backup' | 'restore' | 'restore_drill' };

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

/** The bindings, with a limit on every call of the two buckets. */
function limitedBuckets({ BACKUPS, EVIDENCE_STORE, ...env }: Env): Env {
  return {
    ...env,
    ...(BACKUPS && { BACKUPS: limited('R2', BACKUPS, BUCKET_WAIT_MS) }),
    ...(EVIDENCE_STORE && { EVIDENCE_STORE: limited('R2', EVIDENCE_STORE, BUCKET_WAIT_MS) }),
  };
}

export class WatchState extends DurableObject<Env> {
  private readonly store: Store;
  private readonly cache: PreviewCache;
  /** The daily backup, its second copy and ops.catalog.v1's run ledger (op-runs.ts). */
  private readonly backup: BackupHost;
  private readonly restore: SqlRestore;
  /** One request at a time per host, for the alarm and the owner API alike. */
  private readonly hosts = new HostLocks();
  private chain: Promise<unknown> = Promise.resolve();
  private testClock: number | null = null;
  /** The clock of the scheduler pass in progress under DEV_MANUAL_ALARMS (null between passes). */
  private passClock: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, limitedBuckets(env));
    this.store = new Store(ctx.storage.sql);
    this.cache = new PreviewCache(this.store);
    const job = watchBackup(this.env.EVIDENCE_STORE);
    this.restore = watchRestore(job);
    this.backup = backupHost(ctx.storage, {
      job,
      bucket: this.env.BACKUPS,
      copies: this.env.BACKUP_COPIES,
      operations: OPERATION_TABLE,
      hosts: pauseHosts(this.store),
    });
    // The drill's scratch gets its tables when a drill starts (drillStart).
    if (this.isDrillScratch()) return;
    void ctx.blockConcurrencyWhile(() => {
      this.store.migrate();
      this.forgetFormerBackups();
      return Promise.resolve();
    });
  }

  /**
   * One time, until every store has run it: the former backup's and restore's states (rows of `meta`) go with the
   * drill's, so the first backup in this release's format and a drill of it follow at once.
   */
  private forgetFormerBackups(): void {
    if (this.store.getMeta('backup') === null && this.store.getMeta('restore') === null) return;
    this.store.run(`DELETE FROM meta WHERE key IN ('backup', 'restore')`);
    this.ctx.storage.kv.delete(DRILL_KEY);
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
    if (this.env.BROWSER === undefined) return null;
    return puppeteerRenderer(this.env.BROWSER, { maxBytes: FETCH_MAX_BYTES, program });
  }

  private transact = <T>(fn: () => T): T => this.ctx.storage.transactionSync(fn);

  /** A restore that has not finished, failed included, or a drill's scratch. */
  private restoring(): boolean {
    return this.restore.restoreUnfinished(this.ctx.storage);
  }

  /** A backup job copies the store. */
  private copying(): boolean {
    return this.backup.report().backup?.status === 'running';
  }

  /** Why an owner write must wait now (a restore not finished, a backup copying the store), or null. */
  private writeBlock(): 'RESTORE_RUNNING' | 'BACKUP_RUNNING' | null {
    if (this.restoring()) return 'RESTORE_RUNNING';
    return this.copying() ? 'BACKUP_RUNNING' : null;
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
    const { storage } = this.ctx;
    if (this.restore.restoreState(storage)?.phase !== 'running')
      // This release's tables: a drill's end leaves the last one's, empty, without their version.
      this.transact(() => {
        dropTables(storage.sql);
        this.store.migrate();
      });
    const refused = await startDrill(this.restore, storage, this.env.BACKUPS, this.now());
    if (refused === null && !this.manual()) await storage.setAlarm(Date.now());
    return refused;
  }

  /** The drill's scratch only: its drill's state as @ziyixi/backup-kit reads it, or null before a drill. */
  drillState(): DrillState | null {
    this.onlyDrillScratch();
    return this.restore.restoreState(this.ctx.storage) ?? null;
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
        next = (await this.restore.restoreStep(this.ctx.storage, this.env.BACKUPS, now)) ?? Infinity;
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

  /** When the store's next call to its drill's scratch is due: never before its first complete backup. */
  private drillDue(now: number): number {
    if ((this.backup.report().backup?.last_backup_at ?? null) === null) return Infinity;
    return drillDue(drillRecord(this.ctx.storage.kv), now);
  }

  /** When a step of the backup, its second copy or the restore drill is due: never while a restore is unfinished. */
  private backupDue(now: number): number {
    return this.restoring() ? Infinity : Math.min(this.backup.due(), this.drillDue(now));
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
    const backup = Math.max(this.backupDue(now), now + WAKE_MS);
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
        result = await this.work(now);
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

  /** What a step at `now` does: a piece of a restore, a backup or a drill, or a scheduler pass. */
  private async work(now: number): Promise<StepResult> {
    if (this.restoring()) {
      const next = await this.restore.restoreStep(this.ctx.storage, this.env.BACKUPS, now);
      // A failed restore: writes, checks and backups wait for a repeated RestoreBackup.
      return { next: next ?? now + (this.restoring() ? ALARM_IDLE_MS : WAKE_MS), job: 'restore' };
    }
    if (this.copying() || this.backup.due() <= now) {
      await this.backup.step(now);
      // While a job copies the store no pass runs; after a step of anything else the next alarm comes soon.
      return { next: this.copying() ? this.backup.due() : now + WAKE_MS, job: 'backup' };
    }
    if (this.drillDue(now) <= now) {
      // The monthly restore drill's call to its scratch; the next alarm comes soon, as after a copy.
      await this.drillStep(now);
      return { next: now + WAKE_MS, job: 'restore_drill' };
    }
    return this.pass(now);
  }

  /**
   * A scheduler pass at `now` (scheduler.ts); its next alarm no later than the backup's next step, read after the pass: a
   * backup_now run may have started its job meanwhile, and its wake() would be overwritten otherwise.
   */
  private async pass(now: number): Promise<AlarmResult> {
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
    return { ...result, next: Math.min(result.next, Math.max(this.backupDue(now), now + WAKE_MS)) };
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

  /** Test hook: one value of the object's KV storage, or null (DEV_MANUAL_ALARMS only). */
  kvForTests(key: string): unknown {
    if (!this.manual()) throw new Error('not_available');
    return this.ctx.storage.kv.get(key) ?? null;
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
    return watchStatus(this.store, this.env, this.now(), {
      backup: this.backup.report(),
      drill: drillRecord(this.ctx.storage.kv),
    });
  }

  /** setGuard(): shed or normal (ops-status.ts); the next alarm pass applies it. */
  opsSetGuard(input: unknown): GuardOutcome {
    // A restore counts its rows against the manifest, the guard's meta row too: Home's write waits (Ops: unavailable).
    if (this.restoring()) throw new Error('unavailable');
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
    if (this.restoring()) return { error: 'unavailable' };
    const outcome = this.backup.runOp(input, this.now());
    if (!('ok' in outcome)) return outcome;
    const run = outcome.ok;
    if (run.state === 'queued' || run.state === 'running' || (run.op === 'pause_checks' && run.state === 'succeeded'))
      await this.wake();
    return outcome;
  }

  /** ops.catalog.v1 getOpRun(runId): `not_found` when this store has no such run; `unavailable` during a restore, as runOp
   * (a read may record a lost run's end). */
  opsGetOpRun(runId: unknown): OpRunOutcome {
    if (this.restoring()) return { error: 'unavailable' };
    return this.backup.getOpRun(runId, this.now());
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
      backup: () => this.backup.report(),
      restored: () => {
        const state = this.restore.restoreState(this.ctx.storage);
        return state === undefined ? null : restoreView(state, this.restore.restoreProgress(state));
      },
      restore: (backup) => this.restore.startRestore(this.ctx.storage, this.env.BACKUPS, backup, now),
      wake: () => this.wake(),
      alarmAt: () => this.ctx.storage.getAlarm(),
      preview: (config, refresh, comparison) => preview(this.fetchDeps(), this.cache, config, refresh, comparison),
      capture: (config, refresh, watch) => capture(this.fetchDeps(), config, refresh, watch),
    };
    const result = (await backupApi.handle(request, ctx, requestId)) ?? (await api.handle(request, ctx, requestId));
    return ownerResponse(result, api, REASONS.NOT_FOUND, requestId, request.method === 'HEAD');
  }

  /** What a page fetched for the owner needs (owner-fetch.ts). */
  private fetchDeps(): OwnerFetchDeps {
    return {
      store: this.store,
      fetch: this.fetchFn(),
      browser: this.browser(),
      timeoutMs: this.timeoutMs(),
      now: () => this.now(),
      hosts: this.hosts,
      sleep: (ms) => this.sleep(ms),
    };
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
