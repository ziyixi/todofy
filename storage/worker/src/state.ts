import { DurableObject } from 'cloudflare:workers';
import { limited } from '@ziyixi/worker-kit/dependency';
import { HttpTranscoder } from '@ziyixi/proto/http-transcoder';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { Client_Access } from '@ziyixi/proto/storage/ui/v1/client_pb';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import { StorageUiService } from '@ziyixi/proto/storage/ui/v1/storage_ui_service_pb';
import { ListObjectsResponseSchema, ObjectMetadataSchema } from '@ziyixi/proto/storage/objects/v1/objects_pb';
import { toWire, WireJsonError } from '@ziyixi/proto/wire-json';
import { credentialFingerprints, withCredentials } from '@ziyixi/ops-kit';
import { canWrite } from './access.ts';
import { backupJob, backupStatus, CONTINUE_MS, runBackup } from './backup.ts';
import { batchCreate } from './batch.ts';
import { APP_PLAN, Cleanup, committedPlan, parseTarget, trashRestoreProgress } from './cleanup.ts';
import { callers, retentionNamespaces } from './backup-callers.ts';
import { CODE_CLIENT_ID, CODE_NAMESPACE, codeClient, codeCommitted, codeConfigured, codeState } from './code-backup.ts';
import { codePlanner } from './code-retention.ts';
import { copyFacts } from './copies.ts';
import { listedCopies, retentionDue, retentionState, retentionStep, SELF_RETIRING } from './copy-retention.ts';
import {
  drillDue,
  drilledApps,
  DRILL_EXCLUDED,
  drillState,
  drillStep,
  dropboxSource,
  MANIFEST,
  MAX_WIDTH,
  provenBackup,
  SCRATCH_NAME,
  type Scratch,
} from './drill.ts';
import { Dropbox, type ProviderError } from './dropbox.ts';
import { DOMAIN, MACHINE_AUTHORIZATION, STATE_NAME, type Env } from './env.ts';
import { badRequest, errorResponse, failure } from './errors.ts';
import { FIXED_NAMESPACES } from './fixed-clients.ts';
import { digest, hex, objectKey } from './keys.ts';
import { list, listObjects, readContent, readObject, stat, statObject, writeContent, writeObject } from './objects.ts';
import { OPERATION_TABLE, OpRunStore, opsError, parseRunOpInput, type OperationId, type OpHost } from './op-runs.ts';
import { storageStatus, type StatusFacts } from './ops-status.ts';
import { backupHandlers, handlers, type OwnerContext } from './owner.ts';
import { Quota } from './quota.ts';
import { noteRefused, refusedState } from './refusals.ts';
import {
  OWN_DRILL_OBJECT,
  ownDrillDue,
  ownDrillRecord,
  ownDrillTick,
  restoreState,
  restoreStep,
  restoreUnfinished,
  startOwnDrill,
  startRestore,
  type OwnDrillScratch,
  type RestoreState,
  type StartedRestore,
} from './restore.ts';
import { beginScan, repeatDue, runScan, SCAN_STALE_MS, storedScan, type Scan } from './scan.ts';
import { dueJob, nextAlarm, type Dues } from './schedule.ts';
import { Store, type ClientRow } from './store.ts';
import { FLUSH_DELAY_MS, outcomeOf, Usage, type Amounts, type Operation } from './usage.ts';
import {
  KV_APP,
  KV_CLIENT_ID,
  KV_NAMESPACE,
  kvCleanupCommitted,
  kvClient,
  kvCommitted,
  kvConfigured,
  kvManifestCommitted,
  kvState,
} from './kv-backup.ts';
import { kvCopyDue, kvCopyState, kvCopyStep, kvCopyWanted, kvDropboxSource } from './kv-copy.ts';
import {
  manifestCommitted,
  VPS_APP,
  VPS_CLIENT_ID,
  VPS_NAMESPACE,
  vpsAllowed,
  vpsClient,
  vpsCommitted,
  vpsConfigured,
  vpsState,
} from './vps-backup.ts';
import { copyDue, copyState, copyStep, copyWanted } from './vps-copy.ts';
import { WriteDays } from './write-days.ts';
import type { Lane } from './write-queue.ts';

/** The deployment's fixed machine clients (VPS, KV and code backups): create, stat, list and read only. */
const fixed = (client: ClientRow): boolean => FIXED_NAMESPACES.has(client.id);

/** Every write waits its turn (write-queue.ts) but an application key's, which goes straight to Dropbox. */
const laneOf = (client: ClientRow): Lane => (fixed(client) ? 'queue' : 'direct');

const OWNER_OPTIONS = {
  domain: DOMAIN,
  maxBodyBytes: 16 * 1024,
  // Only the outer Worker's Access/CSRF gates can forward an owner request here.
  authorize: () => undefined,
};
const ownerApi = new HttpTranscoder<typeof StorageUiService.method, OwnerContext>(
  StorageUiService,
  handlers,
  OWNER_OPTIONS,
);
/** The shared backup methods (common.backup.v1), on the owner API's host and gates. */
const backupApi = new HttpTranscoder<typeof BackupService.method, OwnerContext>(
  BackupService,
  backupHandlers,
  OWNER_OPTIONS,
);

const CONTENT_OPERATIONS: Readonly<Record<string, Operation>> = {
  GET: 'get',
  HEAD: 'head',
  PUT: 'put',
  POST: 'batch_create',
};
/** The KV key of the running object scan's next run (the Alarm's scan job). */
const SCAN_DUE_KEY = 'scan_due';
// Each put includes the time to stream up to 32 MiB from Dropbox.
const COPY_BUCKET_MS = 120_000;
/** The owner routes that answer while a restore is unfinished: its status and the call that resumes it. */
const RESTORE_PATHS: ReadonlySet<string> = new Set(['/api/v1/backupStatus', '/api/v1/backupStatus:restoreBackup']);

/** The counted operation of an application request; unknown paths and methods fail before counting. */
function operationOf(request: Request, path: string): Operation {
  if (path === '/api/storage/v1/content') {
    const operation = CONTENT_OPERATIONS[request.method];
    if (operation === undefined) throw failure(Code.UNIMPLEMENTED, 'METHOD_NOT_ALLOWED', 405);
    return operation;
  }
  if (path !== '/api/storage/v1/stat' && path !== '/api/storage/v1/list') throw failure(Code.NOT_FOUND, 'NOT_FOUND');
  if (request.method !== 'POST') throw failure(Code.UNIMPLEMENTED, 'METHOD_NOT_ALLOWED', 405);
  return path === '/api/storage/v1/stat' ? 'stat' : 'list';
}

function contentLength(headers: Headers): number {
  const value = Number(headers.get('content-length') ?? 0);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/** An error as its Storage reason alone, for RPC (BackupObjects): an RpcError's reason, a malformed body's BAD_REQUEST. */
function reasonOnly(error: unknown): Error {
  if (error instanceof WireJsonError) return new Error('BAD_REQUEST');
  return new Error(error instanceof RpcError ? error.reason : 'INTERNAL');
}

/** What every request is refused with while a restore is unfinished (restore.ts). */
function restoreRunning(): never {
  throw failure(Code.UNAVAILABLE, 'RESTORE_RUNNING');
}

/**
 * The credential app.toml marks for the owner's offline copy (the Dropbox grant this object holds): status() reports its
 * fingerprint, never the grant (generated by tools/service-catalog/catalog.py).
 */
// BEGIN service-catalog vault-credentials
// prettier-ignore
export const VAULT_CREDENTIALS = {
  app: 'storage',
  names: [
    'dropbox_refresh_token',
  ],
} as const;
// END service-catalog vault-credentials

export class StorageState extends DurableObject<Env> {
  private readonly store: Store;
  private readonly dropbox: Dropbox;
  private readonly quota: Quota;
  private readonly writes: WriteDays;
  private readonly cleanup: Cleanup;
  private readonly runs: OpRunStore;
  private readonly usage = new Usage();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private cursorSecret = '';

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new Store(ctx.storage.sql);
    this.dropbox = new Dropbox(this.store, env);
    this.quota = new Quota(ctx.storage.sql, this.store);
    this.writes = new WriteDays(ctx.storage.sql, this.store, FIXED_NAMESPACES);
    this.cleanup = new Cleanup(ctx.storage);
    this.runs = new OpRunStore(ctx.storage, {
      scan_sizes: this.scanSizes(),
      restore_trash: this.restoreTrash(),
    } satisfies Record<OperationId, OpHost>);
    void ctx.blockConcurrencyWhile(async () => {
      const existing = this.store.get('cursor_key') as string | null;
      this.cursorSecret = existing ?? hex(crypto.getRandomValues(new Uint8Array(32)).buffer);
      if (existing === null) this.store.set('cursor_key', this.cursorSecret);
      vpsConfigured(ctx.storage.kv, env.VPS_BACKUP_KEY, Date.now());
      kvConfigured(ctx.storage.kv, env.KV_BACKUP_KEY, Date.now());
      codeConfigured(ctx.storage.kv, env.CODE_BACKUP_KEY, Date.now());
      // The VPS's and KV's backups get their second copy once one committed: the release that adds the copy starts it at once.
      if (this.copies() && (vpsState(ctx.storage.kv)?.at ?? null) !== null && copyState(ctx.storage.kv) === null)
        copyWanted(ctx.storage.kv, Date.now());
      if (this.kvCopies() && (kvState(ctx.storage.kv)?.at ?? null) !== null && kvCopyState(ctx.storage.kv) === null)
        kvCopyWanted(ctx.storage.kv, Date.now());
      // A lost Alarm comes back with the next request: the first backup after the release that bound the bucket too. An
      // Alarm set later than a job already due (one a release turned on, as the restore drills) is moved up.
      if (this.routed()) {
        const alarm = await ctx.storage.getAlarm();
        const next = nextAlarm(this.dues(), Date.now());
        if (alarm === null || (!restoreUnfinished(ctx.storage) && next !== null && next < alarm))
          await this.arm(Date.now());
      }
    });
  }

  private async machine(request: Request): Promise<Response> {
    const authorization = request.headers.get('authorization') ?? '';
    if (!MACHINE_AUTHORIZATION.test(authorization)) throw failure(Code.UNAUTHENTICATED, 'UNAUTHORIZED');
    // While a restore loads the keys, none is answered: a half-restored key list would refuse some callers wrongly.
    if (restoreUnfinished(this.ctx.storage)) restoreRunning();
    const hash = await digest(authorization.slice('Bearer '.length));
    // The VPS, KV and code backup fixed keys create, stat, list and read in their own namespace only: append keys
    // without update patterns (access.ts). While the Fleet key changes, each also admits the previous derived key.
    const client =
      this.store.authenticate(hash) ??
      (await vpsClient(this.env.VPS_BACKUP_KEY, hash, this.env.VPS_BACKUP_KEY_PREVIOUS)) ??
      (await kvClient(this.env.KV_BACKUP_KEY, hash, this.env.KV_BACKUP_KEY_PREVIOUS)) ??
      (await codeClient(this.env.CODE_BACKUP_KEY, hash, this.env.CODE_BACKUP_KEY_PREVIOUS));
    if (client === null) {
      // A key the Worker's gate still held (revoked since it read them): counted like the gate's own refusals.
      noteRefused(this.ctx.storage.kv, 1, Date.now());
      throw failure(Code.UNAUTHENTICATED, 'UNAUTHORIZED');
    }
    const operation = operationOf(request, new URL(request.url).pathname);
    if (fixed(client) && !vpsAllowed(operation)) throw failure(Code.PERMISSION_DENIED, 'PERMISSION_DENIED', 403);
    try {
      const { response, amounts } = await this.perform(operation, request, client);
      this.usage.succeeded(client.id, operation, amounts);
      return response;
    } catch (caught) {
      // Record the answer the caller receives: a malformed JSON body is its 400, not an internal error.
      const error = caught instanceof WireJsonError ? failure(Code.INVALID_ARGUMENT, 'BAD_REQUEST') : caught;
      this.usage.failed(client.id, operation, error);
      if (operation === 'put' || operation === 'batch_create') this.writeFailed(client.namespace, error);
      throw error;
    } finally {
      this.scheduleFlush();
    }
  }

  private async perform(
    operation: Operation,
    request: Request,
    client: ClientRow,
  ): Promise<{ readonly response: Response; readonly amounts?: Amounts }> {
    switch (operation) {
      case 'get': {
        const response = await readContent(request, client, this.dropbox);
        return { response, amounts: { downloadBytes: contentLength(response.headers) } };
      }
      case 'head':
        return { response: await readContent(request, client, this.dropbox) };
      // A successful write consumed exactly its declared Content-Length, and adds its bytes to the namespace's total.
      case 'put': {
        if (canWrite(client)) this.quota.refuseWrite(client.namespace);
        const written = await writeContent(request, client, this.dropbox, laneOf(client));
        const uploadBytes = contentLength(request.headers);
        this.quota.add(client.namespace, written.addedBytes);
        this.writes.wrote(client.namespace, 1, uploadBytes, Date.now());
        const plan = committedPlan(request.url);
        if (plan !== null && this.plansItself(client.namespace))
          await this.startOwnCleanup(client.namespace, plan, APP_PLAN);
        return { response: written.response, amounts: { objects: 1, uploadBytes } };
      }
      case 'batch_create': {
        // Fixed backup copies are tier-A data, like BackupObjects' namespaces, until the owner sets them otherwise.
        if (fixed(client)) this.quota.startTier(client.namespace, 'a');
        if (canWrite(client)) this.quota.refuseWrite(client.namespace);
        const result = await batchCreate(request, client, this.dropbox, laneOf(client));
        this.quota.add(client.namespace, result.createdBytes);
        if (result.createdBytes > 0)
          this.writes.wrote(client.namespace, result.objectCount, result.createdBytes, Date.now());
        if (result.response.ok) await this.noteFixedBatchCommit(client, request.headers.get('x-storage-batch'));
        return {
          response: result.response,
          amounts: { objects: result.objectCount, uploadBytes: contentLength(request.headers) },
        };
      }
      case 'stat':
      case 'list': {
        if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get('content-type') ?? '')) badRequest();
        if (operation === 'stat') return { response: await stat(request, client, this.dropbox) };
        const response = await list(request, client, this.dropbox, this.cursorSecret);
        if (client.id === KV_CLIENT_ID) {
          const proven = provenBackup(drillState(this.ctx.storage.kv), KV_APP);
          if (proven !== undefined) response.headers.set('x-storage-proven-backup', proven);
        }
        return { response };
      }
    }
  }

  /**
   * Counts a write that did not go through in its day (write-days.ts); a conflict is an ordinary answer. A restore fills
   * and counts the tables itself, so a write that began before it leaves no row there.
   */
  private writeFailed(namespace: string, error: unknown): void {
    if (restoreUnfinished(this.ctx.storage)) return;
    const outcome = outcomeOf(error);
    if (outcome === 'failed' || outcome === 'rate_limited') this.writes.failed(namespace, Date.now());
  }

  private async noteFixedBatchCommit(client: ClientRow, batchHeader: string | null): Promise<void> {
    if (client.id === VPS_CLIENT_ID && manifestCommitted(batchHeader)) {
      vpsCommitted(this.ctx.storage.kv, Date.now());
      if (this.copies()) {
        copyWanted(this.ctx.storage.kv, Date.now());
        await this.arm(Date.now());
      }
      return;
    }
    if (client.id === KV_CLIENT_ID) {
      if (kvManifestCommitted(batchHeader) !== null) {
        kvCommitted(this.ctx.storage.kv, Date.now());
        if (this.kvCopies()) {
          kvCopyWanted(this.ctx.storage.kv, Date.now());
          await this.arm(Date.now());
        }
      }
      const cleanupId = kvCleanupCommitted(batchHeader);
      if (cleanupId !== null && this.rollingNamespaces().has(KV_NAMESPACE))
        await this.startOwnCleanup(KV_NAMESPACE, cleanupId, 'kv-rolling');
      return;
    }
    if (client.id === CODE_CLIENT_ID) codeCommitted(this.ctx.storage.kv, batchHeader, Date.now());
  }

  /**
   * Counters reach SQLite about 30 seconds after the first request that changed them, not on every request. The
   * pending timer keeps this object in memory until then; an alarm would wake a fresh instance without the counts
   * once an idle object hibernates, about 10 seconds after its last request.
   */
  private scheduleFlush(): void {
    if (this.flushTimer !== null || !this.usage.dirty) return;
    const local = this.env.DEV_AUTH_BYPASS === 'true' && /^[0-9]{1,5}$/.test(this.env.DEV_USAGE_FLUSH_MS ?? '');
    this.flushTimer = setTimeout(
      () => {
        this.flushTimer = null;
        try {
          this.flushUsage();
        } catch {
          // The counts stay in memory for the next flush; only the event name is logged.
          console.error(JSON.stringify({ event: 'storage_usage_flush_failed' }));
        }
      },
      local ? Number(this.env.DEV_USAGE_FLUSH_MS) : FLUSH_DELAY_MS,
    );
  }

  private flushUsage(): void {
    // Counted before a restore started: no row of theirs goes into the store being filled; they wait for the next flush.
    if (restoreUnfinished(this.ctx.storage)) return;
    this.usage.flush(this.store, (write) => {
      this.ctx.storage.transactionSync(write);
    });
    this.dropbox.flushRepeatedFailure();
    this.quota.keepDay(Date.now());
  }

  /**
   * The Worker's machine gate (machine-gate.ts): the digests of the keys not revoked, after adding the refusals the
   * gate counted since its last call (refusals.ts); null while a restore is unfinished, when this object answers every
   * machine request itself.
   */
  machineDigests(refused: unknown): string[] | null {
    noteRefused(this.ctx.storage.kv, refused, Date.now());
    return restoreUnfinished(this.ctx.storage) ? null : this.store.activeDigests();
  }

  // ---- the Alarm's jobs (schedule.ts): a restore, the daily backup, the object scan, a cleanup, drills and the copy -

  /** Whether the Worker routes to this object; one it no longer does (left behind by a restore into a new object,
   * docs/backup.md) keeps its data and stays quiet. */
  private routed(): boolean {
    return this.ctx.id.equals(this.env.STORAGE.idFromName(STATE_NAME));
  }

  /**
   * When each job is due. While a restore is unfinished only it is: at once while it runs, never once it failed. While
   * an object scan runs, a manifest cleanup waits: its moves during the listing could hide objects from the scan, and a
   * purge's bytes would leave a namespace's total twice, by itself and by the listing (quota.ts).
   */
  private dues(): Dues {
    if (restoreUnfinished(this.ctx.storage)) {
      return {
        restore: restoreState(this.ctx.storage)?.phase === 'running' ? Date.now() : Infinity,
        backup: Infinity,
        scan: Infinity,
        cleanup: Infinity,
        drill: Infinity,
        own_drill: Infinity,
        copy: Infinity,
        kv_copy: Infinity,
        retention: Infinity,
      };
    }
    const scanning = storedScan(this.store)?.state === 'running';
    return {
      restore: Infinity,
      backup: backupStatus(this.ctx.storage, this.env.STORAGE_BACKUPS).due,
      scan: this.scanDue(),
      cleanup: scanning ? Infinity : this.cleanup.due(),
      drill: this.drills()
        ? drillDue(drillState(this.ctx.storage.kv), this.drillApps(), Date.now(), this.env.BUILD_SHA ?? null)
        : Infinity,
      own_drill: this.drills() ? ownDrillDue(this.ctx.storage, this.env.STORAGE_BACKUPS, Date.now()) : Infinity,
      copy: this.copies() ? copyDue(copyState(this.ctx.storage.kv)) : Infinity,
      kv_copy: this.kvCopies() ? kvCopyDue(kvCopyState(this.ctx.storage.kv)) : Infinity,
      // A plan waits while a batch runs (one at a time) or a scan lists, and needs the connection to write its manifest.
      retention:
        scanning || this.cleanup.active() !== null || this.store.connection() === null
          ? Infinity
          : retentionDue(
              retentionState(this.ctx.storage.kv),
              this.unpausedNamespaces(),
              (app) => provenBackup(drillState(this.ctx.storage.kv), app),
              Date.now(),
            ),
    };
  }

  private rollingNamespaces(): ReadonlySet<string> {
    return retentionNamespaces(this.env.BACKUP_ROLLING_RETENTION, callers(this.env.BACKUP_OBJECT_CALLERS), [
      KV_NAMESPACE,
      VPS_NAMESPACE,
      CODE_NAMESPACE,
    ]);
  }

  /**
   * The rolling namespaces whose retention Storage plans itself (copy-retention.ts), each with the app its drill names
   * it by: every listed second copy but those whose own app retires (Mail Hero) or that no drill proves, the VPS's, and
   * the code backup's (code-retention.ts: its own drill markers name the proven run, so no Storage drill does).
   */
  private plannedNamespaces(): ReadonlyMap<string, string> {
    const rolling = this.rollingNamespaces();
    const planned = new Map<string, string>();
    for (const [app, namespace] of callers(this.env.BACKUP_OBJECT_CALLERS))
      if (rolling.has(namespace) && !SELF_RETIRING.has(app) && !DRILL_EXCLUDED.has(app)) planned.set(namespace, app);
    if (rolling.has(VPS_NAMESPACE)) planned.set(VPS_NAMESPACE, VPS_APP);
    if (rolling.has(CODE_NAMESPACE)) planned.set(CODE_NAMESPACE, CODE_CLIENT_ID);
    return planned;
  }

  /** The planned namespaces a plan may run in: not one where the owner moved a batch back (cleanup.ts `paused`). */
  private unpausedNamespaces(): ReadonlyMap<string, string> {
    return new Map([...this.plannedNamespaces()].filter(([namespace]) => !this.cleanup.paused(namespace)));
  }

  /** A self-retiring caller needs the same durable drill pin that gates its cleanup. */
  backupObjectProven(namespace: string): string | null {
    if (restoreUnfinished(this.ctx.storage)) throw new Error('RESTORE_RUNNING');
    for (const [app, space] of callers(this.env.BACKUP_OBJECT_CALLERS)) {
      if (space === namespace && SELF_RETIRING.has(app))
        return provenBackup(drillState(this.ctx.storage.kv), app) ?? null;
    }
    return null;
  }

  /** The manifest a cleanup in `namespace` must keep as a root: the drill-proven backup's, while it exists. */
  private requiredRoot(namespace: string): string | undefined {
    const drills = drillState(this.ctx.storage.kv);
    if (namespace === KV_NAMESPACE) return provenBackup(drills, KV_APP);
    const app = this.plannedNamespaces().get(namespace);
    const proven = app === undefined ? this.backupObjectProven(namespace) : provenBackup(drills, app);
    return proven === null || proven === undefined ? undefined : proven + MANIFEST;
  }

  /** One rolling-retention plan (copy-retention.ts): its manifest is written as Storage, its batch started like retire. */
  private async runRetention(now: number): Promise<void> {
    await retentionStep(
      {
        kv: this.ctx.storage.kv,
        dropbox: this.dropbox,
        namespaces: this.unpausedNamespaces(),
        proven: (app) => provenBackup(drillState(this.ctx.storage.kv), app),
        planner: codePlanner,
        listed: (namespace, folders) => {
          this.writes.listed(namespace, listedCopies(folders));
        },
        write: async (namespace, key, body) => {
          const written = await writeObject({ namespace, access: Client_Access.APPEND }, this.dropbox, {
            key,
            mode: { '.tag': 'add' },
            length: body.byteLength,
            expectedHash: null,
            body: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(body);
                controller.close();
              },
            }),
          });
          this.quota.add(namespace, written.addedBytes);
        },
        start: (namespace, id, at) => {
          this.quota.setCleanup(namespace, true);
          this.cleanup.start(namespace, id, 'retention', at);
          console.log(JSON.stringify({ cleanup: { retention: namespace } }));
        },
      },
      now,
    );
  }

  /** Whether an application key's own plans run here: the owner switched cleanup on in the console, outside the
   * namespaces under rolling retention, whose plans come from Storage or a fixed key. */
  private plansItself(namespace: string): boolean {
    return this.quota.row(namespace).cleanup === 1 && !this.rollingNamespaces().has(namespace);
  }

  /** Starts the plan an application committed for its own namespace. While another batch runs it starts nothing: the
   * application plans again later. */
  private async startOwnCleanup(namespace: string, manifestId: string, runId: string): Promise<void> {
    if (this.store.connection() === null || this.cleanup.paused(namespace)) return;
    if (this.cleanup.active() !== null || this.cleanup.batch(namespace, manifestId) !== null) return;
    const now = Date.now();
    this.quota.setCleanup(namespace, true);
    this.cleanup.start(namespace, manifestId, runId, now);
    console.log(JSON.stringify({ cleanup: { retention: namespace } }));
    await this.arm(now);
  }

  /** Whether the VPS's backups get a second copy in the bucket (vps-copy.ts): with the VPS backup key and the bucket. */
  private copies(): boolean {
    return this.env.VPS_BACKUP_KEY !== undefined && this.env.STORAGE_BACKUPS !== undefined;
  }

  /** Whether the KV store's backups get a deduplicated second copy in R2 (kv-copy.ts). */
  private kvCopies(): boolean {
    return this.env.KV_BACKUP_KEY !== undefined && this.env.STORAGE_BACKUPS !== undefined;
  }

  /** Whether the monthly restore drills run (drill.ts): the deployment's RESTORE_DRILLS is `on`. */
  private drills(): boolean {
    return this.env.RESTORE_DRILLS === 'on';
  }

  /** The apps the copies' restore drills cover (drill.ts): every second copy Storage holds but the excluded. */
  private drillApps(): string[] {
    // Fixed backup copies join once their first backup committed: before that, there is nothing to restore yet.
    const extra: string[] = [];
    if (this.env.VPS_BACKUP_KEY !== undefined && (vpsState(this.ctx.storage.kv)?.at ?? null) !== null)
      extra.push(VPS_APP);
    if (this.env.KV_BACKUP_KEY !== undefined && (kvState(this.ctx.storage.kv)?.at ?? null) !== null) extra.push(KV_APP);
    return drilledApps(callers(this.env.BACKUP_OBJECT_CALLERS), extra);
  }

  /** The second copies held and their drills, for the console (copies.ts). */
  private copyFacts() {
    const { kv } = this.ctx.storage;
    return copyFacts({
      callers: callers(this.env.BACKUP_OBJECT_CALLERS),
      drills: drillState(kv),
      ...(this.env.VPS_BACKUP_KEY === undefined ? {} : { vps: vpsState(kv) }),
      ...(this.env.KV_BACKUP_KEY === undefined ? {} : { kv: kvState(kv) }),
      ...(this.env.CODE_BACKUP_KEY === undefined ? {} : { code: codeState(kv) }),
      ...(this.drills() ? { own: ownDrillRecord(kv) ?? undefined } : {}),
    });
  }

  /** One restore drill step (drill.ts): the scratch is a second StorageState, which runs no Alarm. */
  private async runDrill(now: number): Promise<void> {
    const allowlist = callers(this.env.BACKUP_OBJECT_CALLERS);
    const scratch = this.env.STORAGE.get(this.env.STORAGE.idFromName(SCRATCH_NAME)) as unknown as Scratch;
    await drillStep(
      {
        kv: this.ctx.storage.kv,
        apps: this.drillApps(),
        source: (app) =>
          dropboxSource(
            this.dropbox,
            app === VPS_APP ? VPS_NAMESPACE : app === KV_APP ? KV_NAMESPACE : (allowlist.get(app) ?? ''),
          ),
        scratch,
        build: this.env.BUILD_SHA ?? null,
      },
      now,
    );
  }

  /**
   * Storage's own drill (restore.ts; docs/restore-drill.md): the routed object's call to the scratch OWN_DRILL_OBJECT
   * (@ziyixi/backup-kit drillTick), which starts a drill there or reads the running one back.
   */
  private async runOwnDrill(now: number): Promise<void> {
    const scratch = this.env.STORAGE.get(this.env.STORAGE.idFromName(OWN_DRILL_OBJECT)) as unknown as OwnDrillScratch;
    await ownDrillTick(
      this.ctx.storage.kv,
      {
        drillStart: () => scratch.drillStart(),
        drillState: () => scratch.drillState(),
      },
      now,
    );
  }

  /** Whether this is the scratch of Storage's own drill, never the routed object. */
  private ownDrillScratch(): boolean {
    return !this.routed() && this.ctx.id.equals(this.env.STORAGE.idFromName(OWN_DRILL_OBJECT));
  }

  /**
   * Own drill's scratch only: starts (or resumes) a drill of the newest complete backup, restored by Storage's own
   * restore into this empty object, and arms its Alarm, which runs the restore's steps and empties the object at the
   * drill's end; null, or the start's refusal. The scratch answers no other request while the drill's state is kept.
   */
  async drillStart(): Promise<string | null> {
    if (!this.ownDrillScratch()) throw new Error('NOT_SCRATCH');
    const now = Date.now();
    const refused = await startOwnDrill(this.ctx.storage, this.env.STORAGE_BACKUPS, now);
    if (refused === null) await this.ctx.storage.setAlarm(now);
    return refused;
  }

  /** Own drill's scratch only: its restore's state (with its verification once it ended), or null before a drill. */
  drillState(): RestoreState | null {
    if (!this.ownDrillScratch()) throw new Error('NOT_SCRATCH');
    return restoreState(this.ctx.storage) ?? null;
  }

  /** The drill's scratch calls answer only on the scratch object, never on the routed one. */
  private scratchOnly(): void {
    if (this.routed() || !this.ctx.id.equals(this.env.STORAGE.idFromName(SCRATCH_NAME))) throw new Error('NOT_SCRATCH');
  }

  /** Scratch (drill.ts): empty the scratch database. */
  async drillReset(): Promise<void> {
    this.scratchOnly();
    await this.ctx.storage.deleteAll();
  }

  /**
   * Scratch (drill.ts): insert `rows` into `drill_t<table>` (`width` untyped columns), in one transaction, and answer the
   * rows it holds. Values are already decoded: null, numbers, strings and ArrayBuffers.
   */
  drillLoad(table: number, width: number, rows: unknown[][]): number {
    this.scratchOnly();
    if (
      !Number.isSafeInteger(table) ||
      table < 0 ||
      table > 1000 ||
      !Number.isSafeInteger(width) ||
      width < 1 ||
      width > MAX_WIDTH
    ) {
      throw new Error('BAD_REQUEST');
    }
    const name = `drill_t${String(table)}`;
    const columns = Array.from({ length: width }, (_, index) => `c${String(index)}`);
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec(`CREATE TABLE IF NOT EXISTS ${name} (${columns.join(', ')})`);
      const insert = `INSERT INTO ${name} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`;
      for (const row of rows) {
        if (!Array.isArray(row) || row.length !== width) throw new Error('BAD_REQUEST');
        sql.exec(insert, ...(row as (string | number | null | ArrayBuffer)[]));
      }
    });
    return Number(sql.exec(`SELECT count(*) AS n FROM ${name}`).one().n);
  }

  /** Scratch (drill.ts): keep the first `rows` rows of `drill_t<table>`, dropping a part that failed mid-read. */
  drillTrim(table: number, rows: number): void {
    this.scratchOnly();
    if (!Number.isSafeInteger(table) || table < 0 || table > 1000 || !Number.isSafeInteger(rows) || rows < 0)
      throw new Error('BAD_REQUEST');
    const name = `drill_t${String(table)}`;
    if (
      this.ctx.storage.sql.exec('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?', 'table', name).toArray()
        .length === 0
    )
      return;
    this.ctx.storage.sql.exec(`DELETE FROM ${name} WHERE rowid > ?`, rows);
  }

  /** Scratch (drill.ts): SQLite's quick_check over the loaded tables. */
  drillCheck(): string {
    this.scratchOnly();
    let rows: Record<string, unknown>[];
    try {
      rows = this.ctx.storage.sql.exec('PRAGMA quick_check').toArray();
    } catch {
      return 'unsupported';
    }
    const first = rows.length === 1 ? rows[0] : undefined;
    return first !== undefined && Object.values(first)[0] === 'ok' ? 'ok' : 'failed';
  }

  /** Scratch (drill.ts): drop what a drill loaded. */
  async drillWipe(): Promise<void> {
    this.scratchOnly();
    await this.ctx.storage.deleteAll();
  }

  /**
   * The running scan's next run (one started by an earlier release has none and continues at once), or, with none
   * running, when the next scan starts by itself (scan.ts repeatDue).
   */
  private scanDue(): number {
    const due = this.ctx.storage.kv.get<number>(SCAN_DUE_KEY);
    if (typeof due === 'number') return due;
    if (storedScan(this.store)?.state === 'running') return 0;
    return repeatDue(this.store, this.quota.facts().reconciled);
  }

  /** Arms the Alarm for the job due first, never before `notBefore`; without one, disarms it. */
  private async arm(notBefore: number): Promise<void> {
    const at = nextAlarm(this.dues(), notBefore);
    if (at === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(at);
  }

  /** One job per invocation, the one due first, then the Alarm for the next one. */
  override async alarm(): Promise<void> {
    if (!this.routed()) {
      // Own drill's scratch runs only the drill's restore steps (drillStart); any other object stays quiet.
      const next = this.ownDrillScratch()
        ? await restoreStep(this.ctx.storage, this.env.STORAGE_BACKUPS, Date.now())
        : null;
      if (next !== null) await this.ctx.storage.setAlarm(next);
      else await this.ctx.storage.deleteAlarm();
      return;
    }
    const now = Date.now();
    if (restoreUnfinished(this.ctx.storage)) {
      // Only the restore runs; a failed one waits for the owner to repeat RestoreBackup.
      const next = await restoreStep(this.ctx.storage, this.env.STORAGE_BACKUPS, now);
      if (next !== null) {
        await this.ctx.storage.setAlarm(next);
        return;
      }
    } else {
      const job = dueJob(this.dues(), now);
      if (job === 'backup') await runBackup(this.ctx.storage, this.env.STORAGE_BACKUPS, now);
      else if (job === 'scan') await this.runScanJob(now);
      else if (job === 'cleanup') await this.cleanup.step(this.dropbox, this.quota, now, (ns) => this.requiredRoot(ns));
      else if (job === 'retention') await this.runRetention(now);
      else if (job === 'drill') await this.runDrill(now);
      else if (job === 'own_drill') await this.runOwnDrill(now);
      else if (job === 'copy' && this.env.STORAGE_BACKUPS !== undefined) {
        await copyStep(
          {
            kv: this.ctx.storage.kv,
            source: dropboxSource(this.dropbox, VPS_NAMESPACE),
            bucket: limited('R2', this.env.STORAGE_BACKUPS, COPY_BUCKET_MS),
          },
          now,
        );
      } else if (job === 'kv_copy' && this.env.STORAGE_BACKUPS !== undefined) {
        await kvCopyStep(
          {
            kv: this.ctx.storage.kv,
            source: kvDropboxSource(this.dropbox, KV_NAMESPACE),
            bucket: limited('R2', this.env.STORAGE_BACKUPS, COPY_BUCKET_MS),
          },
          now,
        );
      }
    }
    await this.arm(now + CONTINUE_MS);
  }

  /**
   * One bounded run of the object scan, started here when it is only due to repeat; a successful scan sets the
   * namespace totals (quota.ts). A stored next run without its scan is one a reconnect stopped: it only ends.
   */
  private async runScanJob(now: number): Promise<void> {
    const repeats =
      this.ctx.storage.kv.get<number>(SCAN_DUE_KEY) === undefined && storedScan(this.store)?.state !== 'running';
    if (repeats) this.startScanJob(now);
    const next = await runScan(this.store, this.dropbox);
    if (next === null) this.ctx.storage.kv.delete(SCAN_DUE_KEY);
    else this.ctx.storage.kv.put(SCAN_DUE_KEY, next);
    this.quota.reconcile(storedScan(this.store), Date.now(), (write) => {
      this.ctx.storage.transactionSync(write);
    });
  }

  /** Starts the object scan, or answers the running one; a new one is due at once. Synchronous, so it can run inside
   * the op ledger's transaction; the caller arms the Alarm. */
  private startScanJob(now: number): { readonly scan: Scan; readonly started: boolean } {
    return beginScan(
      this.store,
      (scan) => {
        this.quota.scanStarted(scan.id);
        this.ctx.storage.kv.put(SCAN_DUE_KEY, scan.start);
      },
      now,
    );
  }

  // ---- ops-v1 and ops.catalog.v1 (ops.ts): RPC from the Worker's Ops entrypoint ------------------------------------

  /** scan_sizes (T1): the object scan, at most once per UTC day; it joins a scan that is already running. */
  private scanSizes(): OpHost {
    return {
      refusal: (request, startedToday) => {
        if (request.target !== undefined || request.until !== undefined) return 'invalid_argument';
        if (this.store.connection() === null) return 'not_configured';
        return startedToday >= OPERATION_TABLE.scan_sizes.perUtcDay ? 'daily_cap' : null;
      },
      start: (_request, now) => this.startScanJob(now).scan.id,
      progress: (ref, now) => {
        const scan = storedScan(this.store);
        // A reconnect forgets the scan and a newer one replaces it: this run's scan is gone.
        if (scan?.id !== ref) return { state: 'failed', code: 'run_lost' };
        if (scan.state === 'running')
          return now - scan.update >= SCAN_STALE_MS ? { state: 'failed', code: 'scan_stalled' } : { state: 'running' };
        const counters = {
          objects: scan.objects,
          bytes: scan.bytes,
          pages: scan.pages,
          namespaces: scan.namespaces.length,
        };
        return scan.state === 'succeeded'
          ? { state: 'succeeded', counters }
          : { state: 'failed', code: scan.reason.toLowerCase(), counters };
      },
    };
  }

  /** restore_trash's first refusals: T2, Home only, a `<namespace>:<manifest id>` target, no batch running. */
  private manifestRefusal(request: Parameters<OpHost['refusal']>[0]): string | null {
    if (request.via !== 'owner_home') return 'owner_home_only';
    if (parseTarget(request.target) === null || request.until !== undefined) return 'invalid_argument';
    if (this.store.connection() === null) return 'not_configured';
    return this.cleanup.active() === null ? null : 'busy';
  }

  /** restore_trash (T2, on Home only): a batch back from the trash before its grace period ends; it switches the
   * namespace's cleanup off, so nothing retires or purges there until the owner switches it on in the console. */
  private restoreTrash(): OpHost {
    return {
      refusal: (request) => {
        const refused = this.manifestRefusal(request);
        if (refused !== null) return refused;
        const target = parseTarget(request.target);
        const batch = target === null ? null : this.cleanup.batch(target.namespace, target.manifestId);
        if (batch === null) return 'batch_not_found';
        return batch.phase === 'trashed' || batch.phase === 'held' ? null : 'not_in_trash';
      },
      start: (request, now) => {
        const target = parseTarget(request.target);
        const batch = target === null ? null : this.cleanup.batch(target.namespace, target.manifestId);
        if (target === null || batch === null) throw new Error('invalid_input');
        this.quota.setCleanup(target.namespace, false);
        this.cleanup.startRestore(batch, request.runId, now);
        return target.namespace + ':' + target.manifestId + ':' + request.runId;
      },
      progress: (ref) => {
        const [namespace = '', manifestId = '', runId = ''] = ref.split(':');
        return trashRestoreProgress(this.cleanup.batch(namespace, manifestId), runId);
      },
    };
  }

  /** Its own facts for the status, read from its SQLite without a provider call. */
  private statusFacts(): StatusFacts {
    const { kv } = this.ctx.storage;
    const time = (key: string) => {
      const value = this.store.get(key);
      return typeof value === 'number' ? value : 0;
    };
    return {
      restoring: restoreUnfinished(this.ctx.storage),
      backup: backupStatus(this.ctx.storage, this.env.STORAGE_BACKUPS).facts,
      ...(this.env.STORAGE_BACKUPS === undefined ? {} : { job: backupJob.jobReport(this.ctx.storage, Date.now()) }),
      connected: this.store.connection() !== null,
      providerError: this.store.get('provider_error') as ProviderError | null,
      lastSuccess: time('last_success'),
      lastWriteSuccess: time('last_write_success'),
      quota: this.quota.facts(),
      ...(this.drills()
        ? {
            drill: {
              state: drillState(kv),
              apps: this.drillApps(),
              ...(this.env.STORAGE_BACKUPS !== undefined ? { own: ownDrillRecord(kv) } : {}),
            },
          }
        : {}),
      refused: refusedState(kv),
      ...(this.env.VPS_BACKUP_KEY === undefined ? {} : { vps: vpsState(kv) }),
      ...(this.env.KV_BACKUP_KEY === undefined ? {} : { kv: kvState(kv) }),
      ...(this.env.CODE_BACKUP_KEY === undefined ? {} : { code: codeState(kv) }),
      ...(this.copies() ? { vpsCopy: copyState(kv) } : {}),
      ...(this.kvCopies() ? { kvCopy: kvCopyState(kv) } : {}),
      ...(this.plannedNamespaces().size > 0 ? { retention: retentionState(kv) } : {}),
    };
  }

  /**
   * ops-v1 status(), with the fingerprint of the Dropbox grant it holds (VAULT_CREDENTIALS), never the grant.
   */
  async opsStatus(): Promise<wire.OpsStatus> {
    const status = storageStatus(this.env.PUBLIC_HOST ?? null, () => this.statusFacts());
    return withCredentials(
      status,
      await credentialFingerprints(VAULT_CREDENTIALS, {
        dropbox_refresh_token: this.store.connection()?.refreshToken,
      }),
    );
  }

  /**
   * ops.catalog.v1 runOp(input): the ledger records or answers the run; a started scan arms the Alarm. While a restore
   * is unfinished it rejects with `unavailable` and leaves the ledger alone: `op_runs` is a table the restore fills and
   * then counts against the backup's manifest.
   */
  async runOp(input: unknown): Promise<catalog.OpRun> {
    parseRunOpInput(input);
    if (restoreUnfinished(this.ctx.storage)) opsError('unavailable');
    const run = this.runs.run(input, Date.now());
    if (run.state === 'running' || run.state === 'queued') await this.arm(Date.now());
    return run;
  }

  /** ops.catalog.v1 getOpRun(runId): null when this app has no such run; `unavailable` while a restore is unfinished,
   * as runOp, since a read records an ended run's outcome. */
  getOpRun(runId: string): catalog.OpRun | null {
    if (restoreUnfinished(this.ctx.storage)) opsError('unavailable');
    return this.runs.read(runId, Date.now());
  }

  // ---- BackupObjects (backup-objects.ts): RPC from the Worker's entrypoint, the namespace from the caller's props --
  // Each rejects with a Storage reason alone, which crosses RPC as the message: never a provider's text.

  /** A create-only write into `namespace`, counted in its quota total and refused at the quota like an app key's; its
   * metadata as wire JSON text (each of these answers is text, which RPC carries as it is). */
  async backupObjectCreate(
    namespace: string,
    key: unknown,
    sizeBytes: unknown,
    contentHash: unknown,
    body: ReadableStream<Uint8Array>,
  ): Promise<string> {
    try {
      if (restoreUnfinished(this.ctx.storage)) restoreRunning();
      if (typeof key !== 'string' || typeof sizeBytes !== 'number' || typeof contentHash !== 'string') badRequest();
      // A second copy is tier-A data: its namespace starts there, until the owner sets it otherwise.
      this.quota.startTier(namespace, 'a');
      this.quota.refuseWrite(namespace);
      const written = await writeObject({ namespace, access: Client_Access.READ_WRITE }, this.dropbox, {
        key: objectKey(key),
        mode: { '.tag': 'add' },
        length: sizeBytes,
        expectedHash: contentHash,
        body,
      });
      this.quota.add(namespace, written.addedBytes);
      this.writes.wrote(namespace, 1, written.addedBytes, Date.now());
      return await written.response.text();
    } catch (error) {
      await body.cancel().catch(() => undefined);
      this.writeFailed(namespace, error);
      throw reasonOnly(error);
    }
  }

  /** One object's metadata in `namespace`; null when it is absent. */
  async backupObjectStat(namespace: string, key: unknown): Promise<string | null> {
    try {
      if (restoreUnfinished(this.ctx.storage)) restoreRunning();
      if (typeof key !== 'string') badRequest();
      return JSON.stringify(toWire(ObjectMetadataSchema, await statObject(namespace, objectKey(key), this.dropbox)));
    } catch (error) {
      if (error instanceof RpcError && error.reason === 'NOT_FOUND') return null;
      throw reasonOnly(error);
    }
  }

  /** One object's metadata (wire JSON text) and content in `namespace`; null when it is absent. */
  async backupObjectGet(
    namespace: string,
    key: unknown,
  ): Promise<{ metadata: string; body: ReadableStream<Uint8Array> } | null> {
    try {
      if (restoreUnfinished(this.ctx.storage)) restoreRunning();
      if (typeof key !== 'string') badRequest();
      const read = await readObject(namespace, objectKey(key), this.dropbox);
      return { metadata: JSON.stringify(toWire(ObjectMetadataSchema, read.object)), body: read.body };
    } catch (error) {
      if (error instanceof RpcError && error.reason === 'NOT_FOUND') return null;
      throw reasonOnly(error);
    }
  }

  /** One listing page in `namespace`, its continuation bound to it as the list route's is. */
  async backupObjectList(namespace: string, prefix: unknown, cursor: unknown, pageSize: unknown): Promise<string> {
    try {
      if (restoreUnfinished(this.ctx.storage)) restoreRunning();
      if (
        typeof prefix !== 'string' ||
        typeof cursor !== 'string' ||
        typeof pageSize !== 'number' ||
        !Number.isSafeInteger(pageSize) ||
        pageSize < 0
      )
        badRequest();
      return JSON.stringify(
        toWire(
          ListObjectsResponseSchema,
          await listObjects(namespace, { prefix, cursor, pageSize }, this.dropbox, this.cursorSecret),
        ),
      );
    } catch (error) {
      throw reasonOnly(error);
    }
  }

  /**
   * BackupObjects `retire`: the manifest cleanup of a namespace under rolling retention (BACKUP_ROLLING_RETENTION), started
   * by its own app with no approval per run. Its cleanup switch is on while it is listed: the deployment variable is the
   * switch. Every later check, the trash and the grace period are the cleanup's own (cleanup.ts).
   */
  async backupObjectRetire(namespace: string, manifestId: unknown): Promise<string> {
    try {
      if (restoreUnfinished(this.ctx.storage)) restoreRunning();
      if (typeof manifestId !== 'string' || parseTarget(namespace + ':' + manifestId) === null) badRequest();
      // A namespace Storage plans itself takes no app's manifest: its own planner is the only one that retires there.
      if (!this.rollingNamespaces().has(namespace) || this.plannedNamespaces().has(namespace)) {
        throw new Error('RETENTION_NOT_ALLOWED');
      }
      if (this.store.connection() === null) throw new Error('NOT_CONFIGURED');
      if (this.cleanup.paused(namespace)) throw new Error('CLEANUP_PAUSED');
      if (this.cleanup.active() !== null) throw new Error('BUSY');
      if (this.cleanup.batch(namespace, manifestId) !== null) throw new Error('MANIFEST_REUSED');
      const now = Date.now();
      this.quota.setCleanup(namespace, true);
      this.cleanup.start(namespace, manifestId, 'retention', now);
      console.log(JSON.stringify({ cleanup: { retention: namespace } }));
      await this.arm(now);
      return JSON.stringify({ manifest_id: manifestId });
    } catch (error) {
      if (error instanceof Error && /^[A-Z][A-Z_]{0,47}$/.test(error.message)) throw error;
      throw reasonOnly(error);
    }
  }

  // ---- HTTP ------------------------------------------------------------------------------------------------------

  private async restoreBackup(backup: string): Promise<StartedRestore> {
    const started = await startRestore(this.ctx.storage, this.env.STORAGE_BACKUPS, backup, Date.now());
    if (started.ok) await this.ctx.storage.setAlarm(Date.now());
    return started;
  }

  override async fetch(request: Request): Promise<Response> {
    const id = crypto.randomUUID();
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith('/api/storage/v1/')) return await this.machine(request);
      if (restoreUnfinished(this.ctx.storage) && !RESTORE_PATHS.has(url.pathname)) restoreRunning();
      if (url.pathname === '/api/dropbox/callback' && request.method === 'GET') {
        const outcome = await this.dropbox.finishConnect(url.searchParams);
        const location = outcome === 'connected' ? '/' : `/?dropbox=${outcome}#space`;
        return new Response(null, { status: 303, headers: { location } });
      }
      const context: OwnerContext = {
        store: this.store,
        dropbox: this.dropbox,
        quota: this.quota,
        writes: this.writes,
        copies: () => this.copyFacts(),
        redirectUri: url.origin + '/api/dropbox/callback',
        flushUsage: () => {
          this.flushUsage();
        },
        buildSha: this.env.BUILD_SHA ?? 'dev',
        stateSizeBytes: () => this.ctx.storage.sql.databaseSize,
        cleanup: this.cleanup,
        beginScan: async () => {
          const begun = this.startScanJob(Date.now());
          if (begun.started) await this.arm(Date.now());
          return begun.scan;
        },
        backup: { storage: this.ctx.storage, bucket: this.env.STORAGE_BACKUPS },
        restoreBackup: (backup) => this.restoreBackup(backup),
      };
      const result = (await backupApi.handle(request, context, id)) ?? (await ownerApi.handle(request, context, id));
      return result?.response ?? errorResponse(failure(Code.NOT_FOUND, 'NOT_FOUND'), id, request.method === 'HEAD');
    } catch (error) {
      return errorResponse(
        error instanceof WireJsonError ? failure(Code.INVALID_ARGUMENT, 'BAD_REQUEST') : error,
        id,
        request.method === 'HEAD',
      );
    }
  }
}
