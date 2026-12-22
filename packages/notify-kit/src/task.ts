/**
 * One request to Tasks' create-only TaskInbox (proto/tasks/inbox/v1): the bytes it is frozen as, and what its answer
 * means for the row that holds it (outbox.ts).
 */
import {
  CreateInboxTaskRequestSchema,
  CreateInboxTaskResponseSchema,
} from '@ziyixi/proto/tasks/inbox/v1/task_inbox_pb';
import type { CreateInboxTaskRequest, TaskInboxService } from '@ziyixi/proto/tasks/inbox/v1/task_inbox_wire';
import { fromWire, WireJsonError } from '@ziyixi/proto/wire-json';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** A call that failed is tried again after this, doubling up to the maximum. */
const RETRY_BASE_MS = 5 * MINUTE;
const RETRY_MAX_MS = 6 * HOUR;

/** Where a reminder goes: Tasks' TaskInbox, over the app's service binding (its `props.source` names the app). */
export type TaskInbox = Pick<TaskInboxService, 'createInboxTask'>;

/** The task to create; its request ID is the outbox's. */
export type NewTask = Omit<CreateInboxTaskRequest, 'request_id'>;

/** TaskInbox's text rules (tasks/worker/src/inbox.ts), in UTF-16 code units: a title of 1 to 500 once trimmed. */
function fits(title: string, description = ''): boolean {
  const trimmed = title.trim();
  return trimmed.length > 0 && trimmed.length <= 500 && description.length <= 16000;
}

/** The request's wire JSON, compact (the bytes the outbox keeps); null when TaskInbox would refuse it. */
export function freezeTask(request: CreateInboxTaskRequest): string | null {
  try {
    fromWire(CreateInboxTaskRequestSchema, request, { strict: true });
  } catch (error) {
    if (error instanceof WireJsonError) return null;
    throw error;
  }
  const texts = [request, ...(request.subtasks ?? [])];
  return texts.every((text) => fits(text.title, text.description)) ? JSON.stringify(request) : null;
}

/** What one call means for the row: the task exists, it is refused for good, or it is sent again later. */
export type Outcome =
  | { readonly kind: 'done'; readonly code: string }
  | { readonly kind: 'refused'; readonly code: string }
  | { readonly kind: 'retry'; readonly code: string; readonly afterMs: number; readonly unrecorded: boolean };

/** The wait after `attempts` failed calls: 5 minutes, doubling up to 6 hours. */
export function backoffMs(attempts: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(Math.max(attempts - 1, 0), 10));
}

/**
 * The outcome of the `attempts`-th call: an answer (read leniently: an output) is done, `replayed` too. TaskInbox's
 * codes: invalid_input is final, daily_limit (nothing was created) waits for the next UTC day, anything else (its
 * storage, a deploy, a lost answer) is retried with the same request.
 */
export function outcomeOf(
  result: { readonly answer: unknown } | { readonly error: unknown },
  attempts: number,
  now: number,
): Outcome {
  if ('answer' in result) {
    try {
      const answer = fromWire(CreateInboxTaskResponseSchema, result.answer).message;
      return { kind: 'done', code: answer.replayed ? 'replayed' : 'created' };
    } catch (error) {
      if (!(error instanceof WireJsonError)) throw error;
      return { kind: 'retry', code: 'unreadable', afterMs: backoffMs(attempts), unrecorded: false };
    }
  }
  const message = result.error instanceof Error ? result.error.message : '';
  if (message === 'invalid_input') return { kind: 'refused', code: 'invalid_input' };
  if (message === 'daily_limit')
    return {
      kind: 'retry',
      code: 'daily_limit',
      afterMs: Math.max((Math.floor(now / DAY) + 1) * DAY - now, RETRY_BASE_MS),
      unrecorded: true,
    };
  return { kind: 'retry', code: 'unavailable', afterMs: backoffMs(attempts), unrecorded: false };
}
