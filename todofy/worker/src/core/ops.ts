/**
 * ops-v1 rules for Todofy (contracts/ops-v1, proto/ops/v1/ops.proto): inputs, guard and status signals.
 */
import { copyOps, type CopyFacts } from '@ziyixi/backup-copy';
import { create } from '@ziyixi/proto/protobuf';
import {
  CanaryResult_State,
  CanaryResultRequestSchema,
  CanaryResultSchema,
  file_ops_v1_ops,
  GuardLevel,
  GuardStateSchema,
  Health,
  OpsStatusSchema,
  SetGuardInputSchema,
  Severity as ProtoSeverity,
  SeveritySchema,
  SignalSchema,
  type GuardState,
  type Signal,
} from '@ziyixi/proto/ops/v1/ops_pb';
import type * as opsWire from '@ziyixi/proto/ops/v1/ops_wire';
import { fieldRules, formatMatches, fromWire, toWire, wireEnum, WireJsonError } from '@ziyixi/proto/wire-json';

export const VERSION = 'ops-v1';
export const APP = 'todofy';
export const CAPABILITIES = ['canary_consumer', 'guard', 'op_catalog'] as const;

export const GUARD_MAX_AHEAD = 36 * 3600;
export const MAX_INPUT_CHARS = 32 * 1024;
export const MAX_SIGNALS = fieldRules(OpsStatusSchema.field.signals).maxItems || 20;
export const MAX_METRICS = fieldRules(SignalSchema.field.metrics).maxItems || 12;

export const OpsError = {
  INVALID_INPUT: 'invalid_input',
  BUSY: 'busy',
  UNAVAILABLE: 'unavailable',
} as const;
export type OpsError = (typeof OpsError)[keyof typeof OpsError];

export class InvalidInput extends Error {
  constructor() {
    super(OpsError.INVALID_INPUT);
    this.name = 'InvalidInput';
  }
}

export const Severity = {
  INFO: 'info',
  WARNING: 'warning',
  CRITICAL: 'critical',
} as const;
export type Severity = (typeof Severity)[keyof typeof Severity];

const SEVERITY_ENUM = wireEnum(SeveritySchema, ProtoSeverity);
const SEVERITY_RANK: Readonly<Record<string, number>> = {
  [Severity.CRITICAL]: 0,
  [Severity.WARNING]: 1,
  [Severity.INFO]: 2,
};

export const Job = {
  WEEKLY_BACKUP: 'weekly_backup',
  RETENTION: 'retention',
  METRICS_ROLLUP: 'metrics_rollup',
} as const;
export type Job = (typeof Job)[keyof typeof Job];

export const DEFERRED: readonly Job[] = [Job.WEEKLY_BACKUP, Job.RETENTION, Job.METRICS_ROLLUP];
export const JOB_BOUND: Readonly<Record<string, number>> = {
  [Job.RETENTION]: 72 * 3600,
  [Job.METRICS_ROLLUP]: 72 * 3600,
};
export const BACKUP_STALE = 3 * 86_400;
export const BACKUP_BOUND = 36 * 3600;
export const DUE_BACKLOG = 3600;

export const NOT_CONFIGURED_COPY: CopyFacts = {
  status: 'not_configured',
  copied_at: null,
  backup_at: null,
  code: null,
  since: null,
};

export function isCode(value: unknown): value is string {
  return typeof value === 'string' && formatMatches(file_ops_v1_ops, 'Code', value);
}

function invalid(): never {
  throw new InvalidInput();
}

export function parseTimestampMs(value: unknown): number {
  if (typeof value !== 'string' || !formatMatches(file_ops_v1_ops, 'Timestamp', value)) invalid();
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) invalid();
  return parsed;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function timestamp(seconds: number): string {
  const d = new Date(seconds * 1000);
  return (
    `${String(d.getUTCFullYear()).padStart(4, '0')}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}Z`
  );
}

export function timestampMs(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const rest = ms - seconds * 1000;
  const whole = timestamp(seconds);
  return rest === 0 ? whole : `${whole.slice(0, -1)}.${String(rest).padStart(3, '0')}Z`;
}

export function loads(text: unknown): unknown {
  if (typeof text !== 'string' || text.length > MAX_INPUT_CHARS) invalid();
  try {
    return JSON.parse(text);
  } catch {
    invalid();
  }
}

export function compact(value: unknown): string {
  return JSON.stringify(value);
}

export interface GuardInput {
  readonly level: 'normal' | 'shed';
  readonly reason: string;
  readonly untilMs: number | null;
}

export function guardInput(value: unknown, nowMs: number): GuardInput {
  let wanted;
  try {
    wanted = fromWire(SetGuardInputSchema, value, { strict: true }).message;
  } catch (error) {
    if (error instanceof WireJsonError) invalid();
    throw error;
  }
  if (wanted.level === GuardLevel.NORMAL) {
    return { level: 'normal', reason: wanted.reason, untilMs: null };
  }
  const until = parseTimestampMs(wanted.until);
  if (!(until > nowMs && until <= nowMs + GUARD_MAX_AHEAD * 1000)) invalid();
  return { level: 'shed', reason: wanted.reason, untilMs: until };
}

export function parseEventId(value: unknown): string {
  try {
    return fromWire(CanaryResultRequestSchema, { event_id: value }, { strict: true }).message.eventId;
  } catch (error) {
    if (error instanceof WireJsonError) invalid();
    throw error;
  }
}

export interface Guard {
  readonly level: string;
  readonly reason: string | null;
  readonly untilMs: number | null;
  readonly setMs: number | null;
}

export const NORMAL_GUARD: Guard = { level: 'normal', reason: null, untilMs: null, setMs: null };

export function isShed(guard: Guard, nowMs: number): boolean {
  return guard.level === 'shed' && guard.untilMs !== null && nowMs < guard.untilMs;
}

export function guardMessage(guard: Guard, nowMs: number): GuardState {
  if (!isShed(guard, nowMs) || guard.untilMs === null || guard.setMs === null) {
    return create(GuardStateSchema, { level: GuardLevel.NORMAL });
  }
  return create(GuardStateSchema, {
    level: GuardLevel.SHED,
    ...(guard.reason === null ? {} : { reason: guard.reason }),
    until: timestampMs(guard.untilMs),
    setAt: timestampMs(guard.setMs),
    deferred: [...DEFERRED],
  });
}

export function guardState(guard: Guard, nowMs: number): opsWire.GuardState {
  return toWire(GuardStateSchema, guardMessage(guard, nowMs));
}

export function deferUntil(guard: Guard, now: number, lastRun: number | null, bound: number): number | null {
  if (!isShed(guard, now * 1000) || lastRun === null || now - lastRun >= bound || guard.untilMs === null) {
    return null;
  }
  return Math.min(Math.ceil(guard.untilMs / 1000), lastRun + bound);
}

export function completedRun(finished: boolean, nextAt: number, now: number, continueAfter: number): boolean {
  return finished && nextAt > now + continueAfter;
}

export interface CanaryRow {
  readonly state: string;
  readonly last_error_code: string;
  readonly updated_at: number;
  readonly canary_run_id: string | null;
}

export interface CanaryFlags {
  readonly maintenance: boolean;
  readonly processingPaused: boolean;
  readonly backupActive: boolean;
  readonly opPaused?: boolean;
}

export function canaryResult(row: CanaryRow | null, flags: CanaryFlags): opsWire.CanaryResult {
  if (row === null || row.canary_run_id === null) {
    return toWire(CanaryResultSchema, create(CanaryResultSchema, { state: CanaryResult_State.NOT_SEEN }));
  }
  const code = row.last_error_code || '';
  if (row.state === 'pending' || row.state === 'summarizing') {
    let waitingCode: string | undefined;
    if (flags.maintenance) waitingCode = 'maintenance';
    else if (flags.processingPaused || flags.opPaused) waitingCode = 'processing_paused';
    else if (flags.backupActive) waitingCode = 'backup_active';
    else if (code) waitingCode = 'retry_wait';
    return toWire(
      CanaryResultSchema,
      create(CanaryResultSchema, {
        state: CanaryResult_State.PROCESSING,
        ...(waitingCode === undefined ? {} : { waitingCode }),
      }),
    );
  }
  const completedAt = timestamp(Math.trunc(row.updated_at));
  if (row.state === 'complete') {
    return toWire(CanaryResultSchema, create(CanaryResultSchema, { state: CanaryResult_State.OK, completedAt }));
  }
  const errorCode = row.state === 'ignored' && isCode(code) ? code : 'canary_side_effect_blocked';
  return toWire(
    CanaryResultSchema,
    create(CanaryResultSchema, { state: CanaryResult_State.FAILED, completedAt, errorCode }),
  );
}

export function signal(
  code: string,
  severity: Severity,
  metrics: Readonly<Record<string, number>> = {},
  since?: string,
): Signal {
  return create(SignalSchema, {
    code,
    severity: SEVERITY_ENUM.value(severity) ?? ProtoSeverity.INFO,
    metrics: { ...metrics },
    ...(since === undefined ? {} : { since }),
  });
}

function signalRank(s: Signal): number {
  const name = SEVERITY_ENUM.name(s.severity) ?? Severity.INFO;
  return SEVERITY_RANK[name] ?? 2;
}

export function orderedSignals(signals: readonly Signal[]): Signal[] {
  return [...signals]
    .sort((a, b) => signalRank(a) - signalRank(b) || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
    .slice(0, MAX_SIGNALS);
}

export function healthOf(signals: readonly Signal[], maintenance: boolean): Health {
  if (maintenance) return Health.DOWN;
  return signals.some((s) => s.severity !== ProtoSeverity.INFO) ? Health.DEGRADED : Health.OK;
}

export function percent(part: number, whole: number): number {
  return whole > 0 ? Math.round((1000 * part) / whole) / 10 : 100.0;
}

export function uiUrl(publicHost: string): string | undefined {
  const host = publicHost.trim().toLowerCase();
  const url = `https://${host}/`;
  return !host.includes('/') && formatMatches(file_ops_v1_ops, 'HttpsUrl', url) ? url : undefined;
}

export interface Switches {
  readonly maintenance: boolean;
  readonly processingPaused: boolean;
  readonly opPaused: boolean;
}

export function holdsProcessing(switches: Switches): boolean {
  return switches.processingPaused || switches.opPaused;
}

export interface OpsFacts {
  readonly now: number;
  readonly maintenance: boolean;
  readonly processingPaused: boolean;
  readonly activeEvents: number;
  readonly attentionEvents: number;
  readonly received24h: number;
  readonly oldestDueAt: number | null;
  readonly carryoverOpen: number;
  readonly geminiUsed: number;
  readonly geminiReserved: number;
  readonly geminiBudget: number;
  readonly geminiCalls: number;
  readonly backupBound: boolean;
  readonly backupActive: boolean;
  readonly backupStatus: string;
  readonly lastBackupAt: number | null;
  readonly guard: Guard;
  readonly publicHost: string;
  readonly opPause?: readonly [number, number] | null;
  readonly secondCopy?: CopyFacts;
}

function buildModes(
  flags: { readonly maintenance: boolean; readonly processingPaused: boolean },
  backupActive: boolean | null,
): Record<string, boolean> {
  const result: Record<string, boolean> = {
    maintenance: flags.maintenance,
    processing_paused: flags.processingPaused,
  };
  if (backupActive !== null) result['backup_active'] = backupActive;
  return result;
}

function backupSignals(facts: OpsFacts, backupAge: number | null): Signal[] {
  if (!facts.backupBound) return [signal('backup_disabled', Severity.INFO)];
  const out: Signal[] = [];
  if (backupAge === null) out.push(signal('backup_stale', Severity.CRITICAL, { has_backup: 0 }));
  else if (backupAge > BACKUP_STALE) {
    out.push(signal('backup_stale', Severity.CRITICAL, { age_seconds: backupAge, has_backup: 1 }));
  }
  if (facts.backupStatus === 'failed') out.push(signal('backup_failed', Severity.WARNING));
  if (facts.backupActive) out.push(signal('backup_active', Severity.INFO));
  return out;
}

export function opsStatus(facts: OpsFacts): opsWire.OpsStatus {
  const { now } = facts;
  const signals: Signal[] = [];
  if (facts.maintenance) signals.push(signal('maintenance_mode', Severity.CRITICAL));
  if (facts.processingPaused) signals.push(signal('processing_paused', Severity.WARNING));
  if (facts.attentionEvents > 0) signals.push(signal('attention', Severity.WARNING, { count: facts.attentionEvents }));
  const oldestAge = facts.oldestDueAt !== null ? Math.max(now - facts.oldestDueAt, 0) : 0;
  if (oldestAge >= DUE_BACKLOG) {
    signals.push(signal('due_backlog', Severity.WARNING, { oldest_age_seconds: oldestAge }));
  }
  const share = percent(facts.geminiUsed + facts.geminiReserved, facts.geminiBudget);
  if (share >= 80) {
    signals.push(
      signal(
        share >= 95 ? 'gemini_budget_95' : 'gemini_budget_80',
        share >= 95 ? Severity.CRITICAL : Severity.WARNING,
        {
          percent: share,
          used_tokens: facts.geminiUsed,
          reserved_tokens: facts.geminiReserved,
          budget_tokens: facts.geminiBudget,
        },
      ),
    );
  }
  const backupAge = facts.lastBackupAt === null ? null : Math.max(now - facts.lastBackupAt, 0);
  signals.push(...backupSignals(facts, backupAge));
  const copy = copyOps(facts.secondCopy ?? NOT_CONFIGURED_COPY, now * 1000, BACKUP_STALE * 1000);
  for (const warning of copy.warnings) signals.push(signal(warning.code, Severity.WARNING, warning.metrics));
  if (isShed(facts.guard, now * 1000) && facts.guard.untilMs !== null) {
    signals.push(
      signal('guard_shed', Severity.INFO, { seconds_left: Math.max(Math.floor(facts.guard.untilMs / 1000) - now, 0) }),
    );
  }
  if (facts.opPause != null && facts.opPause[0] > now * 1000) {
    const [until, since] = facts.opPause;
    signals.push(
      signal('op_paused', Severity.INFO, { seconds_left: Math.ceil((until - now * 1000) / 1000) }, timestampMs(since)),
    );
  }
  const sorted = orderedSignals(signals);
  const counters: Record<string, number> = {
    active_events: facts.activeEvents,
    attention_events: facts.attentionEvents,
    received_24h: facts.received24h,
    oldest_due_age_seconds: oldestAge,
    gemini_used_tokens: facts.geminiUsed,
    gemini_reserved_tokens: facts.geminiReserved,
    gemini_token_budget: facts.geminiBudget,
    gemini_calls: facts.geminiCalls,
    carryover_open: facts.carryoverOpen,
    ...(backupAge === null ? {} : { backup_age_seconds: backupAge }),
    ...copy.counters,
  };
  const url = uiUrl(facts.publicHost);
  return toWire(
    OpsStatusSchema,
    create(OpsStatusSchema, {
      version: VERSION,
      app: APP,
      generatedAt: timestamp(now),
      health: healthOf(sorted, facts.maintenance),
      modes: buildModes(facts, facts.backupActive),
      guard: guardMessage(facts.guard, now * 1000),
      signals: sorted,
      counters,
      ...(facts.lastBackupAt === null ? {} : { lastBackupAt: timestamp(facts.lastBackupAt) }),
      ...(url === undefined ? {} : { uiUrl: url }),
      capabilities: [...CAPABILITIES],
    }),
  );
}

export function unavailableStatus(
  now: number,
  switches: Switches,
  guard: Guard,
  publicHost: string,
): opsWire.OpsStatus {
  const url = uiUrl(publicHost);
  return toWire(
    OpsStatusSchema,
    create(OpsStatusSchema, {
      version: VERSION,
      app: APP,
      generatedAt: timestamp(now),
      health: Health.DOWN,
      modes: buildModes(switches, null),
      guard: guardMessage(guard, now * 1000),
      signals: [signal('status_unavailable', Severity.CRITICAL)],
      ...(url === undefined ? {} : { uiUrl: url }),
      capabilities: [...CAPABILITIES],
    }),
  );
}
