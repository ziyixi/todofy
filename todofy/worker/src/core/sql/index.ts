/**
 * Every D1 statement the Worker runs, grouped by the runtime module that owns it.
 */
import { ALL_EVENT_STATES, ALWAYS_ATTENTION_STATES, EventState, TERMINAL_STATES } from '../vocab.ts';

export interface Query {
  readonly sql: string;
  readonly indexName: string;
  readonly sortAllowed?: boolean;
}

export function sqlList(values: Iterable<string>): string {
  return [...values].map((value) => `'${value}'`).join(', ');
}

export const ACTIVE_STATES: readonly EventState[] = ALL_EVENT_STATES.filter((state) => !TERMINAL_STATES.has(state));
export const ACTIVE = `state IN (${sqlList(ACTIVE_STATES)})`;
export const DUE = `state IN (${sqlList([EventState.PENDING])})`;
export const REAL_MAIL = 'canary_run_id IS NULL';
export const ATTENTION = `(state IN (${sqlList([...ALWAYS_ATTENTION_STATES].sort())}) OR created_at <= ?)`;
