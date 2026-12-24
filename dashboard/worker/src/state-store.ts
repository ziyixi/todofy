/**
 * HomeStore: the base of HomeState (state.ts). HomeState is split by layer, each class over the one before:
 * HomeStore (this file: its tables, the objects built over them, and the small reads and writes every step shares),
 * HomeViews (state-views.ts: the digest's conditions and the v2 views), HomeTick (state-tick.ts: the tick's steps and
 * what the queue runs in Home) and HomeState (state.ts: the RPC methods and the Alarm). Only HomeState is the Durable
 * Object the Worker exports, and every RPC method is its own.
 */

import { DurableObject } from 'cloudflare:workers';
import type { StoreHost } from '@ziyixi/backup-kit/store';
import type { BackupStatus } from '@ziyixi/proto/common/backup/v1/backup_wire';
import type { GuardState, SetGuardInput } from '@ziyixi/proto/ops/v1/ops_wire';
import { CANARY_MANUAL_PER_DAY, type AppErrorCode, type OpsApp, type QuotaPlan, type QuotaRow } from './api-types.ts';
import type { DeclaredJob } from './job-overview.ts';
import { CANARY_RECENT_RUNS } from './idl.ts';
import type { CanaryRecord } from './canary.ts';
import { buildSha, publicHost, requestNow } from './config.ts';
import { TICK_STALE_MS } from './digest.ts';
import type { CapabilityReport } from './capability-report.ts';
import { DRILL_OBJECT, homeBackup, homeDrillDue, RESTORE_RUNNING } from './restore.ts';
import { NO_META, NO_STATUS, type MetaDoc, type ProbeDoc, type StatusDoc, type UsageDoc } from './docs.ts';
import type { Env } from './env.ts';
import {
  NO_APPLIED,
  desiredGuard,
  type AppliedGuard,
  type AutoGuard,
  type DesiredGuard,
  type GuardOverrideDoc,
} from './guard.ts';
import { changesView, storedChanges } from './infra-changes.ts';
import { ITEM_SCHEMA, type InboxPolicy } from './items/schema.ts';
import { recordAudit } from './items/audit.ts';
import { PASSKEY_SCHEMA, passkeyConfig, Passkeys, type PasskeyAuditEvent, type PasskeyPurpose } from './passkeys.ts';
import { ItemStore } from './items/store.ts';
import { Guardrails } from './guardrails/gate.ts';
import { withSelftestOps } from './guardrails/selftest.ts';
import type { LedgerRow } from './guardrails/ledger.ts';
import { OpQueue, type HomeOperation, type HomeOperations, type RunOutcome } from './op-queue.ts';
import { GUARD_SCHEMA } from './guardrails/schema.ts';
import { Switches } from './guardrails/switches.ts';
import { RepairWake } from './guardrails/wake.ts';
import type { FixSplits } from './fix-splits.ts';
import { FIX_RUNS_OPEN, OpsCalls, REPORT_PREFIX, type StoredReport } from './ops-calls.ts';
import { OpsHome } from './ops-home.ts';
import { inboxPolicy, POLICY_INVALID, POLICY_MISSING, type PolicyState } from './ops-policy.ts';
import { ATTENTION_SCHEMA, AttentionState, migrateAttentionSequence } from './attention-state.ts';
import { OPS_APPS } from './ops-client.ts';
import type { WebsiteSyncRequestResult } from './api-types.ts';
import { probeStatusDoc, type ProbeTarget } from './probe.ts';
import {
  policySetting,
  signalsSetting,
  splitsSetting,
  type PolicySetting,
  type SignalsSetting,
  type SplitsSetting,
} from './settings.ts';
import { REGISTRY, entryProbe, ownedDoNamespaces } from './registry.ts';
import {
  homeCatalog,
  joinPrivateCatalog,
  type PrivateReleaseUnit,
  type PrivateWorkflowDef,
} from './private-catalog.ts';
import type { RegistryDef } from './registry-types.ts';
import type { DesiredState } from './drift.ts';
import { MINUTE_MS, PAID_BILLING_ANCHOR_DAY, utcDay } from './time.ts';
import { STATUS_SCHEMA, StatusDays } from './status-days.ts';
import { tracedCounters, type SystemMap } from './system-map.ts';
import { headlineOf, USAGE_SCHEMA, UsageStore, type ForecastDoc } from './usage-history.ts';
import { fnv1a } from './views.ts';

/** A day's canary runs at most: the scheduled one, the owner's manual ones and the operations queue's. */
const RUNS_PER_DAY = 1 + 2 * CANARY_MANUAL_PER_DAY;

/** The last run of each UTC day in `runs` (newest first). */
function lastOfDays(runs: readonly CanaryRecord[]): CanaryRecord[] {
  return runs.filter((run, index) => runs.findIndex((other) => other.day === run.day) === index);
}

/** The ops-v1 apps the registry lets the guard drive (`status.guard`): the only ones it lists, overrides or calls. */
export const GUARD_APPS: readonly OpsApp[] = OPS_APPS.filter((app) => {
  const status = REGISTRY.entries.find((entry) => entry.id === app)?.status;
  return status?.type === 'ops_v1' && status.guard;
});

/**
 * canary_runs' canary_id (SCHEMA): a store made from 2026-10-05 until it came back to SCHEMA (2026-12-10) has no such
 * column, the restore drill's scratch among them (its tables outlive a drill), and CREATE TABLE IF NOT EXISTS does not
 * add one. Such a store gets it as the earlier ALTER added it, so every store, and every backup of one, has it and any
 * backup restores into any new store.
 */
export function migrateCanaryId(storage: Pick<DurableObjectStorage, 'sql'>): void {
  const columns = storage.sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('canary_runs')").toArray();
  if (!columns.some((column) => column.name === 'canary_id')) {
    storage.sql.exec("ALTER TABLE canary_runs ADD COLUMN canary_id TEXT NOT NULL DEFAULT 'mail-todofy'");
  }
}

/**
 * Until 2026-10-05 guard_applied had a CHECK listing the ops-v1 apps, and SQLite cannot alter a CHECK, so every new
 * app meant a rebuild. Only OpsApp values are ever written (typed here), so the CHECK went; a store that still has it
 * is rebuilt once more without it, rows kept: new table, copy, drop, rename, in one transaction.
 * Remove after 2026-11-01, when every deployed store has run it (the first start of any later release does).
 */
export function migrateGuardApplied(storage: DurableObjectStorage): void {
  const sql =
    storage.sql
      .exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'guard_applied'")
      .toArray()[0]?.sql ?? '';
  if (!sql.includes('CHECK')) return;
  storage.transactionSync(() => {
    storage.sql.exec(
      `CREATE TABLE guard_applied_v2 (
        app TEXT PRIMARY KEY,
        input TEXT,
        state TEXT,
        last_call_at INTEGER,
        last_error TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0
      )`,
    );
    storage.sql.exec(
      'INSERT INTO guard_applied_v2 (app, input, state, last_call_at, last_error, consecutive_failures) SELECT app, input, state, last_call_at, last_error, consecutive_failures FROM guard_applied',
    );
    storage.sql.exec('DROP TABLE guard_applied');
    storage.sql.exec('ALTER TABLE guard_applied_v2 RENAME TO guard_applied');
  });
}

/** The ops-v1 apps this dashboard calls (OPS_APPS), as a SQL list. */
const OPS_APPS_SQL = OPS_APPS.map((app) => `'${app}'`).join(', ');

/**
 * Deletes what Home keeps per app for an app that has left ops-v1, as nothing reads it again: its guard_applied row,
 * its cached status (`status:<app>`, Home's copy of the app's last answer) and its owner override
 * (`guard_override:<app>`). On a store without such rows it deletes nothing.
 */
export function dropRemovedApps(storage: DurableObjectStorage): void {
  storage.transactionSync(() => {
    storage.sql.exec(`DELETE FROM guard_applied WHERE app NOT IN (${OPS_APPS_SQL})`);
    storage.sql.exec(`DELETE FROM state WHERE key GLOB 'status:*' AND substr(key, 8) NOT IN (${OPS_APPS_SQL})`);
    storage.sql.exec(
      `DELETE FROM state WHERE key GLOB 'guard_override:*' AND substr(key, 16) NOT IN (${OPS_APPS_SQL})`,
    );
  });
}

/** The entries the tick probes (entryProbe: at most one GET each per tick). */
function probeTargets(registry: RegistryDef): readonly (ProbeTarget & { readonly id: string })[] {
  return registry.entries.flatMap((entry) => {
    const probe = entryProbe(entry);
    if (probe === null) return [];
    const { url, expect, content_type, body } = probe;
    return [
      {
        id: entry.id,
        url,
        expect,
        ...(content_type === undefined ? {} : { content_type }),
        ...(body === undefined ? {} : { body }),
      },
    ];
  });
}

/** HomeState's tables, created at every start (the backup copies each one: backup.ts). */
export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS state (
    key TEXT PRIMARY KEY,
    doc TEXT NOT NULL CHECK (length(doc) <= 65536),
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS guard_applied (
    app TEXT PRIMARY KEY,
    input TEXT,
    state TEXT,
    last_call_at INTEGER,
    last_error TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS canary_runs (
    run_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('scheduled', 'manual')),
    day TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('starting', 'delivering', 'consuming', 'done')),
    outcome TEXT CHECK (outcome IN ('ok', 'failed', 'skipped')),
    stage TEXT CHECK (stage IN ('start', 'delivery', 'consumer')),
    code TEXT,
    event_id TEXT,
    created_at INTEGER NOT NULL,
    queued_at INTEGER, delivered_at INTEGER, completed_at INTEGER, finished_at INTEGER,
    deadline_at INTEGER NOT NULL,
    doc TEXT NOT NULL,
    canary_id TEXT NOT NULL DEFAULT 'mail-todofy'
  )`,
  // canary_id is unused (2026-10-05), but every store made before then has it (an ALTER of the v2 views added it
  // last), production's included, and so does each of its backups: a restore needs every column a backup names, so a
  // new store keeps it too, and one made without it gets it at its start (migrateCanaryId; docs/backup.md "Restore
  // drill").
  'CREATE INDEX IF NOT EXISTS canary_runs_by_created ON canary_runs (created_at)',
  'CREATE INDEX IF NOT EXISTS canary_runs_by_day ON canary_runs (day, kind)',
  'CREATE INDEX IF NOT EXISTS canary_runs_by_finished ON canary_runs (finished_at)',
  // The run in progress (at most one) without scanning the 60-day history (rows read by every tick and view).
  "CREATE INDEX IF NOT EXISTS canary_runs_active ON canary_runs (created_at) WHERE phase != 'done'",
  `CREATE TABLE IF NOT EXISTS website_sync_requests (
    request_id TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    answer TEXT NOT NULL CHECK (length(answer) <= 4096)
  )`,
  'CREATE TABLE IF NOT EXISTS item_since (key TEXT PRIMARY KEY, since INTEGER NOT NULL)',
  ATTENTION_SCHEMA,
  ...ITEM_SCHEMA,
  ...GUARD_SCHEMA,
  // The private key of the retired signed operations channel to the VPS: nothing signs with it any more.
  'DROP TABLE IF EXISTS platform_ops_key',
  ...PASSKEY_SCHEMA,
  ...USAGE_SCHEMA,
  ...STATUS_SCHEMA,
];

/** The usage history's key in `state`: the last forecasts and anomalies (usage-history.ts ForecastDoc). */
export const USAGE_FORECAST_KEY = 'usage_forecast';

/**
 * AIP-155: the answers of the owner's mutations by request_id (RunCanary, OverrideGuard, SwitchQuotaPlan), so a repeated request
 * (the UI retries a lost response with the same ID) answers the first response and changes nothing. Kept 24 hours,
 * at most REQUEST_LOG_MAX entries (a few hundred bytes each; SwitchQuotaPlan's is only its plan, and its repeat answers
 * the view as it is then), in one `state` document. Only a success is kept: a refused request changed nothing, so its
 * repeat is decided again. Website dispatch receipts use a separate
 * permanent SQLite row, including uncertain answers, because an expired receipt must never re-dispatch.
 */
export const REQUEST_LOG_KEY = 'request_log';

export const REQUEST_LOG_MAX = 16;

export const REQUEST_LOG_TTL_MS = 24 * 60 * MINUTE_MS;

type RequestMethod =
  | 'run_canary'
  | 'override_guard'
  | 'switch_quota_plan'
  | 'dismiss_attention'
  | 'restore_attention'
  | 'website_sync'
  | 'add_usage_window'
  | 'end_usage_window';

interface RequestLogEntry {
  readonly id: string;
  readonly method: RequestMethod;
  readonly at: number;
  readonly answer: unknown;
  readonly input_key?: string;
}

export interface CanaryRow extends Record<string, SqlStorageValue> {
  run_id: string;
  kind: string;
  day: string;
  phase: string;
  outcome: string | null;
  stage: string | null;
  code: string | null;
  event_id: string | null;
  created_at: number;
  queued_at: number | null;
  delivered_at: number | null;
  completed_at: number | null;
  finished_at: number | null;
  deadline_at: number;
  doc: string;
}

interface AppliedRow extends Record<string, SqlStorageValue> {
  app: string;
  input: string | null;
  state: string | null;
  last_call_at: number | null;
  last_error: string | null;
  consecutive_failures: number;
}

export abstract class HomeStore extends DurableObject<Env> {
  private chain: Promise<unknown> = Promise.resolve();

  /** Rows read by the current v2 view build (SqlStorageCursor.rowsRead). */
  protected rowsRead = 0;

  /** While a view is built: documents already read (each key once per build). */
  protected readCache: Map<string, unknown> | null = null;

  /**
   * While a tick runs (holdingDocs): the documents it already read. It reads the same ones many times over (every app's
   * status, the guard), and each read was a query and a parse. Every write through putDoc or deleteDoc drops its own,
   * so a read after a write is a new one. A document read is shared: change a copy, never the document.
   */
  private heldDocs: Map<string, unknown> | null = null;

  protected readonly attentionState: AttentionState;

  /** The incident inbox (items/store.ts); no view reads it. */
  protected readonly inbox: ItemStore;

  /** What the digest reads of the guardrails' switches and incidents (guardrails/conditions.ts). */
  protected readonly guardSwitches: Switches;

  /** The daily backup, its second copy and its check, and the restore of an empty store (restore.ts): the Alarm's steps. */
  protected readonly backup: StoreHost;

  /** The operation queue the Alarm runs (op-queue.ts), with its ledger. */
  protected readonly queue: OpQueue;

  /** OpsAgentApi's and OpsReportApi's calls (ops-calls.ts) on the guardrails, the only writer of the inbox through them. */
  protected readonly calls: OpsCalls;

  /** The ops policy in force, null before the first serialized call (loadPolicy). */
  protected policyState: PolicyState | null = null;

  private policyBounds: InboxPolicy | null = null;

  /** The pushed policy (settings.ts). */
  protected readonly policySetting: PolicySetting;

  /** The pushed splits of the private apps' directories (settings.ts), for the scope of a private item's fix. */
  protected readonly splitsSetting: SplitsSetting;

  /** The pushed cards of the private apps' errors (settings.ts). */
  protected readonly signalsSetting: SignalsSetting;

  /** The splits in force, none before the first serialized call (loadPolicy). */
  private fixSplits: FixSplits = {};

  /** The private registration's size (catalog-size.ts). */
  protected readonly privateBytes: number;

  /** The owner's passkeys (passkeys.ts): the registration window and the host are the deployment's, fixed per instance. */
  protected readonly passkeys: Passkeys;

  /** The guardrails Home's pages and OpsAgentApi's calls share; the passkeys ask them whether a purpose can act now. */
  protected readonly guardrails: Guardrails;

  /** The wakes of the repair run (guardrails/wake.ts), sent from the Alarm. */
  protected readonly wake: RepairWake;

  /** Home's pages of the inbox (ops-home.ts), on the same guardrails as OpsAgentApi's calls. */
  protected readonly home: OpsHome;

  /** The usage history's tables (usage-history.ts). */
  protected readonly usageHistory: UsageStore;

  /** The status history's table (status-days.ts). */
  protected readonly statusDays: StatusDays;

  /** The registry, from the first serialized call on with the private apps' cards (loadPolicy). */
  protected registry: RegistryDef;

  protected readonly desired: DesiredState;

  /** The capability reports Home watches: the public apps' and the private registration's. */
  protected readonly capabilities: readonly CapabilityReport[];

  /** Every declared scheduled job: the public apps' and the private registration's. */
  protected readonly jobs: readonly DeclaredJob[];

  /** Salted private release unit IDs to catalogue entry IDs (private-catalog.ts). */
  protected readonly releaseUnits: readonly PrivateReleaseUnit[];

  /** Salted private workflow IDs to declared workflow metadata (private-catalog.ts). */
  protected readonly privateWorkflows: readonly PrivateWorkflowDef[];

  /** The system map 总览 draws (system-map.ts). */
  protected readonly map: SystemMap;

  protected readonly desiredHash: string;

  protected readonly probed: readonly (ProbeTarget & { readonly id: string })[];

  protected readonly ownedDo: ReadonlyMap<string, string>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const catalog = homeCatalog(joinPrivateCatalog(env));
    this.registry = catalog.registry;
    this.policySetting = policySetting(env.DB, ctx.storage.kv, catalog.registry);
    this.splitsSetting = splitsSetting(env.DB, ctx.storage.kv);
    this.signalsSetting = signalsSetting(env.DB, ctx.storage.kv, catalog.registry);
    this.privateBytes = catalog.privateBytes;
    this.desired = catalog.desired;
    this.capabilities = catalog.capabilities;
    this.jobs = catalog.jobs;
    this.releaseUnits = catalog.releaseUnits;
    this.privateWorkflows = catalog.privateWorkflows;
    this.map = catalog.map;
    this.desiredHash = fnv1a(JSON.stringify(this.desired));
    this.probed = probeTargets(this.registry);
    this.ownedDo = ownedDoNamespaces(this.registry);
    const readRows = <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) =>
      this.rows<T>(query, ...bindings);
    const docs = {
      doc: (key: string) => this.doc<unknown>(key),
      putDoc: (key: string, value: unknown, now: number) => {
        this.putDoc(key, value, now);
      },
    };
    this.attentionState = new AttentionState(ctx.storage, readRows);
    this.inbox = new ItemStore(ctx.storage, readRows, () => this.policyBounds);
    this.guardSwitches = new Switches(docs);
    this.backup = homeBackup(ctx.storage, this.env);
    this.queue = new OpQueue({
      storage: ctx.storage,
      readRows,
      registry: this.registry,
      env,
      inbox: this.inbox,
      status: (app) => this.statusDoc(app).status,
      home: this.homeOperations(),
      policy: () => this.policyState ?? POLICY_MISSING,
      switches: this.guardSwitches,
    });
    // The passkeys' registrations, removals and proofs go to the inbox's audit (codes and labels only), as Home's writes.
    this.passkeys = new Passkeys(ctx.storage, passkeyConfig(publicHost(env), env), {
      audit: (event: PasskeyAuditEvent, now: number) => {
        recordAudit(ctx.storage.sql, {
          at: now,
          ref: { via: 'home', request_id: `pk-${crypto.randomUUID()}` },
          item: event.item,
          op: event.op,
          params: event.params,
          result: 'ok',
          verify: null,
        });
      },
      actionable: (purpose, now) => this.purposeOpen(purpose, now),
    });
    // The self-test item's synthetic operations are declared to the guardrails only (guardrails/selftest.ts); Home's
    // pages spend the owner's passkey proofs through them.
    const guarded = withSelftestOps(this.registry);
    this.wake = new RepairWake({
      storage: ctx.storage,
      docs,
      policy: () => this.policyState ?? POLICY_MISSING,
      token: env.REPAIR_WAKE_TOKEN,
      waiting: (now) => this.guardrails.repairsWaiting(now),
    });
    const guardrails = new Guardrails({
      storage: ctx.storage,
      readRows,
      docs,
      inbox: this.inbox,
      policy: () => this.policyState ?? POLICY_MISSING,
      registry: guarded,
      fixRoots: catalog.fixRoots,
      fixSplits: () => this.fixSplits,
      proofs: this.passkeys,
      fixGrantKey: env.OPS_FIX_GRANT_KEY,
      wake: this.wake,
      mergedScopeEnv: env,
    });
    this.guardrails = guardrails;
    const lastTickAt = (): number | null => (this.doc<MetaDoc>('meta') ?? NO_META).last_tick_at;
    this.usageHistory = new UsageStore(ctx.storage.sql, readRows, this.registry);
    this.statusDays = new StatusDays(ctx.storage.sql, readRows, tracedCounters(this.map));
    this.home = new OpsHome({
      guardrails,
      registry: guarded,
      inbox: this.inbox,
      readRows,
      policy: () => this.policyState ?? POLICY_MISSING,
      lastTickAt,
    });
    this.calls = new OpsCalls({
      guardrails,
      inbox: this.inbox,
      readRows,
      switches: this.guardSwitches,
      policy: () => this.policyState ?? POLICY_MISSING,
      lastTickAt,
      tickStaleMs: TICK_STALE_MS,
      report: (app) => this.doc<StoredReport>(`${REPORT_PREFIX}${app}`),
      putReport: (app, report, now) => {
        this.putDoc(`${REPORT_PREFIX}${app}`, report, now);
      },
      fixRunsOpen: FIX_RUNS_OPEN,
      usageHeadline: (now) => headlineOf(this.todaysForecast(now)?.forecasts ?? []),
      infraChanges: (since, now) => changesView(storedChanges(this.doc<unknown>('infra_changes')), since, now),
    });
    void ctx.blockConcurrencyWhile(() => {
      for (const statement of SCHEMA) ctx.storage.sql.exec(statement);
      migrateAttentionSequence(ctx.storage);
      migrateCanaryId(ctx.storage);
      migrateGuardApplied(ctx.storage);
      dropRemovedApps(ctx.storage);
      // The one global override of releases before 2026-10-04 becomes each guarded app's own. Kept because
      // production DO state cannot be read to prove no such document is left; nothing writes one any more.
      const legacy = this.doc<GuardOverrideDoc>('guard_override');
      if (legacy !== null) {
        for (const app of GUARD_APPS) this.putDoc(`guard_override:${app}`, legacy, Date.now());
        this.deleteDoc('guard_override');
      }
      return Promise.resolve();
    });
  }

  /**
   * Whether the action `purpose` names could take the owner's passkey proof now (the passkeys ask before they issue a
   * challenge, passkeys.ts PasskeyHooks): an app's shed clearable by the guard override; a quota plan (always); the
   * guardrails' purposes as they judge them (gate.ts purposeOpen).
   */
  private purposeOpen(purpose: PasskeyPurpose, now: number): boolean {
    switch (purpose.kind) {
      case 'guard_clear': {
        const app = GUARD_APPS.find((entry) => entry === purpose.app);
        return app !== undefined && this.canGuard(app) && this.statusDoc(app).status !== null;
      }
      default:
        return this.guardrails.purposeOpen(purpose, now);
    }
  }

  /** Website receipts persist across all retries; other mutation answers expire after 24 h. */
  protected replay(requestId: string | null, method: RequestMethod, now: number, inputKey?: string): unknown {
    if (requestId === null) return null;
    const website = this.ctx.storage.sql
      .exec<{ answer: string }>('SELECT answer FROM website_sync_requests WHERE request_id = ?', requestId)
      .toArray()[0];
    if (website !== undefined)
      return method === 'website_sync' ? (JSON.parse(website.answer) as WebsiteSyncRequestResult) : 'reused';
    const entry = (this.doc<{ entries: RequestLogEntry[] }>(REQUEST_LOG_KEY)?.entries ?? []).find(
      (e) => e.id === requestId && now - e.at < REQUEST_LOG_TTL_MS,
    );
    if (entry === undefined) return null;
    return entry.method === method && (inputKey === undefined || entry.input_key === inputKey)
      ? entry.answer
      : 'reused';
  }

  /** Keeps a success's answer under its request_id: the newest REQUEST_LOG_MAX of the last 24 hours. */
  protected remember(
    requestId: string | null,
    method: RequestMethod,
    answer: unknown,
    now: number,
    inputKey?: string,
  ): void {
    if (requestId === null) return;
    if (method === 'website_sync') {
      // Website receipts cannot be evicted by the ordinary mutation log's sixteen-entry bound.
      this.ctx.storage.sql.exec(
        'INSERT INTO website_sync_requests (request_id, at, answer) VALUES (?, ?, ?) ON CONFLICT (request_id) DO UPDATE SET answer = excluded.answer',
        requestId,
        now,
        JSON.stringify(answer),
      );
      return;
    }
    const kept = (this.doc<{ entries: RequestLogEntry[] }>(REQUEST_LOG_KEY)?.entries ?? []).filter(
      (e) => e.id !== requestId && now - e.at < REQUEST_LOG_TTL_MS,
    );
    this.putDoc(
      REQUEST_LOG_KEY,
      {
        entries: [
          { id: requestId, method, at: now, answer, ...(inputKey === undefined ? {} : { input_key: inputKey }) },
          ...kept,
        ].slice(0, REQUEST_LOG_MAX),
      },
      now,
    );
  }

  /** Whether this is the drill's scratch object, not Home's own. */
  protected isDrillScratch(): boolean {
    return this.ctx.id.equals(this.env.HOME.idFromName(DRILL_OBJECT));
  }

  protected onlyDrillScratch(): void {
    if (!this.isDrillScratch()) throw new Error('not_drill_scratch');
  }

  /** When the main object's next drill call is due (restore.ts homeDrillDue): Infinity before its first backup. */
  protected drillDue(now: number): number {
    return homeDrillDue(this.ctx.storage, this.env.BACKUPS, now, buildSha(this.env));
  }

  /**
   * Whether this store waits for its backup (restore.ts): it is being restored, it is not known yet whether it has to be,
   * or it is empty and Storage has no Dropbox to look in (for a week at most). A row of the next round, or of an owner who
   * looks at an empty Home, would keep the old ones from coming back.
   */
  protected waitsForBackup(): boolean {
    return this.backup.expecting(requestNow(this.env) ?? Date.now());
  }

  /** While the store waits, every call but the backup's own is refused; api.ts answers RESTORE_RUNNING. */
  protected refuseWhileRestoring(): void {
    if (this.waitsForBackup()) throw new Error(RESTORE_RUNNING);
  }

  /** Home's own backup for the backup overview: GetBackupStatus's answer at `now` without the last restore. */
  protected ownBackup(now: number): BackupStatus {
    const { restore: _, ...backup } = this.backup.status(now);
    return backup;
  }

  // ---- what the queue runs in HomeState (op-queue.ts) ---------------------------------------------------------

  /** Home's own operations and ops-v1's guard as the queue runs them, each through Home's existing code path. */
  private homeOperations(): HomeOperations {
    return {
      start: (op, run, now) => this.startOperation(op, run, now),
      resume: (op, run, now) => this.resumeOperation(op, run, now),
      shed: (run, now) => this.shedRun(run, now),
      unshed: (_run, of, now) => this.unshedRun(of, now),
    };
  }

  protected abstract startOperation(op: HomeOperation, run: LedgerRow, now: number): Promise<RunOutcome>;
  protected abstract resumeOperation(op: HomeOperation, run: LedgerRow, now: number): Promise<RunOutcome>;
  protected abstract shedRun(run: LedgerRow, now: number): Promise<RunOutcome>;
  protected abstract unshedRun(of: LedgerRow | null, now: number): Promise<RunOutcome>;

  /**
   * Whether the guard lists `app`: registered for it and not known to lack the capability (an app not polled yet is
   * listed). Every guard listing uses this, so what the owner sees is what the guard acts on.
   */
  protected canGuard(app: OpsApp): boolean {
    return GUARD_APPS.includes(app) && this.statusDoc(app).status?.capabilities.includes('guard') !== false;
  }

  /** Aggregate only the actual per-service targets; normal owner overrides can suppress every shed. */
  protected summaryDesired(now: number): DesiredGuard {
    const targets = GUARD_APPS.filter((app) => this.canGuard(app)).map((app) => this.currentDesired(now, app));
    return (
      targets.find((target) => target.level === 'shed' && target.source === 'auto') ??
      targets.find((target) => target.level === 'shed') ?? { ...this.autoDesired(now), level: 'normal', until: null }
    );
  }

  /** The automatic rule's target alone, before any app's owner override. */
  protected autoDesired(now: number): DesiredGuard {
    return desiredGuard(now, this.doc<AutoGuard>('guard'), null);
  }

  /** One app's target: its owner override while that holds, else the automatic rule. */
  protected currentDesired(now: number, app: OpsApp): DesiredGuard {
    return desiredGuard(now, this.doc<AutoGuard>('guard'), this.doc<GuardOverrideDoc>(`guard_override:${app}`));
  }

  protected activePlan(): QuotaPlan {
    return (this.doc<MetaDoc>('meta') ?? NO_META).quota_plan ?? 'free';
  }

  protected billingAnchorDay(): number {
    return (this.doc<MetaDoc>('meta') ?? NO_META).billing_anchor_day ?? PAID_BILLING_ANCHOR_DAY;
  }

  protected activeRows(usage: UsageDoc): QuotaRow[] {
    return this.activePlan() === 'paid' && usage.paid_rows !== undefined ? usage.paid_rows : usage.rows;
  }

  protected activeUsage(usage: UsageDoc): UsageDoc {
    const rows = this.activeRows(usage);
    return rows === usage.rows ? usage : { ...usage, rows };
  }

  /** The judgements computed today, or null (none since the UTC day began: a tick computes them first). */
  protected todaysForecast(now: number): ForecastDoc | null {
    const doc = this.doc<ForecastDoc>(USAGE_FORECAST_KEY);
    return doc !== null && doc.day === utcDay(now) ? doc : null;
  }

  protected bumpRev(now: number): void {
    const meta = this.doc<MetaDoc>('meta') ?? NO_META;
    this.putDoc('meta', { ...meta, rev: (meta.rev ?? 0) + 1 }, now);
  }

  /** Every app status Home keeps, by entry id: each ops_v1 app's, and each `body: 'ops_v1'` probe's (probedStatuses). */
  protected statusDocs(): Record<string, StatusDoc> {
    return { ...this.probedStatuses(), ...Object.fromEntries(OPS_APPS.map((app) => [app, this.statusDoc(app)])) };
  }

  /** The statuses read from probe answers (`body: 'ops_v1'`, an app Home cannot bind), by entry id. */
  protected probedStatuses(): Record<string, StatusDoc> {
    return Object.fromEntries(
      this.probed.flatMap((probe) =>
        probe.body === 'ops_v1' ? [[probe.id, probeStatusDoc(this.doc<ProbeDoc>(`probe:${probe.id}`))] as const] : [],
      ),
    );
  }

  // ---- storage ----------------------------------------------------------------------------------

  /** Runs `fn` after every earlier serialized call (service calls await, so input gates alone would interleave). */
  protected serialize<T>(fn: () => T | Promise<T>): Promise<T> {
    const step = async (): Promise<T> => {
      await this.loadPolicy();
      return fn();
    };
    const run = this.chain.then(step, step);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** `serialize`, with each document read once until it is written (`heldDocs`). */
  protected holdingDocs<T>(fn: () => Promise<T>): Promise<T> {
    return this.serialize(async () => {
      this.heldDocs = new Map();
      try {
        return await fn();
      } finally {
        this.heldDocs = null;
      }
    });
  }

  /**
   * The pushed settings, before a serialized call: the ops policy's version in force (settings.ts), none only when none
   * was ever accepted, the private apps' splits and their cards.
   */
  private async loadPolicy(): Promise<void> {
    const [policy, splits, registry] = await Promise.all([
      this.policySetting.current(),
      this.splitsSetting.current(),
      this.signalsSetting.current(),
    ]);
    this.fixSplits = splits ?? {};
    this.registry = registry ?? this.registry;
    const state = policy ?? (this.policySetting.refusal ? POLICY_INVALID : POLICY_MISSING);
    if (state === this.policyState) return;
    this.policyState = state;
    this.policyBounds = inboxPolicy(state);
  }

  // The caller names the stored document's type (every key has one writer in this class).
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  protected doc<T>(key: string): T | null {
    const read = this.readCache ?? this.heldDocs;
    if (read?.has(key) === true) return read.get(key) as T | null;
    const row = this.rows<{ doc: string }>('SELECT doc FROM state WHERE key = ?', key)[0];
    const value = row === undefined ? null : (JSON.parse(row.doc) as T);
    read?.set(key, value);
    return value;
  }

  /** A query's rows, counted in `rowsRead` (the v2 views' read budget). */
  protected rows<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]): T[] {
    const cursor = this.ctx.storage.sql.exec<T>(query, ...bindings);
    const rows = cursor.toArray();
    this.rowsRead += cursor.rowsRead;
    return rows;
  }

  /** The newest CANARY_RECENT_RUNS runs, of any day (once per view build). */
  protected recentRuns(): CanaryRecord[] {
    const cached = this.readCache?.get('#recent_runs') as CanaryRecord[] | undefined;
    if (cached !== undefined) return cached;
    const runs = this.rows<CanaryRow>(
      'SELECT * FROM canary_runs ORDER BY created_at DESC LIMIT ?',
      CANARY_RECENT_RUNS,
    ).map(fromRow);
    this.readCache?.set('#recent_runs', runs);
    return runs;
  }

  /**
   * Each UTC day's last run, newest first, for the newest CANARY_RECENT_RUNS days that had one (the views' strip).
   * A run a day needs no row beyond recentRuns(); days with several are made up for by older rows.
   */
  protected recentDays(): CanaryRecord[] {
    const newest = this.recentRuns();
    const days = lastOfDays(newest);
    const oldest = newest.at(-1);
    const missing = CANARY_RECENT_RUNS - days.length;
    if (oldest === undefined || newest.length < CANARY_RECENT_RUNS || missing === 0) return days;
    const older = this.rows<CanaryRow>(
      'SELECT * FROM canary_runs WHERE created_at < ? ORDER BY created_at DESC LIMIT ?',
      oldest.created_at,
      missing * RUNS_PER_DAY,
    ).map(fromRow);
    return lastOfDays([...newest, ...older]).slice(0, CANARY_RECENT_RUNS);
  }

  protected putDoc(key: string, value: unknown, now: number): void {
    this.heldDocs?.delete(key);
    this.ctx.storage.sql.exec(
      'INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at',
      key,
      JSON.stringify(value),
      now,
    );
  }

  protected deleteDoc(key: string): void {
    this.heldDocs?.delete(key);
    this.ctx.storage.sql.exec('DELETE FROM state WHERE key = ?', key);
  }

  protected statusDoc(app: OpsApp): StatusDoc {
    return this.doc<StatusDoc>(`status:${app}`) ?? NO_STATUS;
  }

  protected applied(app: OpsApp): AppliedGuard {
    const row = this.rows<AppliedRow>('SELECT * FROM guard_applied WHERE app = ?', app)[0];
    if (row === undefined) return NO_APPLIED;
    return {
      input: row.input === null ? null : (JSON.parse(row.input) as SetGuardInput),
      state: row.state === null ? null : (JSON.parse(row.state) as GuardState),
      last_call_at: row.last_call_at,
      last_error: row.last_error as AppErrorCode | null,
      consecutive_failures: row.consecutive_failures,
    };
  }

  protected saveApplied(app: OpsApp, applied: AppliedGuard): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO guard_applied (app, input, state, last_call_at, last_error, consecutive_failures) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(app) DO UPDATE SET input = excluded.input, state = excluded.state, last_call_at = excluded.last_call_at,
         last_error = excluded.last_error, consecutive_failures = excluded.consecutive_failures`,
      app,
      applied.input === null ? null : JSON.stringify(applied.input),
      applied.state === null ? null : JSON.stringify(applied.state),
      applied.last_call_at,
      applied.last_error,
      applied.consecutive_failures,
    );
  }

  protected activeRun(): CanaryRecord | null {
    const row = this.rows<CanaryRow>(
      "SELECT * FROM canary_runs WHERE phase != 'done' ORDER BY created_at DESC LIMIT 1",
    )[0];
    return row === undefined ? null : fromRow(row);
  }

  protected latestFinished(): CanaryRecord | null {
    const row = this.ctx.storage.sql
      .exec<CanaryRow>('SELECT * FROM canary_runs WHERE finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1')
      .toArray()[0];
    return row === undefined ? null : fromRow(row);
  }

  /** The owner's manual runs of `day` (RunCanary): the queue's own canaries are counted apart (queueCanaries). */
  protected manualCount(day: string): number {
    const row = this.rows<{ n: number }>(
      `SELECT count(*) AS n FROM canary_runs WHERE day = ? AND kind = 'manual' AND run_id NOT GLOB '${QUEUE_CANARY_PREFIX}*'`,
      day,
    )[0];
    return row?.n ?? 0;
  }

  /** The queue's canary runs of `day` (`canary_run`). */
  protected queueCanaries(day: string): number {
    const row = this.rows<{ n: number }>(
      `SELECT count(*) AS n FROM canary_runs WHERE day = ? AND kind = 'manual' AND run_id GLOB '${QUEUE_CANARY_PREFIX}*'`,
      day,
    )[0];
    return row?.n ?? 0;
  }

  protected scheduledExists(day: string): boolean {
    return this.rows("SELECT 1 AS found FROM canary_runs WHERE day = ? AND kind = 'scheduled' LIMIT 1", day).length > 0;
  }

  protected runExists(runId: string): boolean {
    return this.ctx.storage.sql.exec('SELECT 1 FROM canary_runs WHERE run_id = ?', runId).toArray().length > 0;
  }

  protected saveRun(run: CanaryRecord): void {
    const doc = {
      delivery: run.delivery,
      consumer: run.consumer,
      polls: run.polls,
      start_wait: run.start_wait,
      start_code: run.start_code,
      last_call_error: run.last_call_error,
    };
    this.ctx.storage.sql.exec(
      `INSERT INTO canary_runs (run_id, kind, day, phase, outcome, stage, code, event_id, created_at, queued_at,
         delivered_at, completed_at, finished_at, deadline_at, doc)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET phase = excluded.phase, outcome = excluded.outcome, stage = excluded.stage,
         code = excluded.code, event_id = excluded.event_id, queued_at = excluded.queued_at,
         delivered_at = excluded.delivered_at, completed_at = excluded.completed_at, finished_at = excluded.finished_at,
         deadline_at = excluded.deadline_at, doc = excluded.doc`,
      run.run_id,
      run.kind,
      run.day,
      run.phase,
      run.outcome,
      run.stage,
      run.code,
      run.event_id,
      run.created_at,
      run.queued_at,
      run.delivered_at,
      run.completed_at,
      run.finished_at,
      run.deadline_at,
      JSON.stringify(doc),
    );
  }

  /** Keeps item_since to the active keys: new keys start now, inactive ones are forgotten. */
  protected syncSince(keys: readonly string[], now: number): Map<string, number> {
    const active = new Set(keys);
    const stored = this.ctx.storage.sql
      .exec<{ key: string; since: number }>('SELECT key, since FROM item_since')
      .toArray();
    const map = new Map<string, number>();
    for (const row of stored) {
      if (active.has(row.key)) map.set(row.key, row.since);
      else this.ctx.storage.sql.exec('DELETE FROM item_since WHERE key = ?', row.key);
    }
    for (const key of active) {
      if (map.has(key)) continue;
      this.ctx.storage.sql.exec('INSERT INTO item_since (key, since) VALUES (?, ?)', key, now);
      map.set(key, now);
    }
    return map;
  }
}

/** The guardrails' run ids (guardrails/tokens.ts newId): `op-` and a UUID, ops.catalog.v1's OpRunId and the website relay's request id. */
export const QUEUE_RUN_PREFIX = 'op-';

/** The canary run of a queue run: `canary-op-<uuid>`, within ops-v1's RunId. */
const QUEUE_CANARY_PREFIX = `canary-${QUEUE_RUN_PREFIX}`;

export function fromRow(row: CanaryRow): CanaryRecord {
  const doc = JSON.parse(row.doc) as Pick<
    CanaryRecord,
    'delivery' | 'consumer' | 'polls' | 'start_wait' | 'start_code' | 'last_call_error'
  >;
  return {
    run_id: row.run_id,
    kind: row.kind as CanaryRecord['kind'],
    day: row.day,
    phase: row.phase as CanaryRecord['phase'],
    outcome: row.outcome as CanaryRecord['outcome'],
    stage: row.stage as CanaryRecord['stage'],
    code: row.code,
    event_id: row.event_id,
    created_at: row.created_at,
    queued_at: row.queued_at,
    delivered_at: row.delivered_at,
    completed_at: row.completed_at,
    finished_at: row.finished_at,
    deadline_at: row.deadline_at,
    ...doc,
  };
}
