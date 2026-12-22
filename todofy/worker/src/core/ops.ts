/**
 * ops-v1 rules for Todofy (contracts/ops-v1, proto/ops/v1/ops.proto): inputs, guard and status signals. The status is
 * written by `@ziyixi/ops-kit`; here is what Todofy says of itself.
 */
import { copySignals, type CopyFacts } from '@ziyixi/backup-copy';
import { InvalidInput, statusTime, writeStatus, type SignalFacts, type StatusFrame } from '@ziyixi/ops-kit';
import { create } from '@ziyixi/proto/protobuf';
import {
  CanaryResult_State,
  CanaryResultRequestSchema,
  CanaryResultSchema,
  file_ops_v1_ops,
  GuardLevel,
  GuardStateSchema,
  SetGuardInputSchema,
  Severity,
  type GuardState,
} from '@ziyixi/proto/ops/v1/ops_pb';
import type * as opsWire from '@ziyixi/proto/ops/v1/ops_wire';
import { formatMatches, fromWire, toWire, WireJsonError } from '@ziyixi/proto/wire-json';

export const CAPABILITIES = ['canary_consumer', 'guard', 'op_catalog'] as const;

const GUARD_MAX_AHEAD = 36 * 3600;
const MAX_INPUT_CHARS = 32 * 1024;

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

/** A guard's timestamp: milliseconds only when there are any. */
const timestampMs = (ms: number): string => new Date(ms).toISOString().replace('.000Z', 'Z');

export function loads(text: unknown): unknown {
  if (typeof text !== 'string' || text.length > MAX_INPUT_CHARS) throw new InvalidInput();
  try {
    return JSON.parse(text);
  } catch {
    throw new InvalidInput();
  }
}

/** Reads a message strictly; anything the contract refuses is InvalidInput. */
function strict<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof WireJsonError) throw new InvalidInput();
    throw error;
  }
}

export interface GuardInput {
  readonly level: 'normal' | 'shed';
  readonly reason: string;
  readonly untilMs: number | null;
}

export function guardInput(value: unknown, nowMs: number): GuardInput {
  const wanted = strict(() => fromWire(SetGuardInputSchema, value, { strict: true }).message);
  if (wanted.level === GuardLevel.NORMAL) return { level: 'normal', reason: wanted.reason, untilMs: null };
  const until = Date.parse(wanted.until ?? '');
  if (!(until > nowMs && until <= nowMs + GUARD_MAX_AHEAD * 1000)) throw new InvalidInput();
  return { level: 'shed', reason: wanted.reason, untilMs: until };
}

export function parseEventId(value: unknown): string {
  return strict(() => fromWire(CanaryResultRequestSchema, { event_id: value }, { strict: true }).message.eventId);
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
  const completedAt = statusTime(Math.trunc(row.updated_at) * 1000);
  if (row.state === 'complete') {
    return toWire(CanaryResultSchema, create(CanaryResultSchema, { state: CanaryResult_State.OK, completedAt }));
  }
  const errorCode =
    row.state === 'ignored' && formatMatches(file_ops_v1_ops, 'Code', code) ? code : 'canary_side_effect_blocked';
  return toWire(
    CanaryResultSchema,
    create(CanaryResultSchema, { state: CanaryResult_State.FAILED, completedAt, errorCode }),
  );
}

function percent(part: number, whole: number): number {
  return whole > 0 ? Math.round((1000 * part) / whole) / 10 : 100.0;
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

function backupSignals(facts: OpsFacts, backupAge: number | null): SignalFacts[] {
  if (!facts.backupBound) return [{ code: 'backup_disabled', severity: Severity.INFO }];
  const out: SignalFacts[] = [];
  if (backupAge === null) out.push({ code: 'backup_stale', severity: Severity.CRITICAL, metrics: { has_backup: 0 } });
  else if (backupAge > BACKUP_STALE) {
    const metrics = { age_seconds: backupAge, has_backup: 1 };
    out.push({ code: 'backup_stale', severity: Severity.CRITICAL, metrics });
  }
  if (facts.backupStatus === 'failed') out.push({ code: 'backup_failed', severity: Severity.WARNING });
  if (facts.backupActive) out.push({ code: 'backup_active', severity: Severity.INFO });
  return out;
}

function budgetSignals(facts: OpsFacts): SignalFacts[] {
  const share = percent(facts.geminiUsed + facts.geminiReserved, facts.geminiBudget);
  if (share < 80) return [];
  const metrics = {
    percent: share,
    used_tokens: facts.geminiUsed,
    reserved_tokens: facts.geminiReserved,
    budget_tokens: facts.geminiBudget,
  };
  return share >= 95
    ? [{ code: 'gemini_budget_95', severity: Severity.CRITICAL, metrics }]
    : [{ code: 'gemini_budget_80', severity: Severity.WARNING, metrics }];
}

/** What the owner or Home holds back now: the guard and a pause. */
function holdSignals(facts: OpsFacts): SignalFacts[] {
  const { guard, now, opPause } = facts;
  const out: SignalFacts[] = [];
  if (isShed(guard, now * 1000) && guard.untilMs !== null) {
    const metrics = { seconds_left: Math.max(Math.floor(guard.untilMs / 1000) - now, 0) };
    out.push({ code: 'guard_shed', severity: Severity.INFO, metrics });
  }
  if (opPause != null && opPause[0] > now * 1000) {
    const metrics = { seconds_left: Math.ceil((opPause[0] - now * 1000) / 1000) };
    out.push({ code: 'op_paused', severity: Severity.INFO, metrics, since: timestampMs(opPause[1]) });
  }
  return out;
}

function mailSignals(facts: OpsFacts, oldestAge: number): SignalFacts[] {
  const out: SignalFacts[] = [];
  if (facts.maintenance) out.push({ code: 'maintenance_mode', severity: Severity.CRITICAL });
  if (facts.processingPaused) out.push({ code: 'processing_paused', severity: Severity.WARNING });
  if (facts.attentionEvents > 0) {
    out.push({ code: 'attention', severity: Severity.WARNING, metrics: { count: facts.attentionEvents } });
  }
  if (oldestAge >= DUE_BACKLOG) {
    out.push({ code: 'due_backlog', severity: Severity.WARNING, metrics: { oldest_age_seconds: oldestAge } });
  }
  return out;
}

function frame(now: number, switches: Pick<Switches, 'maintenance' | 'processingPaused'>, host: string): StatusFrame {
  return {
    app: 'todofy',
    now: now * 1000,
    host,
    capabilities: CAPABILITIES,
    knownModes: { maintenance: switches.maintenance, processing_paused: switches.processingPaused },
  };
}

export function opsStatus(facts: OpsFacts): opsWire.OpsStatus {
  const { now } = facts;
  const oldestAge = facts.oldestDueAt !== null ? Math.max(now - facts.oldestDueAt, 0) : 0;
  const backupAge = facts.lastBackupAt === null ? null : Math.max(now - facts.lastBackupAt, 0);
  const copy = copySignals(facts.secondCopy, now * 1000, BACKUP_STALE * 1000, Severity.WARNING);
  const known = frame(now, facts, facts.publicHost);
  return writeStatus(known, () => ({
    down: facts.maintenance,
    modes: { ...known.knownModes, backup_active: facts.backupActive },
    guard: guardMessage(facts.guard, now * 1000),
    signals: [
      ...mailSignals(facts, oldestAge),
      ...budgetSignals(facts),
      ...backupSignals(facts, backupAge),
      ...copy.signals,
      ...holdSignals(facts),
    ],
    counters: {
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
    },
    lastBackupAt: facts.lastBackupAt === null ? null : statusTime(facts.lastBackupAt * 1000),
  }));
}

/** The status while D1 does not answer: down, with the guard in force, which the object still knows. */
export function unavailableStatus(
  now: number,
  switches: Switches,
  guard: Guard,
  publicHost: string,
): opsWire.OpsStatus {
  const known = frame(now, switches, publicHost);
  return writeStatus(known, () => ({
    down: true,
    modes: known.knownModes,
    guard: guardMessage(guard, now * 1000),
    signals: [{ code: 'status_unavailable', severity: Severity.CRITICAL }],
    counters: {},
  }));
}
