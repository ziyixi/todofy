/** contracts/ops-v1 for Mail Hero (proto/ops/v1/ops.proto): what the `Ops` entrypoint (ops.ts) runs, and the Worker's
 * side of its ops.catalog.v1 runs (ops-catalog.ts). Kept free of `cloudflare:workers` so Node tests import it directly.
 *
 * Every answer is a generated message written by the wire codec (`toWire`), which checks the contract's rules
 * before a byte leaves: names are codes, metrics and counters numbers, the URL a plain https one. Inputs are read
 * strictly with the same rules (`fromWireArguments`). Content rule: nothing here reads a subject, address, body,
 * header, target URL or remote response. */
import { create, type MessageInitShape } from '@ziyixi/proto/protobuf';
import {
  CanaryDelivery_State,
  CanaryDeliverySchema,
  CanaryProducerService,
  file_ops_v1_ops,
  GuardLevel,
  GuardStateSchema,
  Health,
  OpsStatusSchema,
  Severity,
  SeveritySchema,
  SignalSchema,
  StartCanaryResult_State,
  StartCanaryResultSchema,
  type Signal,
} from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import {
  fieldRules,
  formatMatches,
  fromWire,
  fromWireArguments,
  toWire,
  wireEnum,
  WireJsonError,
} from '@ziyixi/proto/wire-json';
import type { Env } from './types.ts';
import { alertSignals, alertSnapshot, type AlertSnapshot } from './alerts.ts';
import { sendPauseUntil } from './api-common.ts';
import { backupStatus, withBackupWrite } from './backup.ts';
import { coordinatorRequest } from './capacity.ts';
import { canaryActionID, requestDelivery } from './pipeline.ts';
import { HttpError } from './security.ts';
import { isCode, parseGuardInput, timestamp } from './ops-guard.ts';
import { parseRunId, parseRunOpInput } from './ops-catalog.ts';
import { secondCopyOps } from './second-copy.ts';
import type { IntakeFacts } from './intake.ts';
import { mailMissed, sourceGap, type SourceGap } from './source-gap.ts';
import type { RestoreFacts } from './native-restore.ts';
import type { CopyFacts } from '@ziyixi/backup-copy';
import {
  jobRecords,
  OP_CATALOG_ERROR_CODES,
  opsCall,
  opsError,
  withSecretFingerprints,
  type StatusPart,
} from '@ziyixi/ops-kit';

type SeverityName = wire.Signal['severity'];
export const MAIL_HERO_CAPABILITIES = ['canary_producer', 'guard', 'op_catalog'] as const;
/** Every Ops method rejects only with an ops-v1 code (getOpRun also with `not_found`); a bug or provider error, which
 * may carry SQL or URLs, is `unavailable` (packages/ops-kit). */
export { OP_CATALOG_ERROR_CODES, opsCall };
const SEVERITY = wireEnum(SeveritySchema, Severity);
const RANK: Record<SeverityName, number> = { critical: 0, warning: 1, info: 2 };
/** The contract's bounds (proto/ops/v1/ops.proto), read where they are stated. */
const MAX_SIGNALS = fieldRules(OpsStatusSchema.field.signals).maxItems;
const MAX_METRICS = fieldRules(SignalSchema.field.metrics).maxItems;
const MAX_COUNTERS = fieldRules(OpsStatusSchema.field.counters).maxItems;
/** Mail Hero's own rule for PUBLIC_HOST: a lowercase DNS name (the URL it makes must still be a contract HttpsUrl). */
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** inbound_silent: no real mail saved for this long while Mail Hero forwards (36 hours). */
export const INBOUND_SILENCE_MS = 36 * 3_600_000;
/** The only D1 statement of status() beyond alertSnapshot's five (one row per alert code). */
export const ACTIVE_ALERTS_SQL = 'SELECT code,active_since FROM alerts WHERE active=1 LIMIT 16';
/** status() D1 statements: alertSnapshot (5) and ACTIVE_ALERTS_SQL (1). */
export const STATUS_MAX_D1_STATEMENTS = 6;

const forceSendPaused = (env: Pick<Env, 'FORCE_SEND_PAUSED'>) =>
  env.FORCE_SEND_PAUSED === 'true' || env.FORCE_SEND_PAUSED === '1';
/** The owner UI's URL: `https://<host>/` when the host is a DNS name and the URL keeps the contract's `HttpsUrl`. */
export function uiURL(host: unknown): string | null {
  if (typeof host !== 'string' || !HOST.test(host)) return null;
  const url = `https://${host}/`;
  return formatMatches(file_ops_v1_ops, 'HttpsUrl', url) ? url : null;
}
function limit(value: string | undefined, fallback: number): number | null {
  const number = Number(value ?? fallback);
  return Number.isSafeInteger(number) && number >= 1 ? number : null;
}
/** Numbers only, named by codes, at most `max` (in insertion order: the contract keeps it). */
function numbers(value: Record<string, unknown>, max: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, item] of Object.entries(value)) {
    if (Object.keys(out).length >= max) break;
    if (isCode(key) && typeof item === 'number' && Number.isFinite(item)) out[key] = item;
  }
  return out;
}
/** The request of a binding method, read strictly with the contract's rules; anything else is invalid_input. */
function request<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof WireJsonError) opsError('invalid_input');
    throw error;
  }
}

/** The coordinator's `GET /ops/status` (DO SQLite only). `pause`: pause_sending's hold in force (epoch ms). */
export interface CoordinatorOpsStatus {
  jobs_pending: number;
  jobs_failed: number;
  backup_active: boolean;
  capacity: { used_bytes: number; limit_bytes: number } | null;
  ingest_today: { messages: number; bytes: number };
  guard: wire.GuardState;
  pause?: { until: number; since: number } | null;
  /** The newest snapshot's second copy (second-copy.ts); not_configured without its binding. */
  second_copy?: CopyFacts;
  /** The daily snapshot's record (native-backup-runner.ts). */
  jobs?: StatusPart['jobs'];
  /** The rolling retention's hold on another lineage's snapshots (second-copy.ts retentionHold): its code and end. */
  second_copy_retention?: { code: string; until: number } | null;
  /** Today's intake by sender class, its refusals and the newest saved mail (intake.ts). */
  intake?: IntakeFacts;
  restore?: RestoreFacts | null;
}

export interface StatusInput {
  time: number;
  env: Pick<
    Env,
    'MAINTENANCE_MODE' | 'FORCE_SEND_PAUSED' | 'INGEST_DAILY_MESSAGE_LIMIT' | 'INGEST_DAILY_BYTE_LIMIT' | 'PUBLIC_HOST'
  >;
  /** null when a read failed: the status is then `down` with the single signal status_unavailable. */
  coordinator: CoordinatorOpsStatus | null;
  snapshot: AlertSnapshot | null;
  active: Array<{ code: string; active_since: string | null }> | null;
  /** What the source mailbox received since the last saved mail (source-gap.ts); null when not known. */
  gap?: SourceGap | null;
}

/**
 * The source's own silence and the coordinator's refusals: inbound_silent while Mail Hero forwards, critical once the
 * source mailbox received mail that never came (source-gap.ts), else a warning once no real mail was saved for
 * INBOUND_SILENCE_MS (from when it began counting, before the first); ingest_rejecting once a reservation was refused
 * today.
 */
function intakeSignals(
  { intake, gap }: { intake?: IntakeFacts | undefined; gap: SourceGap | null },
  forwarding: boolean,
  time: number,
): Array<[string, SeverityName, Record<string, number>]> {
  if (!intake) return [];
  const out: Array<[string, SeverityName, Record<string, number>]> = [];
  const quiet = time - (intake.last_saved_at ?? intake.since);
  const age = { age_seconds: Math.floor(quiet / 1000) };
  if (forwarding && mailMissed(gap, time)) out.push(['inbound_silent', 'critical', { ...age, missed: gap.count }]);
  else if (forwarding && quiet >= INBOUND_SILENCE_MS) out.push(['inbound_silent', 'warning', age]);
  if (intake.rejected > 0) out.push(['ingest_rejecting', 'warning', { count: intake.rejected }]);
  return out;
}
function intakeCounters(intake: IntakeFacts | undefined, time: number): Record<string, number> {
  if (!intake) return {};
  return {
    ingest_rejected_today: intake.rejected,
    ingest_today_trusted: intake.trusted,
    ingest_today_untrusted: intake.untrusted,
    ingest_today_unverified: intake.auth_none,
    ...(intake.last_saved_at === null
      ? {}
      : { last_mail_age_seconds: Math.max(0, Math.floor((time - intake.last_saved_at) / 1000)) }),
  };
}

/** The guard the coordinator answered (its own GuardState, written by ops-guard.ts), as a message. */
function guardOf(coordinator: CoordinatorOpsStatus | null) {
  return coordinator
    ? fromWire(GuardStateSchema, coordinator.guard, { strict: true }).message
    : create(GuardStateSchema, { level: GuardLevel.NORMAL });
}

/** What buildStatus reads once the coordinator, the snapshot and the active alerts all answered. */
interface StatusFacts {
  time: number;
  coordinator: CoordinatorOpsStatus;
  snapshot: AlertSnapshot;
  maintenance: boolean;
  forced: boolean;
  messageLimit: number | null;
  byteLimit: number | null;
  copies: ReturnType<typeof secondCopyOps>;
  gap: SourceGap | null;
}

/** ingest_quota_80's metrics when today's intake reached 80% of either daily limit; null otherwise. */
function ingestQuota({ coordinator, messageLimit, byteLimit }: StatusFacts): Record<string, number> | null {
  if (!messageLimit || !byteLimit) return null;
  const today = coordinator.ingest_today;
  const percent = Math.round(Math.max(today.messages / messageLimit, today.bytes / byteLimit) * 1000) / 10;
  if (percent < 80) return null;
  return {
    messages: today.messages,
    bytes: today.bytes,
    message_limit: messageLimit,
    byte_limit: byteLimit,
    percent,
  };
}

/** pause_sending's hold (contracts/ops-v1 IMPLEMENTATION.md §1): its end as seconds left, `since` when it began. */
function pauseSignal({ coordinator, time }: StatusFacts): Signal | null {
  const pause = coordinator.pause;
  if (!pause || pause.until <= time) return null;
  return create(SignalSchema, {
    code: 'op_paused',
    severity: Severity.INFO,
    metrics: { seconds_left: Math.max(0, Math.ceil((pause.until - time) / 1000)) },
    since: new Date(pause.since).toISOString(),
  });
}

/** A running restore is expected. A refused step or an explicit maintenance setting needs attention. */
function maintenanceSignal({ maintenance, coordinator }: StatusFacts): [SeverityName, Record<string, number>] | null {
  if (maintenance) return ['critical', {}];
  if (!coordinator.restore?.holds) return null;
  const { code } = coordinator.restore;
  return code === null ? ['warning', { restoring: 1 }] : ['critical', { restoring: 1, [code]: 1 }];
}

/** The signals in force, most severe first, then by code. */
function statusSignals(facts: StatusFacts, active: NonNullable<StatusInput['active']>): Signal[] {
  const { time, coordinator, snapshot } = facts;
  const view: AlertSnapshot = { ...snapshot };
  if (coordinator.capacity) {
    view.capacity_used_bytes = coordinator.capacity.used_bytes;
    view.capacity_limit_bytes = coordinator.capacity.limit_bytes;
  }
  const since = new Map(active.map((row) => [row.code, timestamp(row.active_since)]));
  const signals: Signal[] = [];
  const add = (code: string, severity: SeverityName, metrics: Record<string, unknown> = {}) => {
    const start = since.get(code);
    signals.push(
      create(SignalSchema, {
        code,
        severity: SEVERITY.value(severity) ?? Severity.UNSPECIFIED,
        metrics: numbers(metrics, MAX_METRICS),
        ...(start ? { since: start } : {}),
      }),
    );
  };
  for (const signal of alertSignals(view, time)) if (signal.active) add(signal.code, signal.severity, signal.metrics);
  const maintenance = maintenanceSignal(facts);
  if (maintenance) add('maintenance_mode', ...maintenance);
  if (facts.forced) add('force_send_paused', 'warning');
  if (snapshot.send_paused) add('send_paused', 'warning');
  const quota = ingestQuota(facts);
  if (quota) add('ingest_quota_80', 'warning', quota);
  if (!snapshot.forwarding) add('forwarding_off', 'info');
  const source = { intake: coordinator.intake, gap: facts.gap };
  for (const signal of intakeSignals(source, !!snapshot.forwarding && !facts.maintenance, time)) add(...signal);
  if (coordinator.backup_active) add('backup_active', 'info');
  const guard = coordinator.guard;
  if (guard.level === 'shed' && guard.until)
    add('guard_shed', 'info', { seconds_left: Math.max(0, Math.ceil((Date.parse(guard.until) - time) / 1000)) });
  const pause = pauseSignal(facts);
  if (pause) signals.push(pause);
  for (const warning of facts.copies.warnings) add(warning.code, 'warning', warning.metrics);
  // Another lineage's snapshots held from the rolling retention: restore or download them before it ends.
  const hold = coordinator.second_copy_retention;
  if (hold && hold.until > time)
    add('second_copy_retention_held', 'warning', {
      [hold.code]: 1,
      hold_days_left: Math.ceil((hold.until - time) / 86_400_000),
    });
  const rank = (signal: Signal) => RANK[SEVERITY.name(signal.severity) ?? 'info'];
  signals.sort((a, b) => rank(a) - rank(b) || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  return signals;
}

/** The counters, numbers only and at most MAX_COUNTERS of them. */
function statusCounters({ time, coordinator, snapshot, messageLimit, byteLimit, copies }: StatusFacts) {
  const today = coordinator.ingest_today;
  const oldest = snapshot.oldest_pending_at ? Date.parse(snapshot.oldest_pending_at) : NaN;
  return numbers(
    {
      jobs_pending: coordinator.jobs_pending,
      jobs_failed: coordinator.jobs_failed,
      parse_failed: snapshot.parse_failed,
      delivery_failed: snapshot.delivery_failed,
      policy_error: snapshot.policy_error,
      blocked_waiting: snapshot.blocked_waiting,
      paused_waiting: snapshot.paused_waiting,
      oldest_pending_age_seconds: snapshot.oldest_pending_at ? Math.max(0, Math.floor((time - oldest) / 1000)) : 0,
      ...(coordinator.capacity
        ? {
            capacity_used_bytes: coordinator.capacity.used_bytes,
            capacity_limit_bytes: coordinator.capacity.limit_bytes,
          }
        : {}),
      logical_bytes: snapshot.logical_bytes,
      ingest_today_messages: today.messages,
      ingest_today_bytes: today.bytes,
      ...intakeCounters(coordinator.intake, time),
      ...(messageLimit ? { ingest_limit_messages: messageLimit } : {}),
      ...(byteLimit ? { ingest_limit_bytes: byteLimit } : {}),
      ...(coordinator.restore?.missing ? { restore_files_missing: coordinator.restore.missing } : {}),
      ...copies.counters,
    },
    MAX_COUNTERS,
  );
}

/** Pure: health, modes, signals and counters from the bounded reads (IMPLEMENTATION.md 2.4). */
export function buildStatus({ time, env, coordinator, snapshot, active, gap }: StatusInput): wire.OpsStatus {
  const maintenance = env.MAINTENANCE_MODE === 'true',
    forced = forceSendPaused(env);
  const holding = maintenance || coordinator?.restore?.holds === true;
  const base = {
    version: 'ops-v1',
    app: 'mail-hero',
    generatedAt: new Date(time).toISOString(),
    uiUrl: uiURL(env.PUBLIC_HOST) ?? undefined,
    capabilities: [...MAIL_HERO_CAPABILITIES],
  };
  if (!coordinator || !snapshot || !active) {
    // Modes from deployment variables only: the others were not read and are not guessed.
    return toWire(
      OpsStatusSchema,
      create(OpsStatusSchema, {
        ...base,
        health: Health.DOWN,
        modes: { maintenance: holding, force_send_paused: forced },
        guard: guardOf(coordinator),
        signals: [{ code: 'status_unavailable', severity: Severity.CRITICAL }],
      }),
    );
  }
  const facts: StatusFacts = {
    time,
    coordinator,
    snapshot,
    maintenance,
    forced,
    messageLimit: limit(env.INGEST_DAILY_MESSAGE_LIMIT, 300),
    byteLimit: limit(env.INGEST_DAILY_BYTE_LIMIT, 256 * 1024 * 1024),
    copies: secondCopyOps(coordinator.second_copy, time),
    gap: gap ?? null,
  };
  const signals = statusSignals(facts, active);
  const health =
    maintenance || (coordinator.restore?.holds && coordinator.restore.code)
      ? Health.DOWN
      : signals.some((signal) => signal.severity !== Severity.INFO)
        ? Health.DEGRADED
        : Health.OK;
  return toWire(
    OpsStatusSchema,
    create(OpsStatusSchema, {
      ...base,
      health,
      modes: {
        maintenance: holding,
        force_send_paused: forced,
        send_paused: !!snapshot.send_paused,
        forwarding: !!snapshot.forwarding,
        backup_active: coordinator.backup_active,
      },
      guard: guardOf(coordinator),
      signals: signals.slice(0, MAX_SIGNALS),
      counters: statusCounters(facts),
      lastBackupAt: timestamp(snapshot.last_backup_at) ?? undefined,
      jobs: jobRecords(coordinator.jobs),
    }),
  );
}

/**
 * The credentials app.toml marks for the owner's offline copy: status() reports their fingerprints, never a value
 * (generated by tools/service-catalog/catalog.py).
 */
// BEGIN service-catalog vault-credentials
// prettier-ignore
export const VAULT_CREDENTIALS = {
  app: 'mail-hero',
  names: [
    'ACCESS_CLIENT_ID',
    'ACCESS_CLIENT_SECRET',
    'BACKUP_RECEIPT_KEY',
    'BACKUP_TOKEN',
    'CREDENTIAL_KEY',
  ],
} as const;
// END service-catalog vault-credentials

/** status(): one Durable Object request, then at most STATUS_MAX_D1_STATEMENTS bounded D1 reads and one question to
 * Mailsort, no writes. */
export async function opsStatus(env: Env, time = Date.now()): Promise<wire.OpsStatus> {
  let coordinator: CoordinatorOpsStatus | null = null,
    snapshot: AlertSnapshot | null = null,
    active: StatusInput['active'] = null;
  try {
    const response = await coordinatorRequest(env, '/ops/status');
    if (response.ok) coordinator = await response.json();
  } catch {
    /* reported as status_unavailable */
  }
  if (coordinator) {
    try {
      snapshot = await alertSnapshot(env, time);
      active = (await env.DB.prepare(ACTIVE_ALERTS_SQL).all<{ code: string; active_since: string | null }>()).results;
    } catch {
      snapshot = null;
    }
  }
  return await withSecretFingerprints(
    buildStatus({ time, env, coordinator, snapshot, active, gap: await sourceGap(env, coordinator?.intake, time) }),
    VAULT_CREDENTIALS,
    env,
  );
}

/** setGuard(): validated here and again by the coordinator against its own clock. */
export async function opsSetGuard(env: Env, input: unknown): Promise<wire.GuardState> {
  parseGuardInput(input, Date.now());
  let response: Response;
  try {
    response = await coordinatorRequest(env, '/ops/guard', input);
  } catch {
    return opsError('unavailable');
  }
  if (response.status === 400) opsError('invalid_input');
  if (!response.ok) opsError('unavailable');
  return response.json();
}

type Started = wire.StartCanaryResult;
const started = (state: StartCanaryResult_State, fields: { eventId?: string; reason?: string }): Started =>
  toWire(StartCanaryResultSchema, create(StartCanaryResultSchema, { state, ...fields }));
const queued = (eventId: string): Started => started(StartCanaryResult_State.QUEUED, { eventId });
/** Nothing created: sending is held (send_paused: FORCE_SEND_PAUSED or pause_sending; settings_paused, endpoint_paused,
 * endpoint_blocked). */
const paused = (reason: string): Started => started(StartCanaryResult_State.PAUSED, { reason });
/** Nothing created: the canary cannot run (maintenance, backup_active, no_endpoint, capacity). */
const unavailable = (reason: string): Started => started(StartCanaryResult_State.UNAVAILABLE, { reason });
/** The current default target: settings, current endpoint and its current revision (one row). */
const TARGET_SQL = `SELECT s.mode,s.send_paused,e.id endpoint_id,e.paused,e.archived_at,e.current_revision_id,r.id revision_id,r.blocked_reason,r.blocked_until
  FROM app_settings s LEFT JOIN webhook_endpoints e ON e.id=s.current_endpoint_id LEFT JOIN endpoint_revisions r ON r.id=e.current_revision_id WHERE s.id=1`;
/** TARGET_SQL's row: the endpoint and revision columns are null when the settings name none. */
type TargetRow = {
  mode: string;
  send_paused: number;
  endpoint_id: string | null;
  paused: number | null;
  archived_at: string | null;
  current_revision_id: string | null;
  revision_id: string | null;
  blocked_reason: string | null;
  blocked_until: string | null;
};
/** A revision's block holds sending until its recheck is due (no recheck time: until the owner clears it). */
function blockInForce(row: Pick<TargetRow, 'blocked_reason' | 'blocked_until'>, time: number): boolean {
  return !!row.blocked_reason && (!row.blocked_until || Date.parse(row.blocked_until) > time);
}
/** The revision the canary is queued for, or the answer that holds it (the owner's holds, then a missing target). */
function canaryRevision(target: TargetRow, time: number): string | Started {
  if (target.send_paused) return paused('settings_paused');
  if (target.mode !== 'forward' || !target.endpoint_id || !target.revision_id) return unavailable('no_endpoint');
  if (target.paused || target.archived_at) return paused('endpoint_paused');
  if (blockInForce(target, time)) return paused('endpoint_blocked');
  return target.revision_id;
}
/** The answer when the synthetic delivery was refused: capacity and a running backup are reasons, the rest
 * `unavailable`. */
async function refusedCanary(env: Env, error: unknown): Promise<Started> {
  const code = error instanceof HttpError ? error.code : error instanceof Error ? error.message : '';
  // The capacity reservation, or the capacity-guarded message or delivery insert, refused it.
  if (['logical_capacity', 'message_not_found', 'message_changed'].includes(code)) return unavailable('capacity');
  if (code === 'backup_in_progress') {
    try {
      if ((await backupStatus(env)).paused) return unavailable('backup_active');
    } catch {
      /* unavailable */
    }
  }
  return opsError('unavailable');
}

/** startCanary(): idempotent per run_id; nothing is queued while sending would be held. At most two D1
 * reads before the synthetic delivery's own statements. */
export async function startCanary(env: Env, input: unknown, time = Date.now()): Promise<wire.StartCanaryResult> {
  const runID = request(() => fromWireArguments(CanaryProducerService.method.startCanary, [input])).runId;
  const maintenance = env.MAINTENANCE_MODE === 'true';
  let target: TargetRow | null;
  try {
    // The run's own event first: a repeated call gets its event_id back even in maintenance, which
    // stops writes and background work, not this one-row read.
    const existing = await env.DB.prepare('SELECT event_id FROM deliveries WHERE action_request_id=?')
      .bind(canaryActionID(runID))
      .first<{ event_id: string }>();
    if (existing) return queued(existing.event_id);
    if (maintenance) return unavailable('maintenance');
    target = await env.DB.prepare(TARGET_SQL).first<TargetRow>();
  } catch {
    return maintenance ? unavailable('maintenance') : opsError('unavailable');
  }
  if (!target) opsError('unavailable');
  // The ops-v1 reason of the hold above the owner's: FORCE_SEND_PAUSED, or pause_sending's timed hold like it.
  if (forceSendPaused(env) || (await sendPauseUntil(env)) !== null) return paused('send_paused');
  const revisionID = canaryRevision(target, time);
  if (typeof revisionID !== 'string') return revisionID;
  let eventID: string;
  try {
    eventID = await withBackupWrite(env, () => requestDelivery(env, { kind: 'canary', revisionID, runID }));
  } catch (error) {
    return await refusedCanary(env, error);
  }
  return queued(eventID);
}

/** One statement: the event, its message's canary marker, the holds that apply (pauses and the revision's
 * block) and the last HTTP status. */
export const CANARY_DELIVERY_SQL = `SELECT d.state,d.attempt_count,d.created_at,d.delivered_at,d.last_error,e.paused endpoint_paused,e.archived_at,s.send_paused,
  r.blocked_reason,r.blocked_until,
  (SELECT a.http_status FROM delivery_attempts a WHERE a.event_id=d.event_id ORDER BY a.attempt_no DESC LIMIT 1) last_http_status
  FROM deliveries d JOIN messages m ON m.id=d.message_id JOIN endpoint_revisions r ON r.id=d.endpoint_revision_id
  JOIN webhook_endpoints e ON e.id=r.endpoint_id JOIN app_settings s ON s.id=1
  WHERE d.event_id=? AND m.canary_run_id IS NOT NULL`;
/** CANARY_DELIVERY_SQL's row. */
export type CanaryRow = {
  state: string;
  attempt_count: number;
  created_at: string;
  delivered_at: string | null;
  last_error: string | null;
  endpoint_paused: number;
  archived_at: string | null;
  send_paused: number;
  blocked_reason: string | null;
  blocked_until: string | null;
  last_http_status: number | null;
};
type CanaryInit = MessageInitShape<typeof CanaryDeliverySchema>;
const writeCanary = (fields: CanaryInit) => toWire(CanaryDeliverySchema, create(CanaryDeliverySchema, fields));
/** The last attempt's HTTP status when it is one (100 to 599). */
function httpStatus(value: number | null): number | undefined {
  return value !== null && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}
/** A delivered, failed or cancelled event's answer; null while the event still waits. */
function settledCanary(
  row: CanaryRow,
  facts: { attempts: number; lastHttpStatus: number | undefined; error: string | null },
): CanaryInit | null {
  const { attempts, lastHttpStatus, error } = facts;
  if (row.state === 'delivered') {
    return {
      state: CanaryDelivery_State.DELIVERED,
      attempts: Math.max(1, attempts),
      lastHttpStatus,
      deliveredAt: timestamp(row.delivered_at) ?? timestamp(row.created_at) ?? undefined,
    };
  }
  if (row.state === 'failed' || row.state === 'cancelled') {
    return {
      state: CanaryDelivery_State.FAILED,
      attempts,
      lastHttpStatus,
      errorCode: error ?? (row.state === 'cancelled' ? 'canary_cancelled' : 'delivery_failed'),
    };
  }
  return null;
}
/** Whether any hold applies to a waiting event: the revision's block, a pause at any level, or maintenance. */
function canaryHeld(
  row: CanaryRow,
  env: Pick<Env, 'FORCE_SEND_PAUSED' | 'MAINTENANCE_MODE'>,
  holds: { blocked: boolean; opPaused: boolean },
): boolean {
  return (
    holds.blocked ||
    forceSendPaused(env) ||
    holds.opPaused ||
    env.MAINTENANCE_MODE === 'true' ||
    !!row.send_paused ||
    !!row.endpoint_paused ||
    !!row.archived_at
  );
}
/** Pure mapping of that row (null: no canary with this ID, also a real mail's event). A hold reads `paused`
 * exactly where the owner UI shows effective_state paused (api-common deliveryJSON) and startCanary would
 * answer paused: pauses, and a block of the event's revision that is not yet due for a recheck (then
 * `error_code` is the block code). */
export function canaryDeliveryState(
  row: CanaryRow | null,
  env: Pick<Env, 'FORCE_SEND_PAUSED' | 'MAINTENANCE_MODE'>,
  time = Date.now(),
  opPaused = false,
): wire.CanaryDelivery {
  if (!row) return writeCanary({ state: CanaryDelivery_State.UNKNOWN });
  const attempts = Math.max(0, row.attempt_count || 0);
  const lastHttpStatus = httpStatus(row.last_http_status);
  const error = isCode(row.last_error) ? row.last_error : null;
  const settled = settledCanary(row, { attempts, lastHttpStatus, error });
  if (settled) return writeCanary(settled);
  const blocked = blockInForce(row, time);
  const code = blocked && isCode(row.blocked_reason) ? row.blocked_reason : error;
  return writeCanary({
    state: canaryHeld(row, env, { blocked, opPaused }) ? CanaryDelivery_State.PAUSED : CanaryDelivery_State.PENDING,
    attempts,
    lastHttpStatus,
    errorCode: code ?? undefined,
  });
}
export async function canaryDelivery(env: Env, eventID: unknown): Promise<wire.CanaryDelivery> {
  const { eventId } = request(() => fromWireArguments(CanaryProducerService.method.canaryDelivery, [eventID]));
  let row: CanaryRow | null;
  try {
    row = await env.DB.prepare(CANARY_DELIVERY_SQL).bind(eventId).first<CanaryRow>();
  } catch {
    return opsError('unavailable');
  }
  const opPaused =
    row && !['delivered', 'failed', 'cancelled'].includes(row.state) ? (await sendPauseUntil(env)) !== null : false;
  return canaryDeliveryState(row, env, Date.now(), opPaused);
}

/** runOp(): read strictly here, before any binding is touched, and again by the coordinator, which keeps the run
 * ledger and starts the operation (ops-catalog.ts). No D1 statement here; the coordinator makes at most one read
 * (backup_now's last complete backup, retry_failed_deliveries' target) and, for a retry_failed_deliveries pass, one
 * write (ops-retry.ts). */
export async function opsRunOp(env: Env, input: unknown): Promise<catalog.OpRun> {
  parseRunOpInput(input);
  let response: Response;
  try {
    response = await coordinatorRequest(env, '/ops/runs', input);
  } catch {
    return opsError('unavailable');
  }
  if (response.status === 400) opsError('invalid_input');
  if (!response.ok) opsError('unavailable');
  return response.json();
}
/** getOpRun(runId): the coordinator's ledger only (no D1); `not_found` for a run this app has none of. */
export async function opsGetOpRun(env: Env, runId: unknown): Promise<catalog.OpRun> {
  const id = parseRunId(runId);
  let response: Response;
  try {
    response = await coordinatorRequest(env, `/ops/run?run_id=${encodeURIComponent(id)}`);
  } catch {
    return opsError('unavailable');
  }
  if (response.status === 404) throw new Error('not_found');
  if (!response.ok) opsError('unavailable');
  return response.json();
}
