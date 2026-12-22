/**
 * ops.catalog.v1 rules for Todofy (proto/ops/catalog/v1/op_catalog.proto).
 */
import {
  HOUR_MS,
  pauseRefusal as inputRefusal,
  untilEffect,
  type OperationFacts,
  type RunOpInput,
} from '@ziyixi/ops-kit';
import { EventState, MODEL_FAILURE_CODES } from './vocab.ts';

export const RETRY_STUCK_EVENTS = 'retry_stuck_events';
export const PAUSE_PROCESSING = 'pause_processing';
export const PAUSE_MAX_HOURS = 24;

export interface Operation extends OperationFacts {
  readonly modelMicrousd: number;
}

export const OPERATION_TABLE: Readonly<Record<string, Operation>> = {
  [RETRY_STUCK_EVENTS]: {
    tier: 'T1',
    undo: 'idempotent',
    target: null,
    untilMaxHours: null,
    perUtcDay: 3,
    via: null,
    modelMicrousd: 200_000,
  },
  [PAUSE_PROCESSING]: {
    tier: 'T2',
    undo: 'expires',
    target: null,
    untilMaxHours: PAUSE_MAX_HOURS,
    perUtcDay: null,
    via: null,
    modelMicrousd: 0,
  },
};

export const MAX_EVENTS = 10;
export const RUN_EXPIRY_MS = 12 * HOUR_MS;
export const TOKEN_SHARE_PERCENT = 50;

export const QUEUED = 'queued';
export const RUNNING = 'running';
export const SUCCEEDED = 'succeeded';
export const FAILED = 'failed';
export const REFUSED = 'refused';

export function runTokenLimit(budget: number): number {
  return Math.floor((budget * TOKEN_SHARE_PERCENT) / 100);
}

export interface RunFacts {
  readonly maintenance: boolean;
  readonly processingPaused: boolean;
  readonly startedToday: number;
  readonly active: boolean;
  readonly budgetFits: boolean;
  readonly opPaused?: boolean;
}

export function refusal(request: RunOpInput, facts: RunFacts, stuck: number | null): string | null {
  const operation = OPERATION_TABLE[request.op];
  if (operation === undefined) return 'unknown_op';
  if (request.target !== undefined || request.until !== undefined) return 'invalid_argument';
  if (facts.maintenance) return 'maintenance';
  if (facts.processingPaused) return 'processing_paused';
  if (facts.opPaused) return 'op_paused';
  if (operation.perUtcDay !== null && facts.startedToday >= operation.perUtcDay) return 'daily_cap';
  if (facts.active) return 'busy';
  if (!facts.budgetFits) return 'llm_budget_exhausted';
  if (stuck === 0) return 'nothing_stuck';
  return null;
}

export function pauseRefusal(request: RunOpInput, maintenance: boolean, nowMs: number): string | null {
  return inputRefusal(request, PAUSE_MAX_HOURS, nowMs) ?? (maintenance ? 'maintenance' : null);
}

export function effectUntilMs(op: string, outcome: string | null, key: string, startedMs: number): number | null {
  return op === PAUSE_PROCESSING && outcome === SUCCEEDED ? untilEffect({ input: key, startedAt: startedMs }) : null;
}

export function retryable(state: string, code: string, canary: boolean): boolean {
  return !canary && state === EventState.FAILED_SUMMARY && MODEL_FAILURE_CODES.has(code);
}

export type WorkOutcome = 'completed' | 'failed' | 'skipped';

export interface WorkData {
  events: string[];
  position: number;
  completed: number;
  failed: number;
  skipped: number;
  spent: number;
  unpriced: number;
  current: string | null;
  current_version: number;
  charged: boolean;
  started: boolean;
}

export class Work {
  events: string[];
  position: number;
  completed: number;
  failed: number;
  skipped: number;
  spent: number;
  unpriced: number;
  current: string | null;
  current_version: number;
  charged: boolean;
  started: boolean;

  constructor(init: Partial<WorkData> = {}) {
    this.events = init.events ? [...init.events] : [];
    this.position = init.position ?? 0;
    this.completed = init.completed ?? 0;
    this.failed = init.failed ?? 0;
    this.skipped = init.skipped ?? 0;
    this.spent = init.spent ?? 0;
    this.unpriced = init.unpriced ?? 0;
    this.current = init.current ?? null;
    this.current_version = init.current_version ?? 0;
    this.charged = init.charged ?? false;
    this.started = init.started ?? false;
  }

  text(): string {
    return JSON.stringify({
      events: this.events,
      position: this.position,
      completed: this.completed,
      failed: this.failed,
      skipped: this.skipped,
      spent: this.spent,
      unpriced: this.unpriced,
      current: this.current,
      current_version: this.current_version,
      charged: this.charged,
      started: this.started,
    });
  }

  static of(text: string | null | undefined): Work {
    const stored = JSON.parse(text || '{}') as Partial<WorkData>;
    return new Work(stored);
  }

  counters(): Record<string, number> {
    return {
      events: this.events.length,
      completed: this.completed,
      failed: this.failed,
      skipped: this.skipped,
      spent_microusd: this.spent,
      cost_unknown_attempts: this.unpriced,
    };
  }

  begin(eventId: string, version: number): void {
    this.current = eventId;
    this.current_version = version;
    this.charged = false;
    this.started = true;
  }

  charge(cost: number | null): void {
    if (cost === null) this.unpriced += 1;
    else this.spent += Math.max(cost, 0);
    this.charged = true;
  }

  end(outcome: WorkOutcome): void {
    this[outcome] += 1;
    this.position += 1;
    this.current = null;
    this.current_version = 0;
    this.charged = false;
  }
}

export function settleLost(work: Work, state: string | null, version: number | null): void {
  if (work.current === null) return;
  if (version === work.current_version) {
    work.current = null;
    work.current_version = 0;
    work.charged = false;
    return;
  }
  if (!work.charged) work.unpriced += 1;
  work.end(state === EventState.COMPLETE ? 'completed' : state !== null ? 'failed' : 'skipped');
}

export function verdict(work: Work, cap: number): readonly [string, string | null] | null {
  if (work.position >= work.events.length) return [SUCCEEDED, null];
  if (work.unpriced > 0) return [FAILED, 'cost_unknown'];
  if (work.spent >= cap) return [FAILED, 'spend_cap'];
  return null;
}

export function activeState(work: Work): string {
  return work.position === 0 && !work.started ? QUEUED : RUNNING;
}
