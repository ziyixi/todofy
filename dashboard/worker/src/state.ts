/**
 * HomeState: the one SQLite-backed Durable Object ("home-v1") that does all real work
 * (docs/design.md §3–§5, docs/design-v2.md §4–§6): status polling, the public_http probes, the GraphQL usage
 * query and Worker discovery, guard, canary, digest, and the v2 views assembled from its tables. The
 * fetch and scheduled handlers only call these RPC methods. Its Alarm backs its tables up, copies the newest backup
 * into Dropbox and restores them (docs/backup.md), and runs the operation queue (op-queue.ts): the runs the guardrails
 * accepted, Home's own operations among them (homeOperations). The incident inbox (items/) is projected from the
 * digest's conditions in the same steps. The ops agent's and the owner's calls through OpsAgentApi, and a reserved
 * private app's report through OpsReportApi, reach the guardrails (guardrails/gate.ts) through opsCall and opsReport
 * (ops-calls.ts). It keeps the owner's passkeys (passkeys.ts), which a backup leaves out, and the usage history
 * (usage-history.ts): each quota line's UTC days, the windows of expected usage, and the anomalies and exhaustion
 * forecasts judged on them.
 *
 * Bounds: every tick makes at most outboundPerTick() outbound calls (registry.ts; within MAX_OUTBOUND_PER_TICK) and
 * writes a few dozen rows, and never runs the queue; an Alarm makes at most queueOutboundPerAlarm() calls (op-queue.ts;
 * within MAX_OUTBOUND_PER_ALARM) or one backup, verification, second-copy or restore step; a v2 view reads at most
 * viewRowsRead(view) rows (registry.ts; tested in workerd).
 */
import { DurableObject } from 'cloudflare:workers';
import type { CopyFacts } from '@ziyixi/backup-copy';
import type { GuardLevel, GuardState, OpsReportItem, OpsStatus, SetGuardInput } from '@ziyixi/proto/ops/v1/ops_wire';
import { OPS_LIMITS } from '../../../contracts/ops-v1/ops-v1.ts';
import {
  CANARY_MANUAL_PER_DAY,
  GUARD_CLEAR_PERCENT,
  GUARD_SHED_PERCENT,
  REFRESH_MIN_INTERVAL_SECONDS,
  type AppErrorCode,
  type CanaryRun,
  type CloudflareView,
  type OpsApp,
  type CanaryState,
  type Digest,
  type GuardAppView,
  type GuardView,
  type QuotaPlan,
  type QuotaRow,
  type Usage,
} from './api-types.ts';
import {
  CLOUDFLARE_REFRESH_MIN_SECONDS,
  PROBE_MIN_INTERVAL_SECONDS,
  type ShellFields,
  type ViewId,
} from './api-types.ts';
import { CANARY_RECENT_RUNS } from './idl.ts';
import {
  CANARY_RETENTION_MS,
  applyDeadline,
  applyDelivery,
  applyResult,
  applyStart,
  finish,
  holdWhenDisabled,
  manualRunId,
  newRun,
  nextScheduledAt,
  runView,
  scheduledRunId,
  startPrecondition,
  waitForStatus,
  type CanaryRecord,
} from './canary.ts';
import { analyticsConfigured, buildSha, canaryEnabled, canaryHour, publicHost } from './config.ts';
import {
  candidates,
  configurationDrift,
  finalizeItems,
  itemKey,
  STATUS_SIGNAL_MAX_AGE_MS,
  TICK_STALE_MS,
  type Candidate,
} from './digest.ts';
import { nextWatch, storedWatch, type CapabilityReport, type CapabilityWatch } from './capability-report.ts';
import { backupStatus, CONTINUE_MS, runBackup } from './backup.ts';
import { backupVerifyOutcome, runVerify, startBackupVerify, verifyDue } from './backup-verify.ts';
import { runSecondCopy, secondCopyDue, secondCopyFacts } from './second-copy.ts';
import { backupOverview } from './backup-overview.ts';
import {
  backupStatusView,
  DRILL_OBJECT,
  drillRecord,
  drillTick,
  homeDrillDue,
  RESTORE_RUNNING,
  restoreDue,
  restoreState,
  restoreStep,
  restoreUnfinished,
  startHomeDrill,
  startRestore,
  type RestoreRefusal,
  type RestoreState,
} from './restore.ts';
import type { BackupStatus } from '@ziyixi/proto/common/backup/v1/backup_wire';
import type { BackupOverview } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import {
  NO_DIGEST,
  NO_META,
  NO_STATUS,
  NO_USAGE,
  type DigestDoc,
  type MetaDoc,
  type ProbeDoc,
  type StatusDoc,
  type UsageDoc,
} from './docs.ts';
import type { Env } from './env.ts';
import {
  NO_APPLIED,
  activeOverride,
  desiredGuard,
  evaluateAuto,
  guardInput,
  needsApply,
  ownerOverride,
  settled,
  usageFresh,
  type AppliedGuard,
  type AutoGuard,
  type DesiredGuard,
  type GuardOverrideDoc,
} from './guard.ts';
import { mergeScripts, workerRows, withBreakdownResources, withLiveInventory, type CfScriptsDoc } from './discovery.ts';
import {
  advanceRun,
  attemptsExhausted,
  completedDoc,
  configurationFindings,
  driftPlan,
  driftView,
  failedDoc,
  newDriftRun,
  runComplete,
  runTooLarge,
  storedDrift,
  storedRun,
  totalFindings,
  type DriftDoc,
  type DriftRunDoc,
} from './drift.ts';
import { attentionView, freshStatus, targetOf, type EvalInput } from './evaluate.ts';
import { ACTIONS_CODES, actionsResolved, pollActions, storedActions } from './github-actions.ts';
import { changesView, pollChanges, storedChanges } from './infra-changes.ts';
import { isSecurityCode } from './items/brief.ts';
import { observedConditions, projectItems, type InboxCondition } from './items/project.ts';
import { ITEM_SCHEMA, type InboxPolicy, type Item, type Via } from './items/schema.ts';
import { recordAudit } from './items/audit.ts';
import {
  hashProof,
  PASSKEY_SCHEMA,
  passkeyConfig,
  Passkeys,
  type AssertionInput,
  type CreationOptions,
  type PasskeyAuditEvent,
  type PasskeyOutcome,
  type PasskeyPurpose,
  type PasskeyRefusal,
  type PasskeyStatusView,
  type PasskeyView,
  type ProofCheck,
  type ProofRefusal,
  type ProofView,
  type RegistrationInput,
  type RequestOptions,
} from './passkeys.ts';
import { ItemStore } from './items/store.ts';
import { GUARD_CODES, guardConditions, pruneGuardrails } from './guardrails/conditions.ts';
import { VERIFY_DUE_CODE, verifyDueConditions } from './verify-due.ts';
import { RENEWAL_CODE, renewalConditions } from './connection-renewal.ts';
import { homeCredentials, vaultCopy, type ReportedCredential } from './vault-copy.ts';
import { Guardrails } from './guardrails/gate.ts';
import { withSelftest, withSelftestOps } from './guardrails/selftest.ts';
import type { LedgerRow } from './guardrails/ledger.ts';
import { HOME_OPERATIONS, OpQueue, type HomeOperation, type HomeOperations, type RunOutcome } from './op-queue.ts';
import { GUARD_SCHEMA } from './guardrails/schema.ts';
import { PLATFORM_OPS_KEY_SCHEMA, PlatformOpsKey } from './platform-ops-key.ts';
import { platformOps } from './platform-ops-client.ts';
import { Switches } from './guardrails/switches.ts';
import {
  FIX_RUNS_OPEN,
  OpsCalls,
  REPORT_PREFIX,
  type OpsMethod,
  type OpsRole,
  type StoredReport,
} from './ops-calls.ts';
import { OpsHome, type HomeAnswer, type HomeDecision } from './ops-home.ts';
import {
  inboxPolicy,
  loadOpsPolicy,
  POLICY_INVALID_CODE,
  POLICY_MISSING,
  policyConditions,
  securityOf,
  type OpsPolicy,
  type PolicyState,
} from './ops-policy.ts';
import {
  ATTENTION_ROW_LIMIT,
  ATTENTION_SCHEMA,
  AttentionState,
  NEWSLETTER_BATCH_CODES,
  migrateAttentionSequence,
  newsletterBatchCleared,
  type AttentionCondition,
} from './attention-state.ts';
import type { ReadHomeResponse, ReadUsageResponse } from '@ziyixi/proto/dashboard/mcp/v1/home_service_wire';
import {
  AddUsageWindowResponseSchema,
  EndUsageWindowResponseSchema,
  UsageHistorySchema,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import { ReadHomeResponseSchema, ReadUsageResponseSchema } from '@ziyixi/proto/dashboard/mcp/v1/home_service_pb';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import type { HomeView } from './api-types.ts';
import type { Attention, AttentionItem, Badges } from './api-types.ts';
import {
  asAnyStatus,
  OPS_APPS,
  opsCanaryDelivery,
  opsCanaryResult,
  opsSetGuard,
  opsStartCanary,
  opsStatus,
} from './ops-client.ts';
import { callWebsiteRequest, callWebsiteSyncStatus, unconfirmedWebsiteRequest } from './website-sync.ts';
import type { WebsiteSyncRequestResult } from './api-types.ts';
import { PROBE_ERRORS, nextProbeDoc, probeDue, probeStatusDoc, probeUrl, type ProbeTarget } from './probe.ts';
import { REGISTRY, entryProbe, ownedDoNamespaces, viewBodyBudget } from './registry.ts';
import { homeCatalog, joinPrivateCatalog } from './private-catalog.ts';
import type { RegistryDef } from './registry-types.ts';
import type { DesiredState } from './drift.ts';
import {
  HOUR_MS,
  MINUTE_MS,
  PAID_BILLING_ANCHOR_DAY,
  billingPeriod,
  iso,
  isoOrNull,
  utcDay,
  utcMonthStart,
} from './time.ts';
import { fetchUsage, type UsageErrorCode } from './usage.ts';
import {
  ALL_LINES,
  forecastsView,
  headlineOf,
  lineOfItem,
  USAGE_SCHEMA,
  UsageStore,
  windowStartOf,
  windowValid,
  windowView,
  type ForecastDoc,
  type QuotaLine,
  type WindowAsk,
  type WindowVia,
} from './usage-history.ts';
import type { ViewBody } from './view-body.ts';
import { cloudflareResponse, flowsResponse, fnv1a, homeResponse, opsResponse, serializeView, shell } from './views.ts';

/** Name of the single object instance. */
export const HOME_OBJECT = 'home-v1';

/** One value per ops-v1 app (OPS_APPS), so a new app cannot be forgotten in a literal. */
export function perApp<T>(value: (app: OpsApp) => T): Record<OpsApp, T> {
  return Object.fromEntries(OPS_APPS.map((app) => [app, value(app)])) as Record<OpsApp, T>;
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

/** A cron event within this of the last completed tick is a retry and is skipped. */
export const TICK_DEDUP_MS = 10 * MINUTE_MS;
/** Ticks, owner refreshes and manual starts poll an app's status() only when its last attempt is at least this old. */
export const STATUS_REFRESH_MS = OPS_LIMITS.statusMinIntervalSeconds * 1000;
const REFRESH_MIN_MS = REFRESH_MIN_INTERVAL_SECONDS * 1000;
const PROBE_MIN_MS = PROBE_MIN_INTERVAL_SECONDS * 1000;
const CLOUDFLARE_REFRESH_MIN_MS = CLOUDFLARE_REFRESH_MIN_SECONDS * 1000;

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

/** Whether an app's status() may be polled at `now`: never polled, or the last attempt is at least 10 minutes old (or from a later clock). */
function statusDue(doc: { readonly checked_at: number | null }, now: number): boolean {
  return doc.checked_at === null || now - doc.checked_at >= STATUS_REFRESH_MS || now < doc.checked_at;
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
  PLATFORM_OPS_KEY_SCHEMA,
  ...PASSKEY_SCHEMA,
  ...USAGE_SCHEMA,
];

/**
 * A failure of the call itself (the Durable Object) is an exception, which the Worker maps to 503 UNAVAILABLE.
 * `request_id_reused`: the request's AIP-155 request_id answered another method (BAD_REQUEST).
 */
export type StartCanaryOutcome =
  | { readonly ok: true; readonly run: CanaryRun }
  | { readonly ok: false; readonly code: 'canary_disabled' | 'canary_active' | 'canary_limit' | 'request_id_reused' };
export type GuardOverrideOutcome =
  | { readonly ok: true; readonly guard: GuardView }
  | { readonly ok: false; readonly code: 'request_id_reused' | 'guard_unavailable' | ProofCheckRefusal };
export type SwitchQuotaPlanOutcome =
  | { readonly ok: true; readonly body: string; readonly etag: string }
  | { readonly ok: false; readonly code: 'request_id_reused' | ProofCheckRefusal };
/** Why an owner write that takes the owner's passkey was refused: none given, or its proof's refusal. */
export type ProofCheckRefusal = ProofRefusal | Extract<PasskeyRefusal, 'passkey_required'>;
export type WebsiteSyncOutcome =
  | { readonly ok: true; readonly request: WebsiteSyncRequestResult }
  | { readonly ok: false; readonly code: 'request_id_reused' };
export type AttentionMutationOutcome =
  | { readonly ok: true; readonly item: AttentionItem }
  | { readonly ok: false; readonly code: 'request_id_reused' | 'attention_changed' };
export type RestoreBackupOutcome =
  { readonly ok: true; readonly status: BackupStatus } | { readonly ok: false; readonly code: RestoreRefusal };
/** GetPlatformOpsKey's answer (dashboard.ui.v1 PlatformOpsKey): the public part only. */
export interface PlatformOpsKeyView {
  readonly name: 'platformOpsKey';
  readonly key_id: string;
  readonly public_key: string;
  readonly created_at: string;
}
/** RotatePlatformOpsKey's answer: the new key, or why none (a passkey proof's refusal, a request_id another method used). */
export type RotatePlatformOpsKeyOutcome =
  | { readonly ok: true; readonly key: PlatformOpsKeyView }
  | { readonly ok: false; readonly code: ProofRefusal | 'passkey_required' | 'request_id_reused' };

/** The passkey RPCs' answers (passkeys.ts): the wire JSON of the method's output, or a closed refusal code. */
export type StartRegistrationOutcome = PasskeyOutcome<{ readonly options: CreationOptions }>;
export type FinishRegistrationOutcome = PasskeyOutcome<{ readonly passkey: PasskeyView }>;
export type StartAssertionOutcome = PasskeyOutcome<{ readonly options: RequestOptions }>;
export type VerifyAssertionOutcome = PasskeyOutcome<{ readonly proof: ProofView }>;
export type RemovePasskeyOutcome = PasskeyOutcome<{ readonly status: PasskeyStatusView }>;
/** The usage windows' owner writes (AddUsageWindow, EndUsageWindow): the method output's wire JSON text, or a refusal. */
export type UsageWindowOutcome =
  | { readonly ok: true; readonly body: string }
  | { readonly ok: false; readonly code: 'invalid_window' | 'window_limit' | 'window_not_found' | 'request_id_reused' };
/** The usage history's key in `state`: the last forecasts and anomalies (usage-history.ts ForecastDoc). */
export const USAGE_FORECAST_KEY = 'usage_forecast';
/** The declared capabilities' clocks' key in `state` (capability-report.ts CapabilityWatch). */
export const CAPABILITY_WATCH_KEY = 'capability_watch';

/**
 * AIP-155: the answers of the owner's mutations by request_id (RunCanary, OverrideGuard, SwitchQuotaPlan), so a repeated request
 * (the UI retries a lost response with the same ID) answers the first response and changes nothing. Kept 24 hours,
 * at most REQUEST_LOG_MAX entries (a few hundred bytes each), in one `state` document. Only a success is kept: a
 * refused request changed nothing, so its repeat is decided again. Website dispatch receipts use a separate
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
  | 'rotate_platform_ops_key'
  | 'add_usage_window'
  | 'end_usage_window';
interface RequestLogEntry {
  readonly id: string;
  readonly method: RequestMethod;
  readonly at: number;
  readonly answer: unknown;
  readonly input_key?: string;
}

interface CanaryRow extends Record<string, SqlStorageValue> {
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

/** projectAttention's inputs; each defaults to what the tables hold now. */
interface AttentionOptions {
  /** The last tick the digest conditions are judged against (null: none ran). */
  readonly lastTickAt?: number | null;
  /** Nothing ran yet: no items, and the level is unknown. */
  readonly neverRan?: boolean;
  /** The digest's conditions and their items when the caller has just built them (runDigest). */
  readonly candidates?: readonly Candidate[];
  readonly items?: readonly OpsReportItem[];
}

interface AppliedRow extends Record<string, SqlStorageValue> {
  app: string;
  input: string | null;
  state: string | null;
  last_call_at: number | null;
  last_error: string | null;
  consecutive_failures: number;
}

/**
 * Whether Home may close `item` once its condition recovered and stayed away (items/project.ts): never without a valid
 * policy, never a security item (the owner's, on Home), never one the owner returned with a note for a new diagnosis
 * (it waits for the round), and only once a full brief read came after it opened or turned critical. The brief names no
 * item that only waits for this close (items/brief.ts), so that read does not show it to the owner: it only keeps even an
 * incident of the night on Home's pages, quietly, until the owner's next report has come.
 */
export function recoveredClosable(policy: OpsPolicy | null, lastFull: number | null, item: Item): boolean {
  if (policy === null || (securityOf(policy, item.app, item.code) ?? isSecurityCode(item.code))) return false;
  if (item.owner_note !== null && item.owner_note.at >= item.state_at) return false;
  return lastFull !== null && lastFull > Math.max(item.opened_at, item.critical_at ?? 0);
}

export class HomeState extends DurableObject<Env> {
  private chain: Promise<unknown> = Promise.resolve();
  /** Rows read by the current v2 view build (SqlStorageCursor.rowsRead). */
  private rowsRead = 0;
  /** While a view is built: documents already read (each key once per build). */
  private readCache: Map<string, unknown> | null = null;
  private readonly attentionState: AttentionState;
  /** The incident inbox (items/store.ts); no view reads it. */
  private readonly inbox: ItemStore;
  /** What the digest reads of the guardrails' switches and incidents (guardrails/conditions.ts). */
  private readonly guardSwitches: Switches;
  /** The operation queue the Alarm runs (op-queue.ts), with its ledger. */
  private readonly queue: OpQueue;
  /** The key Home signs the VPS operations method with (platform-ops-key.ts); never in a backup. */
  private readonly platformKey: PlatformOpsKey;
  /** OpsAgentApi's and OpsReportApi's calls (ops-calls.ts) on the guardrails, the only writer of the inbox through them. */
  private readonly calls: OpsCalls;
  /** The ops policy as read from its secrets (ops-policy.ts), before the first serialized call null; its load once per instance. */
  private policyState: PolicyState | null = null;
  /** The fingerprints of the credentials Home holds for the offline copy (vault-copy.ts); fixed per instance. */
  private homeCredentials: readonly ReportedCredential[] = [];
  private policyBounds: InboxPolicy | null = null;
  private policyLoad: Promise<void> | null = null;
  /** The owner's passkeys (passkeys.ts): the registration window and the host are the deployment's, fixed per instance. */
  private readonly passkeys: Passkeys;
  /** The guardrails Home's pages and OpsAgentApi's calls share; the passkeys ask them whether a purpose can act now. */
  private readonly guardrails: Guardrails;
  /** Home's pages of the inbox (ops-home.ts), on the same guardrails as OpsAgentApi's calls. */
  private readonly home: OpsHome;
  /** The usage history's tables (usage-history.ts). */
  private readonly usageHistory: UsageStore;
  private readonly registry: RegistryDef;
  private readonly desired: DesiredState;
  /** The capability reports Home watches: the public apps' and the private registration's. */
  private readonly capabilities: readonly CapabilityReport[];
  private readonly desiredHash: string;
  private readonly probed: readonly (ProbeTarget & { readonly id: string })[];
  private readonly ownedDo: ReadonlyMap<string, string>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const catalog = homeCatalog(joinPrivateCatalog(env));
    this.registry = catalog.registry;
    this.desired = catalog.desired;
    this.capabilities = catalog.capabilities;
    this.desiredHash = fnv1a(JSON.stringify(this.desired));
    this.probed = probeTargets(this.registry);
    this.ownedDo = ownedDoNamespaces(this.registry);
    this.attentionState = new AttentionState(
      ctx.storage,
      <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) =>
        this.rows<T>(query, ...bindings),
    );
    this.inbox = new ItemStore(
      ctx.storage,
      <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) =>
        this.rows<T>(query, ...bindings),
      () => this.policyBounds,
    );
    this.guardSwitches = new Switches({
      doc: (key) => this.doc<unknown>(key),
      putDoc: (key, value, now) => {
        this.putDoc(key, value, now);
      },
    });
    this.platformKey = new PlatformOpsKey(ctx.storage);
    this.queue = new OpQueue({
      storage: ctx.storage,
      readRows: <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) =>
        this.rows<T>(query, ...bindings),
      registry: this.registry,
      env,
      inbox: this.inbox,
      status: (app) => this.statusDoc(app).status,
      home: this.homeOperations(),
      // The deployment daemon's signed method, with this object's key and Home's service token (platform-ops-client.ts).
      platform: platformOps({ config: env, signer: this.platformKey, registry: this.registry }),
      policy: () => this.policyState ?? POLICY_MISSING,
      switches: this.guardSwitches,
    });
    const docs = {
      doc: (key: string) => this.doc<unknown>(key),
      putDoc: (key: string, value: unknown, now: number) => {
        this.putDoc(key, value, now);
      },
    };
    const readRows = <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) =>
      this.rows<T>(query, ...bindings);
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
    const guardrails = new Guardrails({
      storage: ctx.storage,
      readRows,
      docs,
      inbox: this.inbox,
      policy: () => this.policyState ?? POLICY_MISSING,
      registry: guarded,
      proofs: this.passkeys,
    });
    this.guardrails = guardrails;
    const lastTickAt = (): number | null => (this.doc<MetaDoc>('meta') ?? NO_META).last_tick_at;
    this.usageHistory = new UsageStore(ctx.storage.sql, readRows, this.registry);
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
    // Hashes only: no storage, no outbound call; a fingerprint that cannot be computed reports none.
    void ctx.blockConcurrencyWhile(async () => {
      this.homeCredentials = await homeCredentials(env).catch(() => []);
    });
  }

  // ---- RPC ----------------------------------------------------------------------------------------

  /** Private MCP read: the same cached Home projection, with immutable episode creation cursors. */
  readHome(after: number, at: number | null = null): Promise<ReadHomeResponse> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      if (!Number.isInteger(after) || after < 0 || after > 2_147_483_647) throw new Error('invalid_input');
      const home = this.buildView('home', at ?? Date.now(), false) as HomeView;
      const response: ReadHomeResponse = {
        generated_at: home.generated_at,
        build: home.build,
        rev: home.rev,
        refresh: home.refresh,
        entries: home.entries,
        ...this.attentionState.poll(after),
        control_unavailable_count: home.attention.control_unavailable_count ?? 0,
      };
      return toWire(ReadHomeResponseSchema, fromWire(ReadHomeResponseSchema, response).message);
    });
  }

  /**
   * OpsAgentApi's call (ops-agent.ts): `method` of dashboard.ops.v1 for the connection its binding's props name, the
   * input checked there; refused while a restore is unfinished (ops-calls.ts). The answer is its wire JSON's text.
   */
  opsCall(role: OpsRole, method: OpsMethod, input: unknown, at: number | null = null): Promise<string> {
    return this.serialize(async () => {
      this.refuseWhileRestoring();
      return JSON.stringify(await this.calls.call(role, method, input, at ?? Date.now()));
    });
  }

  /** OpsReportApi's report (ops-report.ts) of the app its binding's props name, one the loaded policy reserves; its answer's text. */
  opsReport(app: string, input: unknown, at: number | null = null): Promise<string> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return JSON.stringify(this.calls.report(app, input as Parameters<OpsCalls['report']>[1], at ?? Date.now()));
    });
  }

  /**
   * Private service-binding read: current cached Usage projection and the exhaustion forecasts the last tick computed
   * today (never triggers GraphQL).
   */
  readUsage(at: number | null = null): Promise<ReadUsageResponse> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      const now = at ?? Date.now();
      this.readCache = new Map();
      try {
        const raw = this.usageView(now);
        const usage: Usage = {
          ...raw,
          rows: withBreakdownResources(raw.rows, this.registry),
          ...(raw.alternate_rows === undefined
            ? {}
            : { alternate_rows: withBreakdownResources(raw.alternate_rows, this.registry) }),
        };
        const forecasts = forecastsView(this.todaysForecast(now)?.forecasts ?? []);
        return toWire(ReadUsageResponseSchema, fromWire(ReadUsageResponseSchema, { usage, forecasts }).message);
      } finally {
        this.readCache = null;
      }
    });
  }

  /**
   * One cron tick at `scheduledTime` (§5): status and probes, usage, drift, GitHub Actions, the CI and infrastructure
   * merges, guard, canary, digest, cleanup. It arms a lost Alarm again (the backup's, a restore's or the queue's), and one
   * armed later than a run waiting in the queue, a second copy due (the first after the release that bound it) or a
   * restore drill due (the first after the first backup), never runs the queue, calls R2 or copies itself, and does
   * nothing while a restore is unfinished.
   */
  tick(scheduledTime: number): Promise<{ ran: boolean }> {
    return this.serialize(async () => {
      const armed = await this.ctx.storage.getAlarm();
      if (armed === null || Math.min(this.queue.nextDue(), this.secondCopyDue(), this.drillDue(Date.now())) < armed)
        await this.scheduleAlarm();
      if (restoreUnfinished(this.ctx.storage)) {
        console.log(JSON.stringify({ event: 'tick', ran: false, restore: 'unfinished' }));
        return { ran: false };
      }
      const now = scheduledTime;
      const meta = this.doc<MetaDoc>('meta') ?? NO_META;
      if (meta.last_tick_scheduled !== null && Math.abs(now - meta.last_tick_scheduled) < TICK_DEDUP_MS) {
        console.log(JSON.stringify({ event: 'tick', ran: false }));
        return { ran: false };
      }
      const started = Date.now();
      // status() at most every 10 minutes per app (OPS_LIMITS.statusMinIntervalSeconds), counting the
      // polls of owner refreshes and manual canary starts: a recent answer stands in for this tick's.
      const due = OPS_APPS.filter((app) => statusDue(this.statusDoc(app), now));
      const [polled, probes] = await Promise.all([this.pollStatuses(now, due), this.pollProbes(now)]);
      const observed = perApp<OpsStatus | null>(() => null);
      for (const app of OPS_APPS) {
        const doc = this.statusDoc(app);
        observed[app] = due.includes(app) ? polled[app] : doc.ok === true ? doc.status : null;
      }
      const usage = await this.pollUsage(now);
      this.refreshForecast(now);
      const drift = await this.runDrift(now).catch(() => {
        // Never expected (every remote failure is a code); the rest of the tick must still run.
        console.log(JSON.stringify({ event: 'drift', outcome: 'exception' }));
        return { outcome: 'exception', calls: 0 };
      });
      const actions = await this.readActions(now);
      const infraChanges = await this.readChanges(now);
      const guard = await this.runGuard(now, observed);
      const canary = await this.runCanary(now, true);
      const digest = this.runDigest(now, now);
      this.ctx.storage.sql.exec('DELETE FROM canary_runs WHERE created_at < ?', now - CANARY_RETENTION_MS);
      this.dropOrphanProbes();
      this.putDoc('meta', { ...meta, last_tick_at: now, last_tick_scheduled: now, rev: (meta.rev ?? 0) + 1 }, now);
      console.log(
        JSON.stringify({
          event: 'tick',
          ran: true,
          duration_ms: Date.now() - started,
          status: Object.fromEntries(
            OPS_APPS.map((app) => [app, !due.includes(app) ? 'recent' : observed[app] === null ? 'failed' : 'ok']),
          ),
          probes,
          usage: usage ?? 'ok',
          drift: drift.outcome,
          drift_calls: drift.calls,
          actions,
          infra_changes: infraChanges,
          guard: guard.desired.level,
          guard_calls: guard.calls,
          canary: canary,
          items: digest.items,
        }),
      );
      return { ran: true };
    });
  }

  /**
   * A view of the owner API (GetHomeView, ...; docs/design-v2.md §5): built from the tables and serialized here, with
   * ETag `"<rev>-<hash>"` (views.ts); `body: null` when `ifNoneMatch` names it (the Worker answers
   * 304). `refresh` only for home (due statuses and probes) and cloudflare (GraphQL), each scope at most
   * once per minute; statuses keep their 10 minutes, probes PROBE_MIN_INTERVAL_SECONDS.
   *
   * `at`, here and on the other API methods: the request's instant when the Worker pins one (DEV_NOW
   * under the loopback dev bypass, http.ts authenticate); null, always in production, reads Date.now().
   */
  async view(view: ViewId, refresh: boolean, ifNoneMatch: string | null, at: number | null = null): Promise<ViewBody> {
    // A refresh writes observations and building a view records attention occurrences: neither while a restore fills
    // the tables. A refresh waits its turn, maybe behind a RestoreBackup that starts one, so each checks right before.
    const refreshed =
      refresh && (view === 'home' || view === 'cloudflare')
        ? await this.serialize(() => {
            this.refuseWhileRestoring();
            return this.refreshScope(view, at ?? Date.now());
          })
        : false;
    this.refuseWhileRestoring();
    const now = at ?? Date.now();
    this.rowsRead = 0;
    const result = serializeView(this.buildView(view, now, refreshed), ifNoneMatch);
    console.log(
      JSON.stringify({
        event: 'v2_view',
        view,
        refreshed,
        status: result.body === null ? 304 : 200,
        bytes: result.bytes,
        over_budget: result.bytes > viewBodyBudget(view, this.registry),
        rows_read: this.rowsRead,
      }),
    );
    return { etag: result.etag, body: result.body };
  }

  /**
   * Rows the last v2 view build read (workerd tests: stays within viewRowsRead). Diagnostic only; the
   * Worker never calls it.
   */
  lastRowsRead(): number {
    return this.rowsRead;
  }

  /**
   * RunCanary: a manual run with its first start attempt; later steps happen on ticks. With a `requestId` already
   * answered (AIP-155), the first answer again.
   */
  startCanary(at: number | null = null, requestId: string | null = null): Promise<StartCanaryOutcome> {
    return this.serialize(async (): Promise<StartCanaryOutcome> => {
      this.refuseWhileRestoring();
      const now = at ?? Date.now();
      const replay = this.replay(requestId, 'run_canary', now);
      if (replay === 'reused') return { ok: false, code: 'request_id_reused' };
      if (replay !== null) return { ok: true, run: replay as CanaryRun };
      // Switched off: refused before anything is read or called.
      if (!canaryEnabled(this.env)) return { ok: false, code: 'canary_disabled' };
      if (this.activeRun() !== null) return { ok: false, code: 'canary_active' };
      if (this.manualCount(utcDay(now)) >= CANARY_MANUAL_PER_DAY) return { ok: false, code: 'canary_limit' };
      const stale = OPS_APPS.filter((app) => statusDue(this.statusDoc(app), now));
      if (stale.length > 0) await this.pollStatuses(now, stale);
      // Run IDs have one-second resolution and Mail Hero is idempotent per run_id: never reuse one.
      let runId = manualRunId(now);
      for (let k = 1; this.runExists(runId); k++) runId = manualRunId(now + k * 1000);
      const run = await this.advance(newRun(runId, 'manual', now), now);
      this.saveRun(run);
      this.bumpRev(now);
      console.log(JSON.stringify({ event: 'canary_manual', phase: run.phase, outcome: run.outcome, code: run.code }));
      const view = runView(run);
      this.remember(requestId, 'run_canary', view, now);
      return { ok: true, run: view };
    });
  }

  /**
   * OverrideGuard for one app: force shed for 24 h, or clear and suppress the automatic shed until 00:00 UTC, which
   * relaxes the guard and takes the owner's passkey proof for exactly that app (purpose `guard_clear`), spent after
   * every other check. With a `requestId` already answered (AIP-155), the first answer again.
   */
  setGuardOverride(
    app: OpsApp,
    level: GuardLevel,
    at: number | null = null,
    requestId: string | null = null,
    proof = '',
  ): Promise<GuardOverrideOutcome> {
    return this.serialize(async (): Promise<GuardOverrideOutcome> => {
      this.refuseWhileRestoring();
      const now = at ?? Date.now();
      const inputKey = JSON.stringify([app, level]);
      const replay = this.replay(requestId, 'override_guard', now, inputKey);
      if (replay === 'reused') return { ok: false, code: 'request_id_reused' };
      if (replay !== null) return { ok: true, guard: replay as GuardView };
      // A listed app whose status has been seen with the capability: otherwise no setGuard could carry the override.
      if (!this.canGuard(app) || this.statusDoc(app).status === null) return { ok: false, code: 'guard_unavailable' };
      if (level === 'normal') {
        const denied = await this.proofDenied(proof, { kind: 'guard_clear', app }, now);
        if (denied !== null) return { ok: false, code: denied };
      }
      // A shed the queue set (op-queue.ts) that this override replaces is no longer a change in effect.
      const replaced = this.doc<GuardOverrideDoc>(`guard_override:${app}`)?.run_id;
      if (replaced !== undefined) this.queue.ledger.markUndone(replaced, now);
      this.putDoc(`guard_override:${app}`, ownerOverride(level, now), now);
      const calls = await this.applyGuard(
        now,
        perApp((id) => this.statusDoc(id).status?.guard ?? null),
        app,
      );
      this.runDigest(now, (this.doc<MetaDoc>('meta') ?? NO_META).last_tick_at);
      this.bumpRev(now);
      console.log(JSON.stringify({ event: 'guard_override', level, guard_calls: calls }));
      const guard = this.guardView(now);
      this.remember(requestId, 'override_guard', guard, now, inputKey);
      return { ok: true, guard };
    });
  }

  /**
   * SwitchQuotaPlan: persists the active billing plan (`free` or `paid`) and optional renewal anchor day,
   * re-evaluates automatic guard & digest against the selected plan's allowances, and answers the updated CloudflareView.
   * Either plan changes what the guard sheds, so it takes the owner's passkey proof for exactly that plan (purpose
   * `quota_plan`).
   */
  switchQuotaPlan(
    plan: QuotaPlan,
    at: number | null = null,
    requestId: string | null = null,
    billingAnchorDay: number | null = null,
    proof = '',
  ): Promise<SwitchQuotaPlanOutcome> {
    return this.serialize(async (): Promise<SwitchQuotaPlanOutcome> => {
      this.refuseWhileRestoring();
      const now = at ?? Date.now();
      const inputKey = JSON.stringify([plan, billingAnchorDay]);
      const replay = this.replay(requestId, 'switch_quota_plan', now, inputKey);
      if (replay === 'reused') return { ok: false, code: 'request_id_reused' };
      if (replay !== null) return { ok: true, ...(replay as { body: string; etag: string }) };
      const denied = await this.proofDenied(proof, { kind: 'quota_plan', value: plan }, now);
      if (denied !== null) return { ok: false, code: denied };
      const meta = this.doc<MetaDoc>('meta') ?? NO_META;
      this.putDoc(
        'meta',
        {
          ...meta,
          quota_plan: plan,
          ...(billingAnchorDay === null ? {} : { billing_anchor_day: billingAnchorDay }),
          rev: (meta.rev ?? 0) + 1,
        },
        now,
      );
      const guard = await this.runGuard(
        now,
        perApp((app) => this.statusDoc(app).status),
      );
      this.refreshForecast(now);
      this.runDigest(now, meta.last_tick_at);
      console.log(JSON.stringify({ event: 'quota_plan', plan, guard: guard.desired.level, guard_calls: guard.calls }));
      const view = this.buildView('cloudflare', now, false) as CloudflareView;
      const serialized = serializeView(view, null);
      const answer = { body: serialized.body ?? JSON.stringify(view), etag: serialized.etag };
      this.remember(requestId, 'switch_quota_plan', answer, now, inputKey);
      return { ok: true, ...answer };
    });
  }

  /** Why the owner's passkey proof does not take `purpose` (null: it does, and is spent): none given, or its check. */
  private async proofDenied(proof: string, purpose: PasskeyPurpose, now: number): Promise<ProofCheckRefusal | null> {
    if (proof === '') return 'passkey_required';
    const checked = await this.passkeys.verifyProof(proof, purpose, now);
    return checked === 'ok' ? null : checked;
  }

  /**
   * Whether the action `purpose` names could take the owner's passkey proof now (the passkeys ask before they issue a
   * challenge, passkeys.ts PasskeyHooks): an app's shed clearable by the guard override; the stored VPS signing key; a
   * quota plan (always); the guardrails' purposes as they judge them (gate.ts purposeOpen).
   */
  private purposeOpen(purpose: PasskeyPurpose, now: number): boolean {
    switch (purpose.kind) {
      case 'guard_clear': {
        const app = GUARD_APPS.find((entry) => entry === purpose.app);
        return app !== undefined && this.canGuard(app) && this.statusDoc(app).status !== null;
      }
      case 'rotate_platform_ops_key':
        return this.platformKey.stored()?.key_id === purpose.key_id;
      default:
        return this.guardrails.purposeOpen(purpose, now);
    }
  }

  /** Website receipts persist across all retries; other mutation answers expire after 24 h. */
  private replay(requestId: string | null, method: RequestMethod, now: number, inputKey?: string): unknown {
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
  private remember(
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

  /** Persist uncertainty before dispatch: loss of the external response can never cause a second POST. */
  requestWebsiteSync(requestId: string, at: number | null = null): Promise<WebsiteSyncOutcome> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.websiteRequest(requestId, at ?? Date.now());
    });
  }

  /** RequestWebsiteSync's work (also the queue's `website_sync`): sent once under its receipt, an unconfirmed one only read again. */
  private async websiteRequest(requestId: string, now: number): Promise<WebsiteSyncOutcome> {
    const replay = this.replay(requestId, 'website_sync', now);
    if (replay === 'reused') return { ok: false, code: 'request_id_reused' };
    if (replay !== null && (replay as WebsiteSyncRequestResult).state !== 'unconfirmed') {
      return { ok: true, request: replay as WebsiteSyncRequestResult };
    }
    if (replay === null) this.remember(requestId, 'website_sync', unconfirmedWebsiteRequest(requestId), now);
    const result = await callWebsiteRequest(this.env, requestId, replay !== null);
    const request = result.ok
      ? result.value
      : ((replay as WebsiteSyncRequestResult | null) ?? unconfirmedWebsiteRequest(requestId, result.code));
    this.remember(requestId, 'website_sync', request, now);
    this.bumpRev(now);
    return { ok: true, request };
  }

  dismissAttention(
    name: string,
    etag: string,
    requestId: string,
    at: number | null = null,
  ): Promise<AttentionMutationOutcome> {
    return this.changeAttention(name, etag, requestId, true, at);
  }
  restoreAttention(
    name: string,
    etag: string,
    requestId: string,
    at: number | null = null,
  ): Promise<AttentionMutationOutcome> {
    return this.changeAttention(name, etag, requestId, false, at);
  }
  /** The change is published only by the next scheduled digest (its key includes the dispositions), never here. */
  private changeAttention(
    name: string,
    etag: string,
    requestId: string,
    dismiss: boolean,
    at: number | null,
  ): Promise<AttentionMutationOutcome> {
    return this.serialize((): AttentionMutationOutcome => {
      this.refuseWhileRestoring();
      const now = at ?? Date.now(),
        method = dismiss ? 'dismiss_attention' : 'restore_attention';
      const inputKey = JSON.stringify([name, etag]);
      const replay = this.replay(requestId, method, now, inputKey);
      if (replay === 'reused') return { ok: false, code: 'request_id_reused' };
      if (replay !== null) return { ok: true, item: replay as AttentionItem };
      this.projectAttention(now);
      const item = this.attentionState.change(name, etag, dismiss, now);
      if (item === null) return { ok: false, code: 'attention_changed' };
      this.bumpRev(now);
      this.remember(requestId, method, item, now, inputKey);
      return { ok: true, item };
    });
  }

  // ---- passkeys (passkeys.ts; docs/design.md "Passkeys") ------------------------------------------

  /**
   * GetPasskeyStatus and the passkey ceremonies, each serialized like every owner write (a ceremony's steps read and
   * write the passkey tables in turn) and refused while a restore is unfinished. Every answer is the wire JSON of the
   * method's output or a closed refusal code; nothing is logged.
   */
  passkeyStatus(at: number | null = null): Promise<PasskeyStatusView> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.passkeys.status(at ?? Date.now());
    });
  }
  startPasskeyRegistration(proof = '', at: number | null = null): Promise<StartRegistrationOutcome> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.passkeys.startRegistration(at ?? Date.now(), proof);
    });
  }
  finishPasskeyRegistration(input: RegistrationInput, at: number | null = null): Promise<FinishRegistrationOutcome> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.passkeys.finishRegistration(input, at ?? Date.now());
    });
  }
  startPasskeyAssertion(purpose: unknown, at: number | null = null): Promise<StartAssertionOutcome> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.passkeys.startAssertion(purpose, at ?? Date.now());
    });
  }
  verifyPasskeyAssertion(input: AssertionInput, at: number | null = null): Promise<VerifyAssertionOutcome> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.passkeys.verifyAssertion(input, at ?? Date.now());
    });
  }
  removePasskey(name: string, proof: string, at: number | null = null): Promise<RemovePasskeyOutcome> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.passkeys.remove(name, proof, at ?? Date.now());
    });
  }

  // ---- the inbox's pages (ops-home.ts; docs/design.md "Home's pages") ------------------------------

  /**
   * The owner API's inbox methods, each serialized like every owner write and refused while a restore is unfinished.
   * Every answer is the wire JSON of the method's output or the guardrails' closed refusal code.
   */
  opsInbox(at: number | null = null): Promise<unknown> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.home.inbox(at ?? Date.now());
    });
  }
  opsItems(state: string | undefined, pageSize: number, pageToken: string): Promise<HomeAnswer<unknown>> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.home.list(state, pageSize, pageToken);
    });
  }
  opsItem(name: string, at: number | null = null): Promise<HomeAnswer<unknown>> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.home.item(name, at ?? Date.now());
    });
  }
  appRecord(name: string, at: number | null = null): Promise<HomeAnswer<unknown>> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.home.record(name, at ?? Date.now());
    });
  }
  decideOpsItem(input: HomeDecision, at: number | null = null): Promise<HomeAnswer<unknown>> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.home.decide(input, at ?? Date.now());
    });
  }
  setOpsSwitch(
    name: string,
    value: string,
    proof: string | undefined,
    requestId: string,
    at: number | null = null,
  ): Promise<HomeAnswer<unknown>> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.home.setSwitch(name, value, proof, requestId, at ?? Date.now());
    });
  }
  undoOpsChange(
    name: string,
    proof: string | undefined,
    requestId: string,
    at: number | null = null,
  ): Promise<HomeAnswer<unknown>> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.home.undo(name, proof, requestId, at ?? Date.now());
    });
  }
  clearOpsIncident(
    name: string,
    proof: string | undefined,
    requestId: string,
    at: number | null = null,
  ): Promise<HomeAnswer<unknown>> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      return this.home.clear(name, proof, requestId, at ?? Date.now());
    });
  }

  // ---- the usage history (usage-history.ts; docs/design.md §20) ---------------------------------

  /**
   * GetUsageHistory: `line`'s complete days of the last `days` UTC days and today so far, the first day held, the
   * windows kept, and today's forecasts and anomalies; the wire JSON text. Reads HomeState's tables only.
   */
  usageHistoryView(line: QuotaLine, days: number, at: number | null = null): Promise<string> {
    return this.serialize(() => {
      this.refuseWhileRestoring();
      const now = at ?? Date.now();
      const history = this.usageHistory.history(line, days, this.doc<UsageDoc>('usage') ?? NO_USAGE, now);
      const forecast = this.todaysForecast(now);
      const value = {
        name: 'usageHistory',
        generated_at: iso(now),
        quota: line,
        days: history.days,
        first_day: history.first_day,
        windows: history.windows,
        forecasts: forecastsView(forecast?.forecasts ?? []),
        anomalies: forecast?.anomalies ?? [],
        forecast_at: isoOrNull(forecast?.at),
        plan: this.activePlan(),
      };
      return JSON.stringify(toWire(UsageHistorySchema, fromWire(UsageHistorySchema, value).message));
    });
  }

  /**
   * AddUsageWindow: the owner's window of expected usage (usage-history.ts windowValid), then the forecasts and the
   * digest judged again. A request_id already answered answers the first answer (AIP-155).
   */
  addUsageWindow(ask: WindowAsk, requestId: string, at: number | null = null): Promise<UsageWindowOutcome> {
    return this.serialize((): UsageWindowOutcome => {
      this.refuseWhileRestoring();
      const now = at ?? Date.now();
      const inputKey = JSON.stringify([ask.quota, ask.starts_at, ask.ends_at, ask.extra]);
      const replay = this.replay(requestId, 'add_usage_window', now, inputKey);
      if (replay === 'reused') return { ok: false, code: 'request_id_reused' };
      if (replay !== null) return { ok: true, body: replay as string };
      if (!windowValid(ask, now)) return { ok: false, code: 'invalid_window' };
      const added = this.usageHistory.add(
        { id: `w-${crypto.randomUUID()}`, ...ask, via: 'owner_home', run_id: null, created_at: now },
        now,
      );
      if (!added.ok) return { ok: false, code: added.code };
      this.usageChanged(now);
      const body = JSON.stringify(
        toWire(
          AddUsageWindowResponseSchema,
          fromWire(AddUsageWindowResponseSchema, { window: windowView(added.window, now) }).message,
        ),
      );
      this.remember(requestId, 'add_usage_window', body, now, inputKey);
      return { ok: true, body };
    });
  }

  /**
   * EndUsageWindow: ends an open window now, or removes one still to come; one an operation registered is then no longer
   * a change in effect. The forecasts and the digest judged again.
   */
  endUsageWindow(name: string, requestId: string, at: number | null = null): Promise<UsageWindowOutcome> {
    return this.serialize((): UsageWindowOutcome => {
      this.refuseWhileRestoring();
      const now = at ?? Date.now();
      const replay = this.replay(requestId, 'end_usage_window', now, name);
      if (replay === 'reused') return { ok: false, code: 'request_id_reused' };
      if (replay !== null) return { ok: true, body: replay as string };
      const id = name.startsWith(WINDOW_NAME_PREFIX) ? name.slice(WINDOW_NAME_PREFIX.length) : '';
      const before = this.usageHistory.get(id);
      const ended = this.usageHistory.end(id, now);
      if (!ended.ok) return { ok: false, code: 'window_not_found' };
      if (before?.run_id != null) this.queue.ledger.markUndone(before.run_id, now);
      this.usageChanged(now);
      const window = ended.window === null ? null : windowView(ended.window, now);
      const body = JSON.stringify(
        toWire(EndUsageWindowResponseSchema, fromWire(EndUsageWindowResponseSchema, { window }).message),
      );
      this.remember(requestId, 'end_usage_window', body, now, name);
      return { ok: true, body };
    });
  }

  /** After a window changed: the forecasts, the digest and the views' revision. */
  private usageChanged(now: number): void {
    this.refreshForecast(now);
    this.runDigest(now, (this.doc<MetaDoc>('meta') ?? NO_META).last_tick_at);
    this.bumpRev(now);
  }

  // ---- backup and restore (backup.ts, restore.ts; docs/backup.md) -------------------------------

  /**
   * GetBackupStatus: the daily job, its second copy, its last verification and the last restore, from the object's own
   * state at `at` (the request's pinned instant, else now); answers while a restore runs.
   */
  backupStatus(at: number | null = null): BackupStatus {
    return backupStatusView(this.ctx.storage, this.env.HOME_BACKUPS, this.secondCopyFacts(), at ?? Date.now());
  }

  /**
   * GetBackupOverview (backup-overview.ts): Home's own backup and each ops_v1 entry's as its last status reported it,
   * in the registry's order. It reads one status document per ops-v1 app and the object's KV and calls nothing; refused
   * while a restore is unfinished, which fills those documents.
   */
  backupOverview(at: number | null = null): BackupOverview {
    this.refuseWhileRestoring();
    const now = at ?? Date.now();
    return backupOverview(
      this.registry,
      this.statusDocs(),
      backupStatusView(this.ctx.storage, this.env.HOME_BACKUPS, this.secondCopyFacts(), now, { restore: false }),
    );
  }

  /**
   * RestoreBackup: starts (or resumes) the restore of `backup` (empty: the newest) into this store, only while it holds
   * no row; the Alarm then runs it a step at a time. Serialized: no tick or write runs while it reads the manifest.
   */
  restoreBackup(backup: string): Promise<RestoreBackupOutcome> {
    return this.serialize(async (): Promise<RestoreBackupOutcome> => {
      const started = await startRestore(this.ctx.storage, this.env.HOME_BACKUPS, backup, Date.now());
      if (!started.ok) return started;
      await this.ctx.storage.setAlarm(Date.now());
      return { ok: true, status: this.backupStatus() };
    });
  }

  /**
   * The monthly restore drill's scratch (restore.ts; docs/backup.md "Restore drill"), in the object named DRILL_OBJECT
   * only: starts (or resumes) a drill of the newest complete backup, restored by Home's own restore into this empty
   * object, and arms its Alarm, which runs the restore's steps and empties the object at the drill's end; null, or the
   * start's refusal. The main object calls it from its Alarm (drillStep); every other call is refused here while the
   * drill's state is kept (restoreUnfinished).
   */
  drillStart(): Promise<string | null> {
    return this.serialize(async () => {
      this.onlyDrillScratch();
      const now = Date.now();
      const refused = await startHomeDrill(this.ctx.storage, this.env.HOME_BACKUPS, now);
      if (refused === null) await this.ctx.storage.setAlarm(now);
      return refused;
    });
  }

  /** The drill's scratch only: its restore's state (with its verification once it ended), or null before a drill. */
  drillState(): Promise<RestoreState | null> {
    return this.serialize(() => {
      this.onlyDrillScratch();
      return restoreState(this.ctx.storage) ?? null;
    });
  }

  /** Whether this is the drill's scratch object, not Home's own. */
  private isDrillScratch(): boolean {
    return this.ctx.id.equals(this.env.HOME.idFromName(DRILL_OBJECT));
  }

  private onlyDrillScratch(): void {
    if (!this.isDrillScratch()) throw new Error('not_drill_scratch');
  }

  /** When the main object's next drill call is due (restore.ts homeDrillDue): Infinity before its first backup. */
  private drillDue(now: number): number {
    return homeDrillDue(this.ctx.storage, this.env.HOME_BACKUPS, now, buildSha(this.env));
  }

  /** The main object's drill call (@ziyixi/backup-kit drillTick): start a drill in the scratch, or read it back. */
  private async drillStep(now: number): Promise<void> {
    const scratch = this.env.HOME.get(this.env.HOME.idFromName(DRILL_OBJECT));
    await drillTick(
      this.ctx.storage.kv,
      {
        drillStart: () => scratch.drillStart(),
        drillState: () => scratch.drillState(),
      },
      now,
      buildSha(this.env),
    );
  }

  // ---- the key of the VPS operations method (platform-ops-key.ts) ---------------------------------------------

  /**
   * GetPlatformOpsKey: the key's id and public key, for the owner to install on the VPS; the first read makes the key
   * (WebCrypto). Its private part never leaves this object.
   */
  platformOpsKey(at: number | null = null): Promise<PlatformOpsKeyView> {
    return this.serialize(async (): Promise<PlatformOpsKeyView> => {
      this.refuseWhileRestoring();
      const key = await this.platformKey.current(at ?? Date.now());
      return {
        name: 'platformOpsKey',
        key_id: key.key_id,
        public_key: key.public_key,
        created_at: iso(key.created_at),
      };
    });
  }

  /**
   * RotatePlatformOpsKey: a new key in place of the stored one, only with a proof of the owner's passkey for replacing
   * exactly that key (purpose `rotate_platform_ops_key` with its id), spent in the key's own transaction. A repeated
   * request_id answers the key the first request made.
   */
  rotatePlatformOpsKey(
    proof: string | undefined,
    requestId: string,
    at: number | null = null,
  ): Promise<RotatePlatformOpsKeyOutcome> {
    return this.serialize(async (): Promise<RotatePlatformOpsKeyOutcome> => {
      this.refuseWhileRestoring();
      const now = at ?? Date.now();
      const replay = this.replay(requestId, 'rotate_platform_ops_key', now);
      if (replay === 'reused') return { ok: false, code: 'request_id_reused' };
      if (replay !== null) return { ok: true, key: replay as PlatformOpsKeyView };
      const hash = proof === undefined ? null : await hashProof(proof);
      const rotated = await this.platformKey.rotate((keyId): ProofCheck | 'passkey_required' => {
        if (proof === undefined) return 'passkey_required';
        return hash === null
          ? 'proof_unknown'
          : this.passkeys.consumeProof(hash, { kind: 'rotate_platform_ops_key', key_id: keyId }, now);
      }, now);
      if (!rotated.ok) return rotated;
      const key: PlatformOpsKeyView = {
        name: 'platformOpsKey',
        key_id: rotated.key.key_id,
        public_key: rotated.key.public_key,
        created_at: iso(rotated.key.created_at),
      };
      this.remember(requestId, 'rotate_platform_ops_key', key, now);
      console.log(JSON.stringify({ event: 'platform_ops_key_rotated', key_id: key.key_id }));
      return { ok: true, key };
    });
  }

  /**
   * The Alarm runs the backup, its verification (backup-verify.ts), its second copy (second-copy.ts), its restore drill,
   * a restore and the operation queue, one bounded step per invocation, through the serialized chain, so it never
   * interleaves with a tick or a write; it arms itself for the next step, the next daily job or the next run due,
   * whichever comes first. The drill's scratch (DRILL_OBJECT) runs only the drill's restore steps. An object the Worker
   * no longer routes to (left behind by a restore into a new one, docs/backup.md) keeps its data and stays quiet.
   */
  override async alarm(): Promise<void> {
    if (!this.ctx.id.equals(this.env.HOME.idFromName(HOME_OBJECT))) {
      if (this.isDrillScratch()) {
        await this.serialize(async () => {
          const next = await restoreStep(this.ctx.storage, this.env.HOME_BACKUPS, Date.now());
          if (next !== null) await this.ctx.storage.setAlarm(next);
        });
      } else {
        await this.ctx.storage.deleteAlarm();
      }
      return;
    }
    await this.runAlarm(Date.now());
  }

  /** One Alarm at `now`, serialized (the workerd suite's probe runs it at pinned instants: test/stubs/home-queue-probe.js). */
  protected runAlarm(now: number): Promise<void> {
    return this.serialize(() => this.alarmStep(now));
  }

  /**
   * One Alarm's work: while a restore is unfinished only its step (the queue waits: nothing it would call may act on a
   * store being filled); else the retention, then a backup step when one is due, or else a step of its verification
   * when one is due (never while a backup job runs: backup-verify.ts verifyDue), or else a step of its second copy when
   * one is due (never while a backup job runs: second-copy.ts), or else the restore drill's call to its scratch when one
   * is due, or else the queue's step, so an invocation's calls are one of their bounds, never two.
   */
  private async alarmStep(now: number): Promise<void> {
    if (restoreUnfinished(this.ctx.storage)) {
      // Only the restore runs; a failed one waits for the owner to repeat RestoreBackup.
      const next = await restoreStep(this.ctx.storage, this.env.HOME_BACKUPS, now);
      if (next !== null) {
        await this.ctx.storage.setAlarm(next);
        return;
      }
    } else {
      // The inbox's, the guardrails' and the usage history's retention run before each step (items/store.ts,
      // guardrails/conditions.ts, usage-history.ts).
      this.inbox.prune(now);
      pruneGuardrails(this.ctx.storage.sql, this.policyState ?? POLICY_MISSING, now);
      this.usageHistory.prune(now);
      if (backupStatus(this.ctx.storage, this.env.HOME_BACKUPS).due <= now)
        await runBackup(this.ctx.storage, this.env.HOME_BACKUPS, now);
      else if (verifyDue(this.ctx.storage, this.env.HOME_BACKUPS) <= now)
        await runVerify(this.ctx.storage, this.env.HOME_BACKUPS, now);
      else if (this.secondCopyDue() <= now)
        await runSecondCopy(this.ctx.storage, this.env.HOME_BACKUPS, this.env.BACKUP_COPIES, now);
      else if (this.drillDue(now) <= now) await this.drillStep(now);
      else {
        const step = await this.queue.step(now);
        if (step.due > 0) console.log(JSON.stringify({ event: 'op_queue', ...step }));
      }
    }
    await this.scheduleAlarm();
  }

  /**
   * Arms the Alarm for the next backup, verification, second-copy, drill or restore step or the next run due, the only
   * work it does; without one, disarms it. While a restore is unfinished no run is due.
   */
  private async scheduleAlarm(): Promise<void> {
    const due =
      restoreDue(this.ctx.storage, Date.now()) ??
      Math.min(
        backupStatus(this.ctx.storage, this.env.HOME_BACKUPS).due,
        verifyDue(this.ctx.storage, this.env.HOME_BACKUPS),
        this.secondCopyDue(),
        this.drillDue(Date.now()),
        this.queue.nextDue(),
      );
    if (Number.isFinite(due)) await this.ctx.storage.setAlarm(Math.max(due, Date.now() + CONTINUE_MS));
    else await this.ctx.storage.deleteAlarm();
  }

  /** When the second copy's next step is due (second-copy.ts): Infinity without its binding or with nothing to copy. */
  private secondCopyDue(): number {
    return secondCopyDue(this.ctx.storage, this.env.HOME_BACKUPS, this.env.BACKUP_COPIES);
  }

  /** The second copy's facts (second-copy.ts): `not_configured` without its binding or the bucket. */
  private secondCopyFacts(): CopyFacts {
    return secondCopyFacts(this.ctx.storage, this.env.HOME_BACKUPS, this.env.BACKUP_COPIES);
  }

  /** While a restore is unfinished (restore.ts) every call but the backup's own is refused; api.ts answers RESTORE_RUNNING. */
  private refuseWhileRestoring(): void {
    if (restoreUnfinished(this.ctx.storage)) throw new Error(RESTORE_RUNNING);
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

  private async startOperation(op: HomeOperation, run: LedgerRow, now: number): Promise<RunOutcome> {
    switch (op) {
      case 'refresh': {
        // RefreshHomeView's own work and rates; nothing fetched means every status and probe was recent.
        const fetched = await this.refreshScope('home', now);
        return { state: 'succeeded', counters: { fetched: fetched ? 1 : 0 } };
      }
      case 'canary_run':
        return this.startCanaryRun(run, now);
      case 'website_sync':
        return this.websiteRun(run, now);
      case 'switch_quota_plan':
        return this.switchPlanRun(now);
      case 'usage_window':
        return this.usageWindowRun(run, now);
      case 'backup_verify':
        // It only records the run; the Alarm's verification steps read the bucket (alarmStep).
        return startBackupVerify(
          this.ctx.storage,
          this.env.HOME_BACKUPS,
          run.run_id,
          now,
          restoreUnfinished(this.ctx.storage),
        );
    }
  }

  /** A start found unfinished: read back where that is safe, else it ended there and never starts twice. */
  private async resumeOperation(op: HomeOperation, run: LedgerRow, now: number): Promise<RunOutcome> {
    switch (op) {
      case 'canary_run':
        return this.canaryRunState(run);
      case 'website_sync':
        return this.websiteRun(run, now);
      case 'usage_window': {
        // Its window is written in one step with nothing sent: found, it started; else it never did.
        const window = this.usageHistory.byRun(run.run_id);
        return window === null
          ? { state: 'lost', code: 'interrupted' }
          : { state: 'succeeded', started_at: window.created_at, effect_until: window.ends_at };
      }
      case 'backup_verify':
        // Running, ended, or lost (`run_lost`) when its start never recorded it: never a second start.
        return backupVerifyOutcome(this.ctx.storage, run.run_id);
      case 'refresh':
      case 'switch_quota_plan':
        return { state: 'lost', code: 'interrupted' };
    }
  }

  /**
   * A manual canary run of the queue's own (`canary-<run id>`): the owner's daily manual runs leave it out and it has its
   * own daily count; one canary at a time, only while the canary is switched on. Its later steps happen on ticks.
   */
  private async startCanaryRun(run: LedgerRow, now: number): Promise<RunOutcome> {
    const id = queueCanaryId(run.run_id);
    if (this.runExists(id)) return this.canaryRunState(run);
    if (!canaryEnabled(this.env)) return { state: 'refused', code: 'canary_disabled' };
    if (this.activeRun() !== null) return { state: 'refused', code: 'canary_active' };
    if (this.queueCanaries(utcDay(now)) >= HOME_OPERATIONS.canary_run.per_utc_day)
      return { state: 'refused', code: 'daily_cap' };
    const stale = CANARY_APPS.filter((app) => statusDue(this.statusDoc(app), now));
    if (stale.length > 0) await this.pollStatuses(now, stale);
    const record = await this.advance(newRun(id, 'manual', now), now);
    this.saveRun(record);
    this.bumpRev(now);
    return canaryOutcome(record);
  }

  private canaryRunState(run: LedgerRow): RunOutcome {
    const row = this.rows<CanaryRow>('SELECT * FROM canary_runs WHERE run_id = ?', queueCanaryId(run.run_id))[0];
    return row === undefined ? { state: 'lost', code: 'interrupted' } : canaryOutcome(fromRow(row));
  }

  /** The website relay's sync request with the run's own id: sent once, an unconfirmed one only read again. */
  private async websiteRun(run: LedgerRow, now: number): Promise<RunOutcome> {
    const answer = await this.websiteRequest(run.run_id.slice(QUEUE_RUN_PREFIX.length), now);
    if (!answer.ok) return { state: 'refused', code: answer.code };
    switch (answer.request.state) {
      case 'accepted':
        return { state: 'succeeded' };
      case 'failed':
        return { state: 'failed', code: answer.request.error_code ?? 'website_sync_failed' };
      default:
        return { state: 'running', code: answer.request.error_code ?? null };
    }
  }

  /**
   * Home's operation `usage_window`: a window of expected usage to the run's end (within the operation's bound), for the
   * line of the run's item or every line, without an amount, from now or, run from a line's anomaly item, from the UTC
   * day the item is about (usage-history.ts windowStartOf); the forecasts and the digest judged again.
   */
  private usageWindowRun(run: LedgerRow, now: number): RunOutcome {
    const end =
      run.until === null ? null : Math.min(run.until, now + HOME_OPERATIONS.usage_window.until_max_hours * HOUR_MS);
    if (end === null || end <= now) return { state: 'refused', code: 'dispatch_expired' };
    const item = run.item === null ? null : this.inbox.get(run.item);
    const via: WindowVia = run.via === 'ops' ? 'agent' : run.via === 'ops_owner' ? 'owner_mcp' : 'owner_home';
    const added = this.usageHistory.add(
      {
        id: run.run_id,
        quota: lineOfItem(item),
        starts_at: windowStartOf(item, now),
        ends_at: end,
        extra: null,
        via,
        run_id: run.run_id,
        created_at: now,
      },
      now,
    );
    if (!added.ok) return { state: 'refused', code: added.code };
    this.usageChanged(now);
    return {
      state: 'succeeded',
      started_at: now,
      effect_until: end,
      counters: { all_lines: added.window.quota === ALL_LINES ? 1 : 0 },
    };
  }

  /** SwitchQuotaPlan's work toward the other plan (the anchor day unchanged): the guard and the digest judged again. */
  private async switchPlanRun(now: number): Promise<RunOutcome> {
    const meta = this.doc<MetaDoc>('meta') ?? NO_META;
    const plan: QuotaPlan = this.activePlan() === 'paid' ? 'free' : 'paid';
    this.putDoc('meta', { ...meta, quota_plan: plan, rev: (meta.rev ?? 0) + 1 }, now);
    await this.runGuard(
      now,
      perApp((app) => this.statusDoc(app).status),
    );
    this.refreshForecast(now);
    this.runDigest(now, meta.last_tick_at);
    return { state: 'succeeded', counters: { paid: plan === 'paid' ? 1 : 0 } };
  }

  /**
   * The guard's shed of `run` (`shed`): the app's override until the run's end (within ops-v1's bound), applied through
   * the guard's own setGuard path, as the owner's OverrideGuard is. It takes another override's place only as
   * shedReplaces allows (else `override_active`); the one it replaces through a connection is then no longer in effect.
   * A shed the call did not apply is removed again, so Home keeps no shed the run reports as failed. Repeating it is
   * harmless.
   */
  private async shedRun(run: LedgerRow, now: number): Promise<RunOutcome> {
    const app = run.app as OpsApp;
    if (!this.canGuard(app) || this.statusDoc(app).status === null)
      return { state: 'refused', code: 'guard_unavailable' };
    const until = Math.min(run.until ?? now, now + OPS_LIMITS.guardMaxAheadSeconds * 1000);
    if (until <= now) return { state: 'refused', code: 'dispatch_expired' };
    const key = `guard_override:${app}`;
    const current = activeOverride(this.doc<GuardOverrideDoc>(key), now);
    if (current !== null && current.run_id !== run.run_id) {
      if (!this.shedReplaces(current, run, until)) return { state: 'refused', code: 'override_active' };
      if (current.run_id !== undefined) this.queue.ledger.markUndone(current.run_id, now);
    }
    const override: GuardOverrideDoc = {
      level: 'shed',
      until,
      set_at: current?.run_id === run.run_id ? current.set_at : now,
      run_id: run.run_id,
    };
    this.putDoc(key, override, now);
    await this.applyGuard(
      now,
      perApp((id) => this.statusDoc(id).status?.guard ?? null),
      app,
    );
    this.bumpRev(now);
    const applied = this.applied(app);
    if (applied.last_call_at === now && applied.consecutive_failures > 0) {
      this.deleteDoc(key);
      return { state: 'failed', code: applied.last_error ?? 'guard_apply_failed' };
    }
    return { state: 'succeeded', started_at: override.set_at, effect_until: until };
  }

  /**
   * Whether the shed `run` until `until` may take the place of the app's override `current` (docs/design.md §15): the
   * agent's shed never replaces an override of the owner's, set on Home or through a connection; a stop the owner set
   * on Home changes only on Home; and no shed is ever shortened. So the owner's command may shed over a Home `normal`,
   * and a longer shed replaces a shorter one made through a connection.
   */
  private shedReplaces(current: GuardOverrideDoc, run: LedgerRow, until: number): boolean {
    // Who set it: the owner on Home (no run id), else that run's connection; a run the ledger no longer holds counts as Home's.
    const by: Via = current.run_id === undefined ? 'home' : (this.queue.ledger.get(current.run_id)?.via ?? 'home');
    if (run.via === 'ops' && by !== 'ops') return false;
    if (current.level !== 'shed') return true;
    return (by !== 'home' || run.via === 'home') && current.until < until;
  }

  /** The undo of the shed `of`: its override removed while it is still the app's, the guard applied again. */
  private async unshedRun(of: LedgerRow | null, now: number): Promise<RunOutcome> {
    if (of === null) return { state: 'succeeded', counters: { changed: 0 } };
    const app = of.app as OpsApp;
    const key = `guard_override:${app}`;
    if (this.doc<GuardOverrideDoc>(key)?.run_id !== of.run_id) return { state: 'succeeded', counters: { changed: 0 } };
    this.deleteDoc(key);
    await this.applyGuard(
      now,
      perApp((id) => this.statusDoc(id).status?.guard ?? null),
      app,
    );
    this.bumpRev(now);
    return { state: 'succeeded', counters: { changed: 1 } };
  }

  // ---- the tick's steps -------------------------------------------------------------------------

  /**
   * status() of the given apps in parallel, and with notion-publish's the relay's sync evidence; returns the statuses
   * this call obtained (null on failure).
   */
  private async pollStatuses(now: number, apps: readonly OpsApp[]): Promise<Record<OpsApp, OpsStatus | null>> {
    const observed = perApp<OpsStatus | null>(() => null);
    const [results, sync] = await Promise.all([
      Promise.all(apps.map(async (app) => [app, await opsStatus(this.env, app)] as const)),
      apps.includes('notion-publish') ? callWebsiteSyncStatus(this.env) : null,
    ]);
    for (const [app, result] of results) {
      const previous = this.statusDoc(app);
      let doc: StatusDoc = result.ok
        ? { checked_at: now, ok: true, error: null, consecutive_failures: 0, status: result.value, status_at: now }
        : {
            ...previous,
            checked_at: now,
            ok: false,
            error: result.code,
            consecutive_failures: previous.consecutive_failures + 1,
          };
      if (app === 'notion-publish' && sync !== null) {
        const evidence = sync.ok
          ? sync.value
          : previous.website_sync && { ...previous.website_sync, error_code: sync.code };
        doc = { ...doc, ...(evidence ? { website_sync: evidence } : {}) };
      }
      this.putDoc(`status:${app}`, doc, now);
      if (result.ok) observed[app] = result.value;
    }
    return observed;
  }

  /** One GraphQL request (or none without a token); returns the error code, null on success. */
  private async pollUsage(now: number): Promise<UsageErrorCode | null> {
    const previous = this.doc<UsageDoc>('usage') ?? NO_USAGE;
    const result = await fetchUsage(this.env.CF_ANALYTICS_TOKEN, this.env.ACCOUNT_ID, now, undefined, {
      anchorDay: this.billingAnchorDay(),
      ownedDoNamespaces: this.ownedDo,
    });
    let doc: UsageDoc;
    if (result.ok) {
      // The previous read was its day's last when this one is of a later day: that day goes into the history.
      this.usageHistory.rollover(previous, now);
      doc = {
        fetched_at: now,
        day: utcDay(now),
        month: utcMonthStart(now),
        rows: result.data.rows,
        paid_rows: result.data.paid_rows,
        billing_period_start: result.data.billing_period_start,
        billing_period_end: result.data.billing_period_end,
        unclassified_r2_operations: result.data.unclassified_r2_operations,
        resources: result.data.resources,
        last_error: null,
        last_error_at: null,
        last_http_status: 200,
        consecutive_failures: 0,
        last_attempt_at: now,
      };
    } else {
      const configured = result.code !== 'not_configured';
      doc = {
        ...previous,
        last_error: result.code,
        last_error_at: now,
        last_http_status: result.http_status,
        consecutive_failures: configured ? previous.consecutive_failures + 1 : 0,
        last_attempt_at: now,
      };
    }
    this.putDoc('usage', doc, now);
    if (result.ok) {
      // Worker discovery (design-v2.md §4): one document, rewritten with each successful answer.
      const scripts = mergeScripts(
        this.doc<CfScriptsDoc>('cf_scripts'),
        result.data.scripts,
        result.data.workers_truncated,
        now,
      );
      this.putDoc('cf_scripts', scripts, now);
    }
    return result.ok ? null : result.code;
  }

  /**
   * The tick's GitHub Actions read (github-actions.ts): at most one request, its document rewritten only when it changed.
   * Returns the outcome's code for the tick's log.
   */
  private async readActions(now: number): Promise<string> {
    const raw = this.doc<unknown>('actions');
    const result = await pollActions(this.env, storedActions(raw), now);
    if (JSON.stringify(result.doc) !== JSON.stringify(raw)) this.putDoc('actions', result.doc, now);
    return result.outcome;
  }

  /**
   * The tick's read of the CI and infrastructure merges on main (infra-changes.ts): at most one request, its document
   * rewritten only when it changed. Returns the outcome's code for the tick's log.
   */
  private async readChanges(now: number): Promise<string> {
    const raw = this.doc<unknown>('infra_changes');
    const result = await pollChanges(this.env, storedChanges(raw), now);
    if (JSON.stringify(result.doc) !== JSON.stringify(raw)) this.putDoc('infra_changes', result.doc, now);
    return result.outcome;
  }

  /**
   * The day's drift check: started by the first tick at or after DRIFT_UTC_HOUR, or an explicit refresh.
   * Each invocation advances ≤ DRIFT_CALLS_PER_TICK read-only GETs until complete or DRIFT_MAX_ATTEMPTS
   * attempts failed. A changed desired state discards old partial reads once. Logs carry codes and counts only.
   */
  private async runDrift(now: number, recheck = false): Promise<{ outcome: string; calls: number }> {
    const configured = analyticsConfigured(this.env);
    let doc = storedDrift(this.doc<DriftDoc>('drift'));
    let pending = storedRun(this.doc<DriftRunDoc>('drift_run'));
    const contextChanged =
      doc.desired_hash !== this.desiredHash || (pending !== null && pending.desired_hash !== this.desiredHash);
    if (contextChanged) {
      recheck ||= doc.checked_at !== null || doc.last_run_day !== null || pending !== null;
      // Keep the last completed result and audit cursor while replacing the obsolete scheduling context.
      doc = { ...doc, desired_hash: this.desiredHash, last_run_day: null, running_day: null };
      this.putDoc('drift', doc, now);
      this.deleteDoc('drift_run');
      pending = null;
    }
    let plan = driftPlan(now, pending, doc, configured, recheck);
    if (plan.kind === 'abandon') {
      // A run of an earlier day did not finish: that day failed, unless it already completed or gave up (failedDoc).
      doc = failedDoc(
        doc,
        plan.run,
        { code: 'incomplete', step: plan.run.account === null ? 'account' : 'script' },
        now,
        true,
      );
      this.putDoc('drift', doc, now);
      this.deleteDoc('drift_run');
      plan = driftPlan(now, null, doc, configured, recheck);
    }
    if (plan.kind !== 'start' && plan.kind !== 'continue') return { outcome: 'idle', calls: 0 };
    const run = plan.kind === 'start' ? newDriftRun(now, doc, this.desiredHash) : plan.run;
    const result = await advanceRun(
      run,
      (this.env.CF_ANALYTICS_TOKEN ?? '').trim(),
      this.env.ACCOUNT_ID,
      (url, init) => globalThis.fetch(url, init),
      this.desired,
    );
    if (result.run.account !== null && (run.account === null || runComplete(result.run))) {
      this.putDoc(
        'cf_scripts',
        withLiveInventory(this.doc<CfScriptsDoc>('cf_scripts'), result.run.account.scripts, now),
        now,
      );
    }
    let outcome: string;
    if (runComplete(result.run)) {
      doc = completedDoc(doc, result.run, now, this.desired);
      this.deleteDoc('drift_run');
      outcome = configurationFindings(doc.counts) === 0 ? 'ok' : 'drift';
    } else if (result.error !== null && attemptsExhausted(result.run)) {
      doc = failedDoc(doc, result.run, result.error, now, true);
      this.deleteDoc('drift_run');
      outcome = result.error.code;
    } else if (runTooLarge(result.run)) {
      // More live names than one state row holds (far beyond this account): give the day up.
      doc = failedDoc(doc, result.run, { code: 'too_large', step: 'script' }, now, true);
      this.deleteDoc('drift_run');
      outcome = 'too_large';
    } else {
      doc =
        result.error === null
          ? { ...doc, running_day: result.run.day }
          : failedDoc(doc, result.run, result.error, now, false);
      this.putDoc('drift_run', result.run, now);
      outcome = result.error === null ? 'running' : `retry:${result.error.code}`;
    }
    this.putDoc('drift', doc, now);
    console.log(
      JSON.stringify({
        event: 'drift',
        outcome,
        calls: result.calls,
        findings: totalFindings(doc.counts),
        failed_days: doc.consecutive_failed_days,
      }),
    );
    return { outcome, calls: result.calls };
  }

  /**
   * Whether the guard lists `app`: registered for it and not known to lack the capability (an app not polled yet is
   * listed). Every guard listing uses this, so what the owner sees is what the guard acts on.
   */
  private canGuard(app: OpsApp): boolean {
    return GUARD_APPS.includes(app) && this.statusDoc(app).status?.capabilities.includes('guard') !== false;
  }

  /** Aggregate only the actual per-service targets; normal owner overrides can suppress every shed. */
  private summaryDesired(now: number): DesiredGuard {
    const targets = GUARD_APPS.filter((app) => this.canGuard(app)).map((app) => this.currentDesired(now, app));
    return (
      targets.find((target) => target.level === 'shed' && target.source === 'auto') ??
      targets.find((target) => target.level === 'shed') ?? { ...this.autoDesired(now), level: 'normal', until: null }
    );
  }

  /** The automatic rule's target alone, before any app's owner override. */
  private autoDesired(now: number): DesiredGuard {
    return desiredGuard(now, this.doc<AutoGuard>('guard'), null);
  }

  /** One app's target: its owner override while that holds, else the automatic rule. */
  private currentDesired(now: number, app: OpsApp): DesiredGuard {
    return desiredGuard(now, this.doc<AutoGuard>('guard'), this.doc<GuardOverrideDoc>(`guard_override:${app}`));
  }

  private activePlan(): QuotaPlan {
    return (this.doc<MetaDoc>('meta') ?? NO_META).quota_plan ?? 'free';
  }

  private billingAnchorDay(): number {
    return (this.doc<MetaDoc>('meta') ?? NO_META).billing_anchor_day ?? PAID_BILLING_ANCHOR_DAY;
  }

  private activeRows(usage: UsageDoc): QuotaRow[] {
    return this.activePlan() === 'paid' && usage.paid_rows !== undefined ? usage.paid_rows : usage.rows;
  }

  private activeUsage(usage: UsageDoc): UsageDoc {
    const rows = this.activeRows(usage);
    return rows === usage.rows ? usage : { ...usage, rows };
  }

  private async runGuard(
    now: number,
    observed: Record<OpsApp, OpsStatus | null>,
  ): Promise<{ desired: DesiredGuard; calls: number }> {
    const usage = this.doc<UsageDoc>('usage');
    const auto = evaluateAuto(now, usage === null ? null : this.activeUsage(usage), this.doc<AutoGuard>('guard'));
    this.putDoc('guard', auto, now);
    const calls = await this.applyGuard(
      now,
      perApp((app) => observed[app]?.guard ?? null),
    );
    return { desired: this.autoDesired(now), calls };
  }

  /** setGuard on each guarded app that supports it and needs it (§5.3 "Applying"), in parallel. */
  private async applyGuard(
    now: number,
    observed: Record<OpsApp, GuardState | null>,
    only: OpsApp | null = null,
  ): Promise<number> {
    const inputs = perApp((app) => guardInput(this.currentDesired(now, app), now));
    const targets = GUARD_APPS.filter((app) => {
      const status = this.statusDoc(app).status;
      return (
        (only === null || only === app) &&
        status !== null &&
        status.capabilities.includes('guard') &&
        needsApply(inputs[app], this.applied(app), observed[app])
      );
    });
    // An app that needs no call has nothing pending: earlier failures (for a level no longer wanted,
    // or already in place) stop counting.
    for (const app of OPS_APPS) {
      if (targets.includes(app) || (only !== null && app !== only)) continue;
      const applied = this.applied(app);
      const next = settled(applied);
      if (next !== applied) this.saveApplied(app, next);
    }
    const results = await Promise.all(
      targets.map(async (app) => [app, await opsSetGuard(this.env, app, inputs[app])] as const),
    );
    for (const [app, result] of results) {
      const previous = this.applied(app);
      this.saveApplied(
        app,
        result.ok
          ? { input: inputs[app], state: result.value, last_call_at: now, last_error: null, consecutive_failures: 0 }
          : {
              ...previous,
              last_call_at: now,
              last_error: result.code,
              consecutive_failures: previous.consecutive_failures + 1,
            },
      );
    }
    return targets.length;
  }

  /**
   * Advances the active run, or starts the day's scheduled run when due (§5.4). While the canary is
   * switched off, a queued run is still polled to its verdict (so a Todofy rollback can wait for it),
   * a run not yet queued ends without another start call, and no new run starts.
   */
  private async runCanary(now: number, scheduled: boolean): Promise<string> {
    const found = this.activeRun();
    const active = found !== null && !canaryEnabled(this.env) ? holdWhenDisabled(found, now) : found;
    if (active !== null) {
      const run = await this.advance(active, now);
      this.saveRun(run);
      return run.phase === 'done' ? `${run.outcome ?? 'done'}:${run.code ?? ''}` : run.phase;
    }
    if (!canaryEnabled(this.env)) return 'disabled';
    const day = utcDay(now);
    if (!scheduled || new Date(now).getUTCHours() < canaryHour(this.env) || this.scheduledExists(day)) return 'idle';
    const run = await this.advance(newRun(scheduledRunId(now), 'scheduled', now), now);
    this.saveRun(run);
    return `scheduled:${run.phase}`;
  }

  /** At most one call per phase (two when a delivery completes and the result is read at once). */
  private async advance(run: CanaryRecord, now: number): Promise<CanaryRecord> {
    switch (run.phase) {
      case 'starting': {
        const mh = this.statusDoc('mail-hero');
        const td = this.statusDoc('todofy');
        const pre = startPrecondition(mh, td, now);
        if (pre.kind === 'skip') return finish(run, 'skipped', 'start', pre.code, now);
        const next =
          pre.kind === 'wait'
            ? waitForStatus(run)
            : applyStart(run, await opsStartCanary(this.env, { run_id: run.run_id }), now);
        return applyDeadline(next, now);
      }
      case 'delivering': {
        const next = applyDelivery(run, await opsCanaryDelivery(this.env, run.event_id ?? ''), now);
        if (next.phase === 'consuming')
          return applyResult(next, await opsCanaryResult(this.env, run.event_id ?? ''), now);
        return applyDeadline(next, now);
      }
      case 'consuming':
        return applyDeadline(applyResult(run, await opsCanaryResult(this.env, run.event_id ?? ''), now), now);
      case 'done':
        return run;
    }
  }

  /** This tick's conditions; a digest run (`refreshWatch`) first moves the capabilities' clocks on the same statuses. */
  private digestCandidates(now: number, lastTickAt: number | null, refreshWatch = false): Candidate[] {
    const usage = this.doc<UsageDoc>('usage') ?? NO_USAGE;
    const apps = perApp((app) => this.statusDoc(app));
    const probed = this.probedStatuses();
    const stored = storedWatch(this.doc<unknown>(CAPABILITY_WATCH_KEY));
    return candidates({
      now,
      usage: {
        configured: analyticsConfigured(this.env),
        fresh: usageFresh(usage, now),
        rows: this.activeRows(usage),
        fetched_at: usage.fetched_at,
        consecutive_failures: usage.consecutive_failures,
        last_http_status: usage.last_http_status,
        plan: this.activePlan(),
      },
      desired: this.summaryDesired(now),
      guardFailures: perApp((app) => this.applied(app).consecutive_failures),
      latestFinished: this.latestFinished(),
      lastTickAt,
      apps,
      probed,
      drift: { configured: analyticsConfigured(this.env), doc: storedDrift(this.doc<DriftDoc>('drift')) },
      backup: backupStatus(this.ctx.storage, this.env.HOME_BACKUPS).facts,
      actions: storedActions(this.doc<unknown>('actions')),
      usageHistory: this.todaysForecast(now),
      secondCopy: this.secondCopyFacts(),
      drill: drillRecord(this.ctx.storage.kv),
      vault: { copy: vaultCopy(this.env.VAULT_FINGERPRINTS), home: this.homeCredentials },
      capabilityWatch: refreshWatch ? this.refreshCapabilityWatch(stored, { ...probed, ...apps }, now) : stored,
      capabilityReports: this.capabilities,
    });
  }

  /**
   * The declared capabilities' clocks after the statuses Home now keeps (capability-report.ts nextWatch), stored when
   * they change: each digest run starts the clock of a capability a fresh status does not report and drops the clock
   * of one it reports.
   */
  private refreshCapabilityWatch(
    watch: CapabilityWatch,
    statuses: Readonly<Record<string, StatusDoc>>,
    now: number,
  ): CapabilityWatch {
    const next = nextWatch(watch, statuses, now, STATUS_SIGNAL_MAX_AGE_MS, this.capabilities);
    if (JSON.stringify(next) !== JSON.stringify(watch)) this.putDoc(CAPABILITY_WATCH_KEY, next, now);
    return next;
  }

  /**
   * The usage history's judgements at `now` (usage-history.ts): yesterday's anomalies of every line and, on a fresh read,
   * the forecasts of the active plan's monthly rows; stored for the digest, the brief and the reads of the day.
   */
  private refreshForecast(now: number): void {
    const usage = this.doc<UsageDoc>('usage') ?? NO_USAGE;
    const plan = this.activePlan();
    this.putDoc(
      USAGE_FORECAST_KEY,
      this.usageHistory.forecast(usage, plan, this.activeRows(usage), usageFresh(usage, now), now),
      now,
    );
  }

  /** The judgements computed today, or null (none since the UTC day began: a tick computes them first). */
  private todaysForecast(now: number): ForecastDoc | null {
    const doc = this.doc<ForecastDoc>(USAGE_FORECAST_KEY);
    return doc !== null && doc.day === utcDay(now) ? doc : null;
  }

  /**
   * Builds raw facts, records their attention episodes and stores them as the digest's items; Home's reminder
   * dispositions apply when the items are read. Nothing is sent: the items reach the owner on Home's pages and
   * through the attention sequence (readHome).
   */
  private runDigest(now: number, lastTickAt: number | null): { items: number } {
    const list = this.digestCandidates(now, lastTickAt, true);
    const firstSeen = this.syncSince(list.map(itemKey), now);
    const rawItems = finalizeItems(list, firstSeen, now, ATTENTION_ROW_LIMIT);
    // Records the attention episodes of this tick's conditions (the strip's sequence).
    const { resolved, observed } = this.projectAttention(now, { lastTickAt, candidates: list, items: rawItems });
    const own =
      this.policyState === null
        ? []
        : [
            ...policyConditions(this.policyState),
            ...guardConditions(
              this.guardSwitches,
              <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) =>
                this.rows<T>(query, ...bindings),
              this.policyState,
              now,
            ),
            ...(this.policyState.status === 'approved' ? this.verifyDue(now) : []),
            ...renewalConditions(this.policyState, now),
          ];
    this.projectInbox(now, [...rawItems, ...observedConditions(observed), ...own], resolved);
    const doc: DigestDoc = { items: rawItems };
    this.putDoc('digest', doc, now);
    return { items: this.undismissed(rawItems).length };
  }

  /**
   * The verification-due conditions at `now` (verify-due.ts), from the backups the overview reads (each app's stored
   * status and HomeState's KV, no call and no second copy); none when they cannot be read, so the digest goes on.
   */
  private verifyDue(now: number): InboxCondition[] {
    try {
      const overview = backupOverview(
        this.registry,
        this.statusDocs(),
        backupStatusView(this.ctx.storage, this.env.HOME_BACKUPS, null, now, { restore: false }),
      );
      return verifyDueConditions(this.registry, overview, now);
    } catch {
      return [];
    }
  }

  /**
   * The inbox's items from the digest's conditions, the strip's observed reasons and Home's own conditions of its policy
   * and its guardrails (items/project.ts), an absent one recovered by the strip's own `resolved` (projectAttention's,
   * with the same present conditions), the policy's once a valid policy is loaded, the guardrails' by Home's own state
   * (guardrails/conditions.ts), a Newsletter batch's once a fresh status shows none of its own records left (the strip's
   * rule keeps a batch for its dismissal, attention-state.ts newsletterBatchCleared). An item whose condition recovered
   * and stayed away is closed (project.ts), a security item excepted. It writes nothing the strip or readHome read; a
   * failure writes nothing and the digest goes on.
   */
  private projectInbox(
    now: number,
    items: readonly InboxCondition[],
    resolved: (condition: AttentionCondition) => boolean,
  ): void {
    const recovered = (app: string, code: string): boolean =>
      app === 'dashboard' && code === POLICY_INVALID_CODE
        ? (this.policyState?.policy ?? null) !== null
        : app === 'dashboard' && GUARD_CODES.includes(code)
          ? true
          : code === VERIFY_DUE_CODE || (app === 'dashboard' && code === RENEWAL_CODE)
            ? true
            : app === 'newsletter' && NEWSLETTER_BATCH_CODES.includes(code)
              ? this.newsletterBatchRecovered(code, now)
              : resolved({ source: app, code, target: targetOf(app, code, this.registry) });
    const policy = this.policyState?.policy ?? null;
    const lastFull = this.inbox.lastFullRead();
    const closable = (item: Item): boolean => recoveredClosable(policy, lastFull, item);
    try {
      const result = projectItems(this.inbox, items, now, recovered, closable);
      if (result.created + result.reopened + result.unavailable + result.recovered > 0)
        console.log(JSON.stringify({ event: 'items', ...result }));
    } catch {
      console.log(JSON.stringify({ event: 'items', outcome: 'exception' }));
    }
  }

  /**
   * The probes that are due (design-v2.md §3), in parallel: one GET each at most, never
   * more often than PROBE_MIN_INTERVAL_SECONDS (a refresh's probe stands in for the tick's).
   */
  private async pollProbes(now: number): Promise<Record<string, string>> {
    const due = this.probed.filter((probe) => probeDue(this.doc<ProbeDoc>(`probe:${probe.id}`), now));
    const results = await Promise.all(
      due.map(async (probe) => [probe, await probeUrl(probe, undefined, undefined, asAnyStatus)] as const),
    );
    const summary: Record<string, string> = {};
    for (const [probe, result] of results) {
      this.putDoc(`probe:${probe.id}`, nextProbeDoc(this.doc<ProbeDoc>(`probe:${probe.id}`), result, now), now);
      summary[probe.id] = result.ok ? 'ok' : (result.error ?? 'failed');
    }
    return summary;
  }

  /** Probe documents of entries that are no longer probed (registry change, `enabled: false`). */
  private dropOrphanProbes(): void {
    const keep = new Set(this.probed.map((probe) => `probe:${probe.id}`));
    const keys = this.ctx.storage.sql
      .exec<{ key: string }>("SELECT key FROM state WHERE key >= 'probe:' AND key < 'probe;'")
      .toArray();
    for (const { key } of keys) if (!keep.has(key)) this.deleteDoc(key);
  }

  private bumpRev(now: number): void {
    const meta = this.doc<MetaDoc>('meta') ?? NO_META;
    this.putDoc('meta', { ...meta, rev: (meta.rev ?? 0) + 1 }, now);
  }

  /**
   * A refresh of a scope (RefreshHomeView, RefreshCloudflareView); true when something was fetched. home: due statuses (10 min each) and
   * probes; cloudflare: GraphQL and one bounded drift batch (60 s). Each scope at most once per minute; the digest items are
   * rebuilt from the new data.
   */
  private async refreshScope(scope: 'home' | 'cloudflare', now: number): Promise<boolean> {
    const meta = this.doc<MetaDoc>('meta') ?? NO_META;
    const last = scope === 'home' ? meta.last_refresh_home_at : meta.last_refresh_cloudflare_at;
    const min = scope === 'home' ? REFRESH_MIN_MS : CLOUDFLARE_REFRESH_MIN_MS;
    if (last != null && now - last < min && now >= last) return false;
    if (scope === 'home') {
      const statuses = OPS_APPS.filter((app) => statusDue(this.statusDoc(app), now));
      const probes = this.probed.filter((probe) => probeDue(this.doc<ProbeDoc>(`probe:${probe.id}`), now));
      if (statuses.length === 0 && probes.length === 0) return false;
      await Promise.all([
        statuses.length > 0 ? this.pollStatuses(now, statuses) : Promise.resolve(),
        probes.length > 0 ? this.pollProbes(now) : Promise.resolve(),
      ]);
    } else {
      const usage = this.doc<UsageDoc>('usage') ?? NO_USAGE;
      const due =
        analyticsConfigured(this.env) &&
        (usage.last_attempt_at === null ||
          now - usage.last_attempt_at >= CLOUDFLARE_REFRESH_MIN_MS ||
          now < usage.last_attempt_at);
      if (due) {
        await this.pollUsage(now);
        this.refreshForecast(now);
      }
      const drift = await this.runDrift(now, true);
      if (!due && drift.calls === 0) return false;
    }
    this.runDigest(now, meta.last_tick_at);
    const current = this.doc<MetaDoc>('meta') ?? NO_META;
    const stamp = scope === 'home' ? { last_refresh_home_at: now } : { last_refresh_cloudflare_at: now };
    this.putDoc('meta', { ...current, ...stamp, rev: (current.rev ?? 0) + 1 }, now);
    console.log(JSON.stringify({ event: 'v2_refresh', scope }));
    return true;
  }

  // ---- v2 views -----------------------------------------------------------------------------------

  /** Everything the evaluation reads (evaluate.ts), from the tables. */
  private evalInput(now: number): EvalInput {
    const meta = this.doc<MetaDoc>('meta') ?? NO_META;
    return {
      now,
      lastTickAt: meta.last_tick_at,
      analyticsConfigured: analyticsConfigured(this.env),
      statuses: this.statusDocs(),
      probes: Object.fromEntries(
        this.probed.flatMap((probe) => {
          const doc = this.doc<ProbeDoc>(`probe:${probe.id}`);
          return doc === null ? [] : [[probe.id, doc] as const];
        }),
      ),
      scripts: this.doc<CfScriptsDoc>('cf_scripts'),
      canaryRecent: this.recentRuns(),
    };
  }

  /** Every app status Home keeps, by entry id: each ops_v1 app's, and each `body: 'ops_v1'` probe's (probedStatuses). */
  private statusDocs(): Record<string, StatusDoc> {
    return { ...this.probedStatuses(), ...Object.fromEntries(OPS_APPS.map((app) => [app, this.statusDoc(app)])) };
  }

  /** The statuses read from probe answers (`body: 'ops_v1'`, an app Home cannot bind), by entry id. */
  private probedStatuses(): Record<string, StatusDoc> {
    return Object.fromEntries(
      this.probed.flatMap((probe) =>
        probe.body === 'ops_v1' ? [[probe.id, probeStatusDoc(this.doc<ProbeDoc>(`probe:${probe.id}`))] as const] : [],
      ),
    );
  }

  /** Full cached conditions before the Ops view's 20-item bound. No provider call. */
  private currentItems(now: number, list: readonly Candidate[]): OpsReportItem[] {
    const cached = this.readCache?.get('#attention_since') as Map<string, number> | undefined;
    const since =
      cached ??
      new Map(
        this.rows<{ key: string; since: number }>('SELECT key,since FROM item_since').map((row) => [
          row.key,
          row.since,
        ]),
      );
    this.readCache?.set('#attention_since', since);
    return finalizeItems(list, since, now, ATTENTION_ROW_LIMIT);
  }

  /**
   * Build all raw explanations first; filtering sooner would recreate a dismissed item as "observed". Answers the
   * strip's `resolved` too, the recovery rule the inbox shares (projectInbox).
   */
  private projectAttention(
    now: number,
    options: AttentionOptions = {},
  ): {
    attention: Attention;
    badges: Badges;
    resolved: (condition: AttentionCondition) => boolean;
    observed: readonly AttentionItem[];
  } {
    const { lastTickAt, neverRan = false } = options;
    const tickAt = lastTickAt === undefined ? (this.doc<MetaDoc>('meta') ?? NO_META).last_tick_at : lastTickAt;
    const list = options.candidates ?? this.digestCandidates(now, tickAt);
    const items = neverRan ? [] : (options.items ?? this.currentItems(now, list));
    const evaluation = this.evalInput(now);
    const raw = attentionView(
      {
        now,
        neverRan,
        items,
        canaryEnabled: canaryEnabled(this.env),
        desired: this.summaryDesired(now),
        ownerShedApps: GUARD_APPS.filter((app) => {
          const target = this.currentDesired(now, app);
          return this.canGuard(app) && target.level === 'shed' && target.source === 'owner';
        }),
        statuses: evaluation.statuses,
        ...(neverRan ? {} : { evaluation }),
      },
      this.registry,
    );
    const active = new Set([...list.map(itemKey), ...raw.attention.items.map(itemKey)]);
    const resolved = (condition: AttentionCondition): boolean =>
      this.attentionResolved(condition, now, tickAt, active, evaluation);
    // The observed reasons before the owner's dismissals: the inbox keeps its own dispositions.
    const observed = raw.attention.items.filter((item) => item.observed !== undefined);
    return { ...this.attentionState.project(raw.attention, now, resolved), resolved, observed };
  }

  /** The digest items the owner has not dismissed: what the Ops view's digest lists. */
  private undismissed(items: readonly OpsReportItem[]): OpsReportItem[] {
    return items.filter(
      (item) => !this.attentionState.isDismissed({ ...item, target: targetOf(item.source, item.code, this.registry) }),
    );
  }

  /** Whether a Newsletter batch item's records are gone, by a fresh and successful status read (projectInbox). */
  private newsletterBatchRecovered(code: string, now: number): boolean {
    const doc = this.statusDoc('newsletter'),
      status = freshStatus(doc, now);
    return doc.ok === true && status !== null && newsletterBatchCleared(code, status.counters);
  }

  /** A missing/unavailable source is not evidence that its prior business condition recovered. */
  private attentionResolved(
    condition: AttentionCondition,
    now: number,
    tickAt: number | null,
    active: ReadonlySet<string>,
    evaluation: EvalInput,
  ): boolean {
    const code = condition.code === 'unreachable' ? 'app_unreachable' : condition.code;
    const scriptsFresh =
      evaluation.scripts !== null &&
      usageFresh({ fetched_at: evaluation.scripts.observed_at, day: evaluation.scripts.day, rows: [] }, now);
    if (condition.target.script !== undefined) {
      return (
        scriptsFresh &&
        workerRows(evaluation.scripts, now, this.registry).some(
          (row) => row.script === condition.target.script && row.level === 'ok',
        )
      );
    }
    if (active.has(`${condition.source}:${code}`)) return false;
    const probe = evaluation.probes[condition.source];
    // A probe's failure (a public_http entry's, or the one beside an app's status) resolves only with a passing probe.
    const probeFailed = PROBE_ERRORS.includes(condition.code);
    if (probeFailed && probe !== undefined) return probe.ok && now - probe.checked_at <= 60 * MINUTE_MS;
    // A probed tile's error rate (an app's too) resolves only with fresh analytics, never with its Ops answer.
    if (condition.code === 'error_rate') return scriptsFresh;
    if (OPS_APPS.includes(condition.source as OpsApp)) {
      const app = condition.source as OpsApp,
        doc = evaluation.statuses[app],
        status = freshStatus(doc, now);
      if (doc?.ok !== true || status === null) return false;
      // Stable batches retain their disposition even through a temporary zero count.
      if (NEWSLETTER_BATCH_CODES.includes(condition.code))
        return status.counters.unknown_revision === undefined && status.counters.unknown_count === 0;
      if (condition.code === 'guard_apply_failed')
        return this.applied(app).last_call_at !== null && this.applied(app).consecutive_failures === 0;
      if (
        status.health === 'down' ||
        status.signals.some(
          (signal) =>
            signal.code.endsWith('_unavailable') ||
            ['host_never_seen', 'host_stale', 'host_missing'].includes(signal.code),
        )
      )
        return false;
      return true;
    }
    if (condition.code.startsWith('drift_') || condition.code === 'config_drift') {
      const drift = storedDrift(this.doc<DriftDoc>('drift'));
      const fresh = drift.checked_at !== null && now - drift.checked_at <= 48 * HOUR_MS && drift.last_error === null;
      return (
        fresh &&
        (condition.code === 'config_drift'
          ? configurationFindings(drift.counts) === 0
          : drift.consecutive_failed_days === 0)
      );
    }
    if (condition.source === 'cloudflare' || condition.code.startsWith('usage_')) {
      const usage = this.doc<UsageDoc>('usage') ?? NO_USAGE;
      return usage.consecutive_failures === 0 && usageFresh(usage, now);
    }
    if (condition.source === 'dashboard' && ACTIONS_CODES.includes(condition.code))
      return actionsResolved(storedActions(this.doc<unknown>('actions')), condition.code);
    if (condition.source === 'dashboard') return tickAt !== null && now - tickAt <= 75 * MINUTE_MS;
    return probe?.ok === true && now - probe.checked_at <= 60 * MINUTE_MS;
  }

  /** The shared part of every view: attention strip, badges, freshness and this scope's refresh times. */
  private shellFor(view: ViewId, now: number, refreshed: boolean): ShellFields {
    const meta = this.doc<MetaDoc>('meta') ?? NO_META;
    const homeAt = meta.last_refresh_home_at ?? null;
    const cloudflareAt = meta.last_refresh_cloudflare_at ?? null;
    const neverRan =
      meta.last_tick_at === null && meta.last_refresh_at === null && homeAt === null && cloudflareAt === null;
    const { attention, badges } = this.projectAttention(now, { lastTickAt: meta.last_tick_at, neverRan });
    let lastRefreshAt: number | null;
    let nextRefreshAt: number;
    if (view === 'home') {
      lastRefreshAt = homeAt;
      const dues = [
        ...OPS_APPS.map((app) => {
          const checked = this.statusDoc(app).checked_at;
          return checked === null ? now : checked + STATUS_REFRESH_MS;
        }),
        ...this.probed.map((probe) => {
          const checked = this.doc<ProbeDoc>(`probe:${probe.id}`)?.checked_at;
          return checked === undefined ? now : checked + PROBE_MIN_MS;
        }),
      ];
      nextRefreshAt = Math.max(Math.min(...dues), homeAt === null ? now : homeAt + REFRESH_MIN_MS);
    } else if (view === 'cloudflare') {
      lastRefreshAt = cloudflareAt;
      const attempt = (this.doc<UsageDoc>('usage') ?? NO_USAGE).last_attempt_at;
      nextRefreshAt = Math.max(
        attempt === null ? now : attempt + CLOUDFLARE_REFRESH_MIN_MS,
        cloudflareAt === null ? now : cloudflareAt + CLOUDFLARE_REFRESH_MIN_MS,
      );
    } else {
      lastRefreshAt = homeAt === null ? cloudflareAt : cloudflareAt === null ? homeAt : Math.max(homeAt, cloudflareAt);
      nextRefreshAt = now;
    }
    return shell({
      now,
      rev: meta.rev ?? 0,
      build: buildSha(this.env),
      attention,
      badges,
      lastTickAt: meta.last_tick_at,
      lastRefreshAt,
      nextRefreshAt,
      refreshed,
    });
  }

  /** One v2 view from the tables (synchronous: no call interleaves while it reads). */
  private buildView(view: ViewId, now: number, refreshed: boolean): ShellFields {
    this.readCache = new Map();
    try {
      const base = this.shellFor(view, now, refreshed);
      switch (view) {
        case 'home':
          return homeResponse(base, this.evalInput(now), this.usageView(now), this.summaryDesired(now), this.registry);
        case 'flows':
          return flowsResponse(base, this.evalInput(now), this.canaryView(now), this.registry);
        case 'cloudflare':
          return cloudflareResponse(
            base,
            now,
            this.usageView(now),
            this.doc<UsageDoc>('usage') ?? NO_USAGE,
            this.doc<CfScriptsDoc>('cf_scripts'),
            this.guardView(now),
            driftView(storedDrift(this.doc<DriftDoc>('drift')), analyticsConfigured(this.env), now, this.desired),
            this.registry,
          );
        case 'ops': {
          const digest = this.doc<DigestDoc>('digest') ?? NO_DIGEST;
          return opsResponse(
            base,
            this.guardView(now),
            this.canaryView(now),
            this.digestView(digest),
            this.statusDocs(),
            this.registry,
          );
        }
      }
    } finally {
      this.readCache = null;
    }
  }

  // ---- parts of the v2 views ----------------------------------------------------------------------

  private usageView(now: number): Usage {
    const usage = this.doc<UsageDoc>('usage') ?? NO_USAGE;
    const plan = this.activePlan();
    const rows = this.activeRows(usage);
    const alternateRows = plan === 'paid' ? usage.rows : (usage.paid_rows ?? []);
    const period = billingPeriod(now, this.billingAnchorDay());
    const status: Usage['status'] = !analyticsConfigured(this.env)
      ? 'not_configured'
      : usage.fetched_at === null
        ? 'unavailable'
        : usageFresh(usage, now)
          ? 'ok'
          : 'stale';
    return {
      status,
      fetched_at: isoOrNull(usage.fetched_at),
      day: usage.day,
      month: usage.month,
      last_error: usage.last_error,
      last_error_at: isoOrNull(usage.last_error_at),
      consecutive_failures: usage.consecutive_failures,
      rows,
      unclassified_r2_operations: usage.unclassified_r2_operations,
      plan,
      ...(alternateRows.length > 0 ? { alternate_rows: alternateRows } : {}),
      billing_period_start: usage.billing_period_start ?? period.startDay,
      billing_period_end: usage.billing_period_end ?? period.endDay,
    };
  }

  private guardView(now: number): GuardView {
    const desired = this.autoDesired(now);
    const appView = (app: OpsApp): GuardAppView => {
      const applied = this.applied(app);
      const status = this.statusDoc(app);
      const seen = status.status;
      const fromStatus =
        seen !== null &&
        status.status_at !== null &&
        (applied.last_call_at === null || status.status_at > applied.last_call_at);
      const owner = activeOverride(this.doc<GuardOverrideDoc>(`guard_override:${app}`), now);
      const wanted = this.currentDesired(now, app);
      return {
        state: fromStatus ? seen.guard : applied.state,
        last_call_at: isoOrNull(applied.last_call_at),
        last_error: applied.last_error,
        desired: { level: wanted.level, reason: wanted.reason, until: isoOrNull(wanted.until), source: wanted.source },
        ...(owner === null
          ? {}
          : { override: { level: owner.level, until: iso(owner.until), set_at: iso(owner.set_at) } }),
      };
    };
    return {
      desired: {
        level: desired.level,
        reason: desired.reason,
        until: isoOrNull(desired.until),
        source: desired.source,
      },
      // Deprecated: overrides are per app (apps[].override) since 2026-10-04, so there is no global one.
      override: null,
      thresholds: { shed_percent: GUARD_SHED_PERCENT, clear_percent: GUARD_CLEAR_PERCENT },
      apps: Object.fromEntries(GUARD_APPS.filter((app) => this.canGuard(app)).map((app) => [app, appView(app)])),
    };
  }

  private canaryView(now: number): CanaryState {
    const day = utcDay(now);
    const recent = this.recentRuns();
    const active = this.activeRun();
    const today = recent.find((run) => run.day === day) ?? null;
    const hour = canaryHour(this.env);
    const enabled = canaryEnabled(this.env);
    return {
      enabled,
      hour_utc: hour,
      next_scheduled_at: enabled ? iso(nextScheduledAt(now, hour, this.scheduledExists(day))) : null,
      today: today === null ? null : runView(today),
      active: active === null ? null : runView(active),
      recent: recent.map(runView),
      manual_today: this.manualCount(day),
      manual_limit: CANARY_MANUAL_PER_DAY,
    };
  }

  /** The ops view's digest: its items; the retired daily task's fields stay neutral (Home creates no task). */
  private digestView(digest: DigestDoc): Digest {
    const drift = analyticsConfigured(this.env) ? configurationDrift(storedDrift(this.doc<DriftDoc>('drift'))) : null;
    // An older digest may still contain the audit-only warning until the next tick rebuilds it.
    const items = digest.items.flatMap((item) => {
      if (item.source !== 'dashboard' || item.code !== 'config_drift') return [item];
      return drift === null ? [] : [{ ...item, metrics: drift.metrics }];
    });
    return {
      items: this.undismissed(items).slice(0, 20),
      enabled: false,
      last_sent_at: null,
      last_generated_at: null,
      last_receipt: null,
      last_error: null,
      next_due_at: null,
    };
  }

  // ---- storage ----------------------------------------------------------------------------------

  /** Runs `fn` after every earlier serialized call (service calls await, so input gates alone would interleave). */
  private serialize<T>(fn: () => T | Promise<T>): Promise<T> {
    const step = async (): Promise<T> => {
      await this.loadPolicy();
      return fn();
    };
    const run = this.chain.then(step, step);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /**
   * Reads the ops policy's secrets once per instance (a deploy changing them starts a new one), before the first
   * serialized call: a refused policy logs only its fixed code, never a value.
   */
  private loadPolicy(): Promise<void> {
    this.policyLoad ??= loadOpsPolicy(this.env, this.registry).then((state) => {
      // With Home's self-test rules and operations, in memory only (guardrails/selftest.ts).
      this.policyState = withSelftest(state);
      this.policyBounds = inboxPolicy(this.policyState);
      if (state.status === 'invalid')
        console.log(JSON.stringify({ event: 'ops_policy', outcome: 'OPS_POLICY_INVALID' }));
    });
    return this.policyLoad;
  }

  // The caller names the stored document's type (every key has one writer in this class).
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters
  private doc<T>(key: string): T | null {
    if (this.readCache?.has(key) === true) return this.readCache.get(key) as T | null;
    const row = this.rows<{ doc: string }>('SELECT doc FROM state WHERE key = ?', key)[0];
    const value = row === undefined ? null : (JSON.parse(row.doc) as T);
    this.readCache?.set(key, value);
    return value;
  }

  /** A query's rows, counted in `rowsRead` (the v2 views' read budget). */
  private rows<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]): T[] {
    const cursor = this.ctx.storage.sql.exec<T>(query, ...bindings);
    const rows = cursor.toArray();
    this.rowsRead += cursor.rowsRead;
    return rows;
  }

  /** The newest CANARY_RECENT_RUNS runs (once per view build). */
  private recentRuns(): CanaryRecord[] {
    const cached = this.readCache?.get('#recent_runs') as CanaryRecord[] | undefined;
    if (cached !== undefined) return cached;
    const runs = this.rows<CanaryRow>(
      'SELECT * FROM canary_runs ORDER BY created_at DESC LIMIT ?',
      CANARY_RECENT_RUNS,
    ).map(fromRow);
    this.readCache?.set('#recent_runs', runs);
    return runs;
  }

  private putDoc(key: string, value: unknown, now: number): void {
    this.ctx.storage.sql.exec(
      'INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at',
      key,
      JSON.stringify(value),
      now,
    );
  }

  private deleteDoc(key: string): void {
    this.ctx.storage.sql.exec('DELETE FROM state WHERE key = ?', key);
  }

  private statusDoc(app: OpsApp): StatusDoc {
    return this.doc<StatusDoc>(`status:${app}`) ?? NO_STATUS;
  }

  private applied(app: OpsApp): AppliedGuard {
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

  private saveApplied(app: OpsApp, applied: AppliedGuard): void {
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

  private activeRun(): CanaryRecord | null {
    const row = this.rows<CanaryRow>(
      "SELECT * FROM canary_runs WHERE phase != 'done' ORDER BY created_at DESC LIMIT 1",
    )[0];
    return row === undefined ? null : fromRow(row);
  }

  private latestFinished(): CanaryRecord | null {
    const row = this.ctx.storage.sql
      .exec<CanaryRow>('SELECT * FROM canary_runs WHERE finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1')
      .toArray()[0];
    return row === undefined ? null : fromRow(row);
  }

  /** The owner's manual runs of `day` (RunCanary): the queue's own canaries are counted apart (queueCanaries). */
  private manualCount(day: string): number {
    const row = this.rows<{ n: number }>(
      `SELECT count(*) AS n FROM canary_runs WHERE day = ? AND kind = 'manual' AND run_id NOT GLOB '${QUEUE_CANARY_PREFIX}*'`,
      day,
    )[0];
    return row?.n ?? 0;
  }

  /** The queue's canary runs of `day` (`canary_run`). */
  private queueCanaries(day: string): number {
    const row = this.rows<{ n: number }>(
      `SELECT count(*) AS n FROM canary_runs WHERE day = ? AND kind = 'manual' AND run_id GLOB '${QUEUE_CANARY_PREFIX}*'`,
      day,
    )[0];
    return row?.n ?? 0;
  }

  private scheduledExists(day: string): boolean {
    return this.rows("SELECT 1 AS found FROM canary_runs WHERE day = ? AND kind = 'scheduled' LIMIT 1", day).length > 0;
  }

  private runExists(runId: string): boolean {
    return this.ctx.storage.sql.exec('SELECT 1 FROM canary_runs WHERE run_id = ?', runId).toArray().length > 0;
  }

  private saveRun(run: CanaryRecord): void {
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
  private syncSince(keys: readonly string[], now: number): Map<string, number> {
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

/** A usage window's name (dashboard.ui.v1 UsageWindowName): the prefix and its id. */
const WINDOW_NAME_PREFIX = 'usageWindows/';

/** The guardrails' run ids (guardrails/tokens.ts newId): `op-` and a UUID, ops.catalog.v1's OpRunId and the website relay's request id. */
const QUEUE_RUN_PREFIX = 'op-';
/** The canary run of a queue run: `canary-op-<uuid>`, within ops-v1's RunId. */
const QUEUE_CANARY_PREFIX = `canary-${QUEUE_RUN_PREFIX}`;
function queueCanaryId(runId: string): string {
  return `canary-${runId}`;
}
/** The apps whose fresh statuses a canary's start needs (canary.ts startPrecondition). */
const CANARY_APPS: readonly OpsApp[] = ['mail-hero', 'todofy'];

/** A canary run as the queue reports it: under way until done, then ok, failed (its code) or skipped (refused). */
function canaryOutcome(run: CanaryRecord): RunOutcome {
  if (run.phase !== 'done') return { state: 'running', started_at: run.created_at };
  const times = { started_at: run.created_at, finished_at: run.finished_at };
  if (run.outcome === 'ok') return { state: 'succeeded', ...times };
  return { state: run.outcome === 'skipped' ? 'refused' : 'failed', code: run.code ?? 'canary_failed', ...times };
}

function fromRow(row: CanaryRow): CanaryRecord {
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
