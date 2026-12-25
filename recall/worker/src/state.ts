/**
 * RecallState (../../docs/design.md §1, §5): the single SQLite-backed Durable Object "recall-v1". It holds every page,
 * visit, captured text's metadata, the search index and the change feed; it writes and deletes the texts in R2. The
 * Worker (http.ts) checks every caller first and then makes one call here:
 *
 * - `machineDigests()`: the digests of the machine tokens the owner made in 设置 (tokens.ts), which the Worker keeps
 *   for a minute and checks every machine request's bearer against;
 * - `ingest(body)`: an upload of the extension (ingest.ts), after the Worker checked the ingest token and the size;
 * - `feed(search)`: a page of the change feed (feed.ts), after the Worker checked the export token;
 * - `blobState(path)`: why R2 has no blob a consumer asked for (the Worker answers every blob R2 has by itself);
 * - `dropboxCallback(search)`: the end of a Dropbox connection (backup.ts), after Access;
 * - `fetch(request)`: the owner API (api.ts) through the shared transcoder, after Access, Origin and CSRF;
 * - `opsStatus()`: ops-v1 for Home (ops.ts, ops-status.ts);
 * - `runOp(input)`, `getOpRun(runId)`: ops.catalog.v1 for Home (ops.ts read the input), the run ledger of
 *   ops-catalog.ts: archive_sync_now, which the alarm's next pass begins, and pause_capture.
 *
 * Uploads, alarm runs and the Dropbox connection's changes go one at a time (they await R2 or Dropbox between their
 * reads and their transactions). The alarm runs once a day (ALARM_HOUR_UTC), a minute later again while work is left
 * (retention.ts, backup.ts), and about an hour after a change while Dropbox is connected (ARCHIVE_INTERVAL_MS: the
 * archive's pass, then the retention window's step), and at once for an accepted archive_sync_now (unless Dropbox asked
 * to wait); every call arms one when none is set. Every call but ops-v1's status and the token digests ends by
 * charging the rows it read and wrote to the day's usage (Store.chargeRows), which the daily budgets read. runOp and
 * getOpRun never await between their reads and their writes, so they do not wait for an alarm pass to end.
 *
 * Tests and local development: with DEV_MANUAL_ALARMS=true the object never arms an alarm and reads a clock the tests
 * set (`setClock`); `step(now)` runs one alarm pass at that clock. `sqlForTests`, `takeRowMeter` and `failNextCommit`
 * exist for the workerd suite only (never reachable over HTTP).
 */
import { DurableObject } from 'cloudflare:workers';
import { HttpTranscoder } from '@ziyixi/proto/http-transcoder';
import type * as catalogWire from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import type * as opsWire from '@ziyixi/proto/ops/v1/ops_wire';
import { RecallUiService } from '@ziyixi/proto/recall/ui/v1/recall_ui_service_pb';
import { RpcError } from '@ziyixi/proto/rpc-status';
import { limited } from '@ziyixi/worker-kit/dependency';
import { ownerResponse } from '@ziyixi/worker-kit/status';
import { RECALL_HOST } from '../../shared/denylist.ts';
import { machineError, type MachineAnswer } from './answers.ts';
import { handlers, type ApiContext } from './api.ts';
import {
  archivePass,
  connected,
  disconnect,
  drillPass,
  dropboxAllows,
  finishConnect,
  passFailure,
  readArchive,
  skipBackoff,
  syncFacts,
  type AccessSession,
  type BackupContext,
  type ConnectOutcome,
  type DrillOutcome,
  type PassResult,
} from './backup.ts';
import { scannedSeq } from './archive.ts';
import { unfinishedRestore } from './archive-restore.ts';
import { documentIdOfPath } from './blobs.ts';
import { dropboxEndpoints } from './dropbox.ts';
import { buildSha, exportRoutesOn, publicHost, REQUEST_ID_HEADER, type Env } from './env.ts';
import { feedAnswer } from './feed.ts';
import { forgetStep, forgetting } from './forget.ts';
import { indexOverBudget } from './fts.ts';
import { ingestBatch } from './ingest.ts';
import {
  ALARM_BACKLOG_MS,
  ARCHIVE_INTERVAL_MS,
  ARCHIVE_SUBREQUESTS,
  BUCKET_WAIT_MS,
  DRILL_SUBREQUESTS,
  MAX_BODY_BYTES,
  WAKE_MS,
} from './limits.ts';
import { activePause, OpRunStore, parseRunId } from './ops-catalog.ts';
import { recallStatus } from './ops-status.ts';
import { API_DOMAIN, localize, REASONS } from './reasons.ts';
import { demoteStep, maintenanceAllowed, nextDailyRun, purgeStep, retentionStep } from './retention.ts';
import { SearchCache } from './search.ts';
import { Store, utcDay, type RowMeter } from './store.ts';
import { heldDigests, pruneTokens, secretDigests, type RouteDigests, type TokenRoute } from './tokens.ts';

/**
 * The transcoder's authorize hook: nothing left to check. Only the Worker's fetch handler reaches this object, after it
 * verified the owner's Access JWT and, for every method but GET, HEAD and OPTIONS, Origin and the CSRF token.
 */
function authorize(): void {
  // Checked by http.ts before forwarding.
}

const api = new HttpTranscoder(RecallUiService, handlers, {
  domain: API_DOMAIN,
  maxBodyBytes: MAX_BODY_BYTES,
  authorize,
  localize,
  onUnexpected: () => new RpcError(REASONS.INTERNAL.code, 'INTERNAL', REASONS.INTERNAL.message),
});

/** What one alarm pass did. */
export interface StepResult {
  readonly next: number;
  /** Pages a press marked, or rows of deleted pages, are left for the next pass. */
  readonly purging: boolean;
  readonly demoting: boolean;
  /** The retention step moved a full batch of texts out of Cloudflare: more may wait. */
  readonly retaining: boolean;
  /** Deletions, purges or demotions are left, but today's maintenance allowance is spent: the next daily run goes on. */
  readonly deferred: boolean;
  /** The archive's pass: not connected or nothing to write, all written, work left, or waiting after a failure. */
  readonly archive: PassResult['state'];
  /** The monthly read-back (backup.ts drillPass): none due, or how it ended. */
  readonly drill: 'idle' | DrillOutcome;
  readonly code: string;
}

export class RecallState extends DurableObject<Env> {
  private readonly store: Store;
  /** The run ledger of ops.catalog.v1 (ops-catalog.ts). */
  private readonly runs: OpRunStore;
  private readonly searches = new SearchCache();
  /** Uploads and alarm passes, one at a time. */
  private chain: Promise<unknown> = Promise.resolve();
  private testClock: number | null = null;
  private crashBeforeCommit = false;
  /** The Dropbox access token, in memory only. */
  private readonly session: AccessSession = { token: null, expiresAt: 0 };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, { ...env, STORE: limited('R2', env.STORE, BUCKET_WAIT_MS) });
    this.store = new Store(ctx.storage.sql);
    this.runs = new OpRunStore(this.store);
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

  private transact = <T>(fn: () => T): T => this.ctx.storage.transactionSync(fn);

  /** Charges what the call read and wrote outside a charging transaction to the day's usage. */
  private charge(): void {
    this.transact(() => {
      this.store.chargeRows(utcDay(this.now()));
    });
  }

  /** Runs `work` after every upload and alarm pass before it. */
  private serially<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** What the Dropbox backup's code needs (backup.ts), at `now`. */
  private backup(now: number): BackupContext {
    return {
      store: this.store,
      bucket: this.env.STORE,
      fetch: (input, init) => fetch(input, init),
      endpoints: dropboxEndpoints(this.env),
      now,
      transact: this.transact,
      host: publicHost(this.env) ?? RECALL_HOST,
      session: this.session,
    };
  }

  /** Whether a Worker secret holds a digest of each route's token. */
  private secretTokens(): Record<TokenRoute, boolean> {
    return {
      ingest: secretDigests(this.env, 'ingest').length > 0,
      export: secretDigests(this.env, 'export').length > 0,
    };
  }

  /** The hosts recall never records: its own (PUBLIC_HOST) and the extension's build constant. */
  private ownHosts(): string[] {
    const host = publicHost(this.env);
    return host === null ? [RECALL_HOST] : [host, RECALL_HOST];
  }

  // ---- scheduling -------------------------------------------------------------------------------------------------

  private async ensureAlarm(): Promise<void> {
    if (this.manual()) return;
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(nextDailyRun(Date.now()));
  }

  /** Brings the alarm forward to `delay` from now, unless it comes sooner. */
  private async alarmWithin(delay: number): Promise<void> {
    if (this.manual()) return;
    const at = await this.ctx.storage.getAlarm();
    const soon = Date.now() + delay;
    if (at === null || at > soon) await this.ctx.storage.setAlarm(soon);
  }

  private wake(): Promise<void> {
    return this.alarmWithin(WAKE_MS);
  }

  /** The pass's deletions: the next pages a press marked, then a purge step. Answers whether any are left. */
  private async deletions(now: number): Promise<boolean> {
    if (forgetting(this.store)) {
      await forgetStep(this.store, this.env.STORE, this.transact, now);
      this.searches.clear();
    }
    return (await purgeStep(this.store, this.env.STORE, this.transact)) || forgetting(this.store);
  }

  /** Whether a deletion or site-forget still has rows or marked pages for the alarm. */
  private deletionsPending(): boolean {
    return forgetting(this.store) || this.store.one(`SELECT 1 AS x FROM purges LIMIT 1`) !== undefined;
  }

  /** Whether deletions, purges or demotions are left that a pass within the allowance would go on with. */
  private maintenanceLeft(): boolean {
    return this.deletionsPending() || indexOverBudget(this.store);
  }

  /** When the next alarm runs after a completed pass. */
  private nextAlarmAt(
    now: number,
    pass: {
      readonly purging: boolean;
      readonly demoting: boolean;
      readonly retaining: boolean;
      readonly deletionWaiting: boolean;
      readonly archive: PassResult;
    },
  ): number {
    let next = pass.purging || pass.demoting || pass.retaining ? now + ALARM_BACKLOG_MS : nextDailyRun(now);
    if (pass.archive.state === 'more')
      next = Math.min(next, now + (unfinishedRestore(this.store) === null ? ALARM_BACKLOG_MS : WAKE_MS));
    else if (pass.archive.state === 'retry') next = Math.min(next, pass.archive.at);
    // A change committed while the pass ran (e.g. a deferred deletion's tombstone) waits for the next hourly pass.
    else if (connected(this.store) && this.store.headSeq() > scannedSeq(this.store))
      next = Math.min(next, now + ARCHIVE_INTERVAL_MS);
    // An archive_sync_now run or deletion accepted while this pass ran: the next pass begins it at once.
    if (pass.deletionWaiting || (this.runs.queued() && dropboxAllows(this.store, now)))
      next = Math.min(next, now + WAKE_MS);
    return next;
  }

  override async alarm(): Promise<void> {
    await this.step(Date.now());
  }

  /**
   * One alarm pass at `now`: the next pages of a site to delete, a purge step, the small tables' cleanup, an index
   * budget step, the archive's pass to Dropbox (and, once it wrote everything, the monthly read-back when due), then a
   * retention step (texts past the window the archive confirmed leave Cloudflare); then the next alarm:
   * a minute while work is left, the archive's retry time, an hour while changes wait for the archive, else the daily
   * run. A deletion or site-forget accepted while the pass awaited Dropbox or R2 brings the next alarm to now (within
   * today's maintenance allowance). A queued archive_sync_now run (ops-catalog.ts) begins with the archive's pass,
   * which then skips recall's own backoff (never a wait Dropbox asked for), and is settled by how the pass ended
   * (`alarm_failed` when the alarm fails before that, never after); one accepted while the pass ran brings the next
   * alarm to now.
   */
  step(now: number): Promise<StepResult> {
    return this.serially(async () => {
      if (this.manual()) this.testClock = now;
      let result: StepResult;
      let settled = false;
      try {
        // Deletions, purges and demotions write rows: once today's allowance is spent they wait for the next day.
        const allowed = maintenanceAllowed(this.store, now);
        const purging = allowed && (await this.deletions(now));
        const demoting = this.transact(() => {
          this.store.prune(now);
          pruneTokens(this.store, now);
          const more = allowed && demoteStep(this.store, now);
          this.store.chargeRows(utcDay(now));
          return more;
        });
        const deferred = !allowed && this.maintenanceLeft();
        this.transact(() => {
          if (this.runs.begin(dropboxAllows(this.store, now))) skipBackoff(this.store);
        });
        const archive = await archivePass(this.backup(now));
        this.transact(() => {
          this.runs.settle(archive.state, passFailure(this.store, now), now);
        });
        settled = true;
        this.charge();
        // The monthly read-back, after a pass that wrote everything, within what is left of the pass's subrequests.
        const drill =
          archive.state === 'done' && archive.subrequests + DRILL_SUBREQUESTS <= ARCHIVE_SUBREQUESTS
            ? await drillPass(this.backup(now))
            : 'idle';
        this.charge();
        // After the pass, so that what it just confirmed counts; within the same maintenance allowance.
        const retaining = allowed && (await retentionStep(this.store, this.env.STORE, this.transact, now));
        // A deletion or site-forget accepted while this pass awaited Dropbox or R2 (api.ts wake()): run it next.
        const deletionArrived = !purging && this.deletionsPending();
        const canMaintain = maintenanceAllowed(this.store, now);
        const deletionWaiting = deletionArrived && canMaintain;
        const deferredNow = deferred || (deletionArrived && !canMaintain);
        this.charge();
        const next = this.nextAlarmAt(now, { purging, demoting, retaining, deletionWaiting, archive });
        result = {
          next,
          purging: purging || deletionWaiting,
          demoting,
          retaining,
          deferred: deferredNow,
          archive: archive.state,
          drill,
          code: 'ok',
        };
      } catch {
        this.transact(() => {
          this.store.pushError('alarm_failed');
          // Only a failure before the archive pass settled fails the running run; one its pass left running goes on.
          if (!settled) this.runs.fail('alarm_failed', now);
        });
        result = {
          next: now + ALARM_BACKLOG_MS,
          purging: false,
          demoting: false,
          retaining: false,
          deferred: false,
          archive: 'idle',
          drill: 'idle',
          code: 'alarm_failed',
        };
      }
      // Counts and codes only.
      console.log(
        JSON.stringify({
          event: 'alarm',
          purging: result.purging,
          demoting: result.demoting,
          retaining: result.retaining,
          deferred: result.deferred,
          archive: result.archive,
          code: result.code,
        }),
      );
      if (!this.manual()) await this.ctx.storage.setAlarm(Math.max(result.next, Date.now() + WAKE_MS));
      return result;
    });
  }

  // ---- the machine routes (the Worker checked the token, the method and the size) --------------------------------------

  /** The digests of the machine tokens made in 设置, for the Worker's check (tokens.ts); reads a meta row or two. */
  machineDigests(): RouteDigests {
    return heldDigests(this.store, this.now());
  }

  ingest(body: ArrayBuffer, requestId: string): Promise<MachineAnswer> {
    return this.serially(async () => {
      await this.ensureAlarm();
      const head = this.store.headSeq();
      try {
        const answer = await ingestBatch(
          {
            store: this.store,
            bucket: this.env.STORE,
            now: this.now(),
            transact: this.transact,
            ownHosts: this.ownHosts(),
            requestId,
            failBeforeCommit: () => {
              const crash = this.manual() && this.crashBeforeCommit;
              this.crashBeforeCommit = false;
              return crash;
            },
            // Home's pause_capture (ops-catalog.ts): the upload is answered and dropped.
            paused: activePause(this.store, this.now()) !== null,
          },
          body,
        );
        // New changes: the archive's pass comes within the hour (while Dropbox is connected).
        if (this.store.headSeq() > head && connected(this.store)) await this.alarmWithin(ARCHIVE_INTERVAL_MS);
        return answer;
      } catch {
        console.log(JSON.stringify({ event: 'upload', request_id: requestId, code: 'upload_failed' }));
        return machineError('INTERNAL', requestId);
      }
    });
  }

  async feed(search: string, requestId: string): Promise<MachineAnswer> {
    await this.ensureAlarm();
    const now = this.now();
    const answer = this.transact(() => {
      const page = feedAnswer(this.store, search, now, requestId);
      this.store.chargeRows(utcDay(now));
      return page;
    });
    console.log(
      JSON.stringify({ event: 'feed', request_id: requestId, status: answer.status, reason: answer.reason ?? null }),
    );
    return answer;
  }

  /**
   * Why R2 has no object at a blob path: `deleted` when no live document holds it in R2 (its page was deleted, or the
   * retention window moved its text to the Dropbox archive alone: 410), else `missing` (a wrong binding or a lost
   * object: 500, logged and kept among the recent error codes).
   */
  blobState(path: string): 'deleted' | 'missing' {
    const id = documentIdOfPath(path);
    const live =
      id !== null &&
      this.store.one(
        `SELECT 1 AS x FROM documents d JOIN pages p ON p.rowid = d.page_rowid WHERE d.id = ? AND (d.blob_path = ? OR d.screenshot_path = ?) AND d.archived_ms IS NULL`,
        id,
        path,
        path,
      ) !== undefined;
    if (!live) {
      this.charge();
      return 'deleted';
    }
    this.transact(() => {
      this.store.pushError('blob_missing');
      this.store.chargeRows(utcDay(this.now()));
    });
    console.log(JSON.stringify({ event: 'blob_missing', document: id }));
    return 'missing';
  }

  /**
   * GET /api/dropbox/callback (the Worker checked the owner's Access login): the Dropbox connection's end, one at a
   * time with the alarm's passes; a new connection's first pass comes at once. Answers the outcome the Worker sends
   * the browser back to /settings with.
   */
  dropboxCallback(search: string, requestId: string): Promise<ConnectOutcome> {
    return this.serially(async () => {
      await this.ensureAlarm();
      let outcome: ConnectOutcome;
      try {
        outcome = await finishConnect(this.backup(this.now()), search);
      } catch {
        outcome = 'failed';
      }
      this.charge();
      if (outcome === 'connected') await this.wake();
      console.log(JSON.stringify({ event: 'dropbox_connect', request_id: requestId, code: outcome }));
      return outcome;
    });
  }

  // ---- ops-v1 (ops.ts, Home's service binding) ----------------------------------------------------------------------

  /**
   * status(): counts and codes (ops-status.ts). Its one write: an alarm when none is set (ops-v1 allows no other); the
   * few rows it reads are charged to the day's usage by the next call that writes.
   */
  async opsStatus(): Promise<opsWire.OpsStatus> {
    await this.ensureAlarm();
    return recallStatus(this.store, publicHost(this.env), this.now());
  }

  /**
   * runOp (ops.ts read the input strictly): the run ledger's answer (ops-catalog.ts) from a few meta rows and indexed
   * ledger reads, in one transaction; a queued run brings the alarm forward, whose pass begins it, unless Dropbox asked
   * to wait (Retry-After): the pass that failed armed the alarm for the wait's end. Its rows count toward the day's
   * usage.
   */
  async runOp(input: unknown): Promise<catalogWire.OpRun> {
    const now = this.now();
    let answer: { readonly run: catalogWire.OpRun; readonly wake: boolean };
    try {
      answer = this.transact(() => {
        const { run, queued } = this.runs.run(input, now, syncFacts(this.store));
        return { run, wake: queued && dropboxAllows(this.store, now) };
      });
    } finally {
      this.charge();
    }
    if (answer.wake) await this.wake();
    return answer.run;
  }

  /** getOpRun: the run's current state from the ledger, or null (ops.ts answers `not_found`). */
  getOpRun(runId: string): catalogWire.OpRun | null {
    const run = this.runs.read(parseRunId(runId));
    this.charge();
    return run;
  }

  // ---- the owner API --------------------------------------------------------------------------------------------------

  override async fetch(request: Request): Promise<Response> {
    await this.ensureAlarm();
    const requestId = request.headers.get(REQUEST_ID_HEADER) ?? '';
    const ctx: ApiContext = {
      store: this.store,
      bucket: this.env.STORE,
      now: this.now(),
      build: buildSha(this.env),
      transact: this.transact,
      wake: () => this.wake(),
      searches: this.searches,
      dropbox: {
        endpoints: dropboxEndpoints(this.env),
        host: publicHost(this.env),
        // One at a time with the alarm's passes, so that no upload runs on a token being revoked.
        disconnect: () => this.serially(() => disconnect(this.backup(this.now()))),
      },
      readArchive: (blob) => readArchive(this.backup(this.now()), blob),
      secretTokens: this.secretTokens(),
      exportRoutes: exportRoutesOn(this.env),
    };
    const result = await api.handle(request, ctx, requestId);
    // A read answers without a transaction of its own; its rows read still count.
    this.charge();
    return ownerResponse(result, api, REASONS.NOT_FOUND, requestId, request.method === 'HEAD');
  }

  // ---- test hooks (DEV_MANUAL_ALARMS only; never reachable over HTTP) -------------------------------------------------

  /** The clock API calls, uploads and passes read. */
  setClock(now: number): void {
    if (this.manual()) this.testClock = now;
  }

  alarmAt(): Promise<number | null> {
    return this.ctx.storage.getAlarm();
  }

  /** One SQL query's rows, outside the meters and the write budget. */
  sqlForTests(query: string, ...params: (string | number | null)[]): Record<string, SqlStorageValue>[] {
    if (!this.manual()) throw new Error('not_available');
    return this.store.unmetered(() => this.store.all(query, ...params));
  }

  /** The rows read and written since the last call. */
  takeRowMeter(): RowMeter {
    if (!this.manual()) throw new Error('not_available');
    return this.store.takeMeter();
  }

  /** The next upload fails after its R2 writes and before its transaction (a crash between the two). */
  failNextCommit(): void {
    if (this.manual()) this.crashBeforeCommit = true;
  }
}
