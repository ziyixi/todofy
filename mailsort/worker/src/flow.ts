/**
 * The flow counters (../../docs/design.md §10): how many mails each pipeline stage handled and what became of them,
 * per UTC day and label, for 概览's diagram (GetMailFlow). Counters only, never content.
 *
 * Each counter changes in the same transaction as the row it counts: a decision (pipeline.ts decideMail), a skip, a
 * deferral, a write that failed and left its decision only recorded (writes.ts fail), a correction and its withdrawal
 * (feedback.ts). Rows of the stages before 2026-10-10 (`rule`, `neighbours`) stay until pruned and are left out of the
 * API's answers (model.ts flowMessage). A decision's counters stay on the UTC day it was decided, so a later correction adds to that day.
 * Kept FLOW_KEPT_DAYS (store.ts prune); a day has a few hundred rows at most (stages x outcomes x labels).
 */
import { DAY, FLOW_COUNTS_MAX } from './limits.ts';
import { utcDay, type DecisionRow, type Store } from './store.ts';

/** `rule` and `neighbours` only name the stages of decisions made before 2026-10-10 (a correction of one counts there). */
export type FlowStage =
  | 'claude'
  | 'codex'
  | 'openai'
  | 'google'
  | 'skipped'
  | 'clef'
  | 'clef-flash'
  | 'deferred'
  | 'no_model'
  | 'rule'
  | 'neighbours';

export type FlowOutcome =
  | 'archived'
  | 'kept_in_inbox'
  | 'suggested'
  | 'no_label'
  | 'unsure'
  | 'unsure_shown'
  | 'corrected'
  | 'not_inbox'
  | 'thread_sorted'
  | 'before_install'
  | 'outside_recent_window'
  | 'unreadable'
  | 'deferred';

const SKIP_OUTCOMES: ReadonlySet<string> = new Set([
  'not_inbox',
  'thread_sorted',
  'before_install',
  'outside_recent_window',
  'unreadable',
]);

/** A decision's decider as its stage: a model (or a stage of the decisions before 2026-10-10); else no model answer. */
export function stageOf(decider: string): FlowStage {
  return decider === 'claude' ||
    decider === 'codex' ||
    decider === 'openai' ||
    decider === 'google' ||
    decider === 'clef' ||
    decider === 'clef-flash' ||
    decider === 'rule' ||
    decider === 'neighbours'
    ? decider
    : 'no_model';
}

/** A skip reason as its outcome (pipeline.ts recordSkip's reasons). */
export function skipOutcome(reason: string): FlowOutcome {
  return SKIP_OUTCOMES.has(reason) ? (reason as FlowOutcome) : 'unreadable';
}

/** One counter of a day: a stage, what became of the mail there, and its label (none for an unlabelled outcome). */
export interface FlowCounter {
  readonly stage: FlowStage;
  readonly outcome: FlowOutcome;
  readonly label?: string | null;
}

/**
 * Adds `delta` (negative to take back) to one counter of the UTC day of `at`. Never below zero. Run inside the
 * transaction that writes what it counts.
 */
export function countFlow(store: Store, at: number, { stage, outcome, label }: FlowCounter, delta = 1): void {
  if (delta === 0) return;
  store.run(
    `INSERT INTO flow (day, stage, outcome, label, n) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (day, stage, outcome, label) DO UPDATE SET n = max(0, flow.n + ?)`,
    utcDay(at),
    stage,
    outcome,
    label ?? '',
    Math.max(0, delta),
    delta,
  );
}

/** Adds `delta` to the counter of a decision's day, stage and label with `outcome`. Transactional. */
export function countDecision(
  store: Store,
  decision: Pick<DecisionRow, 'decided_at' | 'decider' | 'label_id'>,
  outcome: FlowOutcome,
  delta: number,
): void {
  countFlow(store, decision.decided_at, { stage: stageOf(decision.decider), outcome, label: decision.label_id }, delta);
}

/** The ranges GetMailFlow answers (MailFlow.name), in UTC days, today included. */
export const FLOW_RANGES: Readonly<Record<string, number>> = { today: 1, 'last-7-days': 7, 'last-30-days': 30 };

export interface FlowCount {
  readonly stage: FlowStage;
  readonly outcome: FlowOutcome;
  readonly label: string;
  readonly n: number;
}

/** The counters of the `days` UTC days up to the one of `now`, summed per stage, outcome and label. */
export function readFlow(store: Store, days: number, now: number): { start: number; end: number; counts: FlowCount[] } {
  const end = Math.floor(now / DAY) * DAY + DAY;
  const start = end - days * DAY;
  const counts = store.all<{ stage: FlowStage; outcome: FlowOutcome; label: string; n: number }>(
    `SELECT stage, outcome, label, sum(n) AS n FROM flow WHERE day >= ? AND day < ?
     GROUP BY stage, outcome, label HAVING sum(n) > 0 ORDER BY stage, outcome, label LIMIT ?`,
    utcDay(start),
    utcDay(end),
    FLOW_COUNTS_MAX,
  );
  const aliases = store.labelAliases();
  const canonical = new Map<string, FlowCount>();
  for (const row of counts) {
    const label = aliases.get(row.label) ?? row.label;
    const key = `${row.stage}:${row.outcome}:${label}`;
    const previous = canonical.get(key);
    canonical.set(key, { ...row, label, n: row.n + (previous?.n ?? 0) });
  }
  return { start, end, counts: [...canonical.values()] };
}
