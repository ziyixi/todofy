/**
 * Single source of the ledger vocabulary: states, error codes and owner actions.
 *
 * Codes marked `legacy` were written by a retired writer, the Go service, the release that still
 * wrote Todoist (`todoist_auth_blocked`) or the releases that still wrote tasks (until 2026-10-21),
 * and older ledger rows still carry them. The Worker produces none of them for its own events; it
 * writes `invalid_saved_event` only for an imported row that is still due but has no stored payload
 * the contract accepts.
 */

export const EventState = {
  PENDING: 'pending',
  SUMMARIZING: 'summarizing',
  SUMMARIZED: 'summarized',
  TODO_SENDING: 'todo_sending',
  TODO_UNKNOWN: 'todo_unknown',
  TODO_CREATED: 'todo_created',
  COMPLETE: 'complete',
  IGNORED: 'ignored',
  FAILED_SUMMARY: 'failed_summary',
} as const;
export type EventState = (typeof EventState)[keyof typeof EventState];

export const ALL_EVENT_STATES: readonly EventState[] = Object.values(EventState);

export const ReminderState = {
  SENDING: 'sending',
  CREATED: 'created',
  UNKNOWN: 'unknown',
  FAILED: 'failed',
} as const;
export type ReminderState = (typeof ReminderState)[keyof typeof ReminderState];

export const Reconcile = {
  // Legacy: the answers to a task create whose outcome was lost, offered until 2026-10-21.
  TASK_CREATED: 'task_created',
  TASK_NOT_CREATED: 'task_not_created',
  RETRY_SUMMARY: 'retry_summary',
  DISMISS: 'dismiss',
} as const;
export type Reconcile = (typeof Reconcile)[keyof typeof Reconcile];

export const Code = {
  MAIL_NEEDS_REVIEW: 'mail_needs_review',
  SUMMARY_FAILED: 'summary_failed',
  LLM_QUOTA: 'llm_quota',
  LLM_BUDGET_EXHAUSTED: 'llm_budget_exhausted',
  LLM_REQUEST_REJECTED: 'llm_request_rejected',
  PROCESSING_INTERRUPTED_LIMIT: 'processing_interrupted_limit',
  TODOIST_REJECTED: 'todoist_rejected',
  TODOIST_AUTH_BLOCKED: 'todoist_auth_blocked',
  TODOIST_RATE_LIMITED: 'todoist_rate_limited',
  TODOIST_UNAVAILABLE: 'todoist_unavailable',
  TODO_RESULT_UNKNOWN: 'todo_result_unknown',
  INTERRUPTED_TODO_CALL: 'interrupted_todo_call',
  LOOKUP_NOT_FOUND: 'lookup_not_found',
  LOOKUP_FAILED: 'lookup_failed',
  LOOKUP_AMBIGUOUS: 'lookup_ambiguous',
  DISMISSED_BY_OWNER: 'dismissed_by_owner',
  CANARY_SIDE_EFFECT_BLOCKED: 'canary_side_effect_blocked',
  REMINDER_CREATE_FAILED: 'reminder_create_failed',
  REMINDER_RESULT_UNKNOWN: 'reminder_result_unknown',
  INTERRUPTED_REMINDER_CALL: 'interrupted_reminder_call',
  INVALID_SAVED_EVENT: 'invalid_saved_event',
  LLM_CLIENT_UNAVAILABLE: 'llm_client_unavailable',
  SUMMARY_RENDER_FAILED: 'summary_render_failed',
  TODO_CLIENT_UNAVAILABLE: 'todo_client_unavailable',
  DATABASE_CLIENT_UNAVAILABLE: 'database_client_unavailable',
  CACHE_WRITE_FAILED: 'cache_write_failed',
  CHECKPOINT_FAILED: 'checkpoint_failed',
  EMPTY_TASK_ID: 'empty_task_id',
} as const;
export type Code = (typeof Code)[keyof typeof Code];

export interface CodeInfo {
  readonly legacy: boolean;
}

export const EVENT_ERROR_CODES: Readonly<Record<string, CodeInfo>> = {
  [Code.MAIL_NEEDS_REVIEW]: { legacy: false },
  [Code.SUMMARY_FAILED]: { legacy: false },
  [Code.LLM_QUOTA]: { legacy: false },
  [Code.LLM_BUDGET_EXHAUSTED]: { legacy: false },
  [Code.LLM_REQUEST_REJECTED]: { legacy: false },
  [Code.PROCESSING_INTERRUPTED_LIMIT]: { legacy: false },
  [Code.TODOIST_REJECTED]: { legacy: true },
  [Code.TODOIST_AUTH_BLOCKED]: { legacy: true },
  [Code.TODOIST_RATE_LIMITED]: { legacy: true },
  [Code.TODOIST_UNAVAILABLE]: { legacy: true },
  [Code.TODO_RESULT_UNKNOWN]: { legacy: true },
  [Code.INTERRUPTED_TODO_CALL]: { legacy: true },
  [Code.LOOKUP_NOT_FOUND]: { legacy: true },
  [Code.LOOKUP_FAILED]: { legacy: true },
  [Code.LOOKUP_AMBIGUOUS]: { legacy: true },
  [Code.DISMISSED_BY_OWNER]: { legacy: false },
  [Code.CANARY_SIDE_EFFECT_BLOCKED]: { legacy: true },
  [Code.INVALID_SAVED_EVENT]: { legacy: true },
  [Code.LLM_CLIENT_UNAVAILABLE]: { legacy: true },
  [Code.SUMMARY_RENDER_FAILED]: { legacy: true },
  [Code.TODO_CLIENT_UNAVAILABLE]: { legacy: true },
  [Code.DATABASE_CLIENT_UNAVAILABLE]: { legacy: true },
  [Code.CACHE_WRITE_FAILED]: { legacy: true },
  [Code.CHECKPOINT_FAILED]: { legacy: true },
};

export const REMINDER_ERROR_CODES: Readonly<Record<string, CodeInfo>> = {
  [Code.REMINDER_CREATE_FAILED]: { legacy: true },
  [Code.REMINDER_RESULT_UNKNOWN]: { legacy: true },
  [Code.INTERRUPTED_REMINDER_CALL]: { legacy: true },
  [Code.EMPTY_TASK_ID]: { legacy: true },
  [Code.TODO_CLIENT_UNAVAILABLE]: { legacy: true },
};

export const MODEL_FAILURE_CODES: ReadonlySet<string> = new Set([
  Code.SUMMARY_FAILED,
  Code.LLM_QUOTA,
  Code.LLM_REQUEST_REJECTED,
]);
export const TERMINAL_STATES: ReadonlySet<string> = new Set([EventState.COMPLETE, EventState.IGNORED]);
export const ALWAYS_ATTENTION_STATES: ReadonlySet<string> = new Set([
  EventState.FAILED_SUMMARY,
  EventState.TODO_UNKNOWN,
]);
export const ATTENTION_AGE_SECONDS = 6 * 3600;

export function currentCodes(table: Readonly<Record<string, CodeInfo>>): ReadonlySet<string> {
  return new Set(
    Object.entries(table)
      .filter(([, info]) => !info.legacy)
      .map(([code]) => code),
  );
}

/**
 * Owner reconcile actions valid for a row, in display order: retry a failed summary, or dismiss a
 * row that needs the owner. A canary event (contracts/ops-v1) has none: it ends by itself.
 */
export function allowedActions(state: string, errorCode: string, canary = false): readonly Reconcile[] {
  if (canary) return [];
  const actions: Reconcile[] = [];
  if (state === EventState.FAILED_SUMMARY && errorCode !== Code.MAIL_NEEDS_REVIEW) {
    actions.push(Reconcile.RETRY_SUMMARY);
  }
  if (ALWAYS_ATTENTION_STATES.has(state)) {
    actions.push(Reconcile.DISMISS);
  }
  return actions;
}
