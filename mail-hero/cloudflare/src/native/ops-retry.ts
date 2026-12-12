/** retry_failed_deliveries in D1 (ops-catalog.ts runs it inside runOp): the owner's retry (api-deliveries.ts
 * RETRY_ONCE_SET) of the failed deliveries a retry may fix, at most MAX_RETRIES_PER_RUN of them in one statement. Every
 * statement here is bounded and reads ids, states, codes and times only: never a subject, address, body, header,
 * target URL, credential or remote response. Kept free of `cloudflare:workers` so Node tests import it directly.
 *
 * A delivery qualifies when its retry is the owner's retry of the same event, unattended, and cannot surprise anyone:
 * - real mail (origin `cloudflare`), its content kept, its retention clock not started (the partial index
 *   messages_unsettled_idx, which the delivery_failed signal counts over), parsed, with no policy error and no review
 *   needed (needs_review stops automatic business);
 * - the message's last event (its highest generation), failed, with nothing of the message delivered or in flight,
 *   never a second event of mail one of its events reached. This and the rules below make the set a subset of the
 *   mail the delivery_failed signal counts: that count also holds mail whose last event the owner cancelled or a
 *   structural error failed while an older one failed for a retryable reason. That mail stays for the owner, so the
 *   count can stay above zero after a run and the next one answers nothing_to_retry;
 * - its frozen payload kept and the event created within RETRY_WINDOW_MS (the owner's retry window);
 * - its frozen revision the current revision of the default target, in forward mode, sending not paused, the target
 *   neither paused nor archived, the revision not blocked unless its automatic recheck is due (as the scheduler sees
 *   it): a superseded URL or credential is never used again unattended. A revision due for its last automatic recheck
 *   (ROUTE_BLOCK_MAX_RECHECKS cooldowns used) counts as blocked: a route answer there blocks it until the owner lifts
 *   it (pipeline.ts deliverJob), so a run never starts on that recheck, which stays with the automatic events and the
 *   owner;
 * - its last error one a retry may fix (RETRYABLE_ERRORS and RETRYABLE_STATUS_GLOBS). Anything else is structural,
 *   an authentication or a policy failure (a consumer's 4xx refusal of these exact bytes, 401/403, an invalid target
 *   or credential, a payload that fails its hash, an event that was never built) and stays failed for the owner.
 * The event whose next attempt fell due first goes first, then the oldest mail. A retry that fails again sets its next
 * attempt after its backoff (pipeline.ts deliverJob), so it goes behind every event not retried since: 20 events that
 * keep failing never hold the run's places while others wait. Each run gives an event at most one attempt; the window
 * is the owner's, past the automatic seven days or 48 attempts. */
import type { Env } from './types.ts';
import { RETRY_ONCE_SET, RETRY_WINDOW_MS } from './api-deliveries.ts';
import { ROUTE_BLOCK_MAX_RECHECKS } from './pipeline.ts';
import { MAX_RETRIES_PER_RUN, type RetryFacts, type RetryTarget } from './ops-catalog.ts';

/** Failure codes (deliveries.last_error) a retry may fix: an attempt window that ran out (after a pause, a block or a
 * long outage), an attempt whose result is unknown (the consumer dedupes the same event ID), and transient or
 * route-class HTTP results (pipeline.ts deliverJob: 408, 429, 5xx; 404, 405 and redirects, read as a deploy or routing
 * gap: they block a revision for cooldowns with automatic rechecks, and for the owner only once those are used up). */
export const RETRYABLE_ERRORS = [
  'retry_window_expired',
  'result_unknown',
  'network_error',
  'timeout',
  'http_408',
  'http_429',
  'http_404',
  'http_405',
] as const;
/** The status classes among them, as GLOB patterns: 5xx and 3xx. */
export const RETRYABLE_STATUS_GLOBS = ['http_5[0-9][0-9]', 'http_3[0-9][0-9]'] as const;
const retryableSQL = (column: string) =>
  `(${column} IN(${RETRYABLE_ERRORS.map((code) => `'${code}'`).join(',')})` +
  RETRYABLE_STATUS_GLOBS.map((glob) => ` OR ${column} GLOB '${glob}'`).join('') +
  ')';

/** The qualifying deliveries, in no order. Binds: the time (ISO, a due recheck), the window's start (ISO). */
const ELIGIBLE = `FROM messages m INDEXED BY messages_unsettled_idx
  JOIN deliveries d ON d.message_id=m.id JOIN app_settings s ON s.id=1 JOIN webhook_endpoints e ON e.id=s.current_endpoint_id
  JOIN endpoint_revisions r ON r.id=e.current_revision_id
  WHERE m.origin='cloudflare' AND m.content_deleted_at IS NULL AND m.retention_started_at IS NULL
    AND m.parse_state='ready' AND m.policy_error IS NULL AND m.needs_review=0
    AND s.mode='forward' AND s.send_paused=0 AND e.paused=0 AND e.archived_at IS NULL
    AND (r.blocked_reason IS NULL OR (r.blocked_until IS NOT NULL AND r.blocked_until<=? AND r.blocked_rechecks<${ROUTE_BLOCK_MAX_RECHECKS}))
    AND d.endpoint_revision_id=r.id AND d.state='failed' AND d.payload_key IS NOT NULL AND d.created_at>=?
    AND ${retryableSQL('d.last_error')}
    AND d.generation=(SELECT max(x.generation) FROM deliveries x WHERE x.message_id=m.id)
    AND NOT EXISTS(SELECT 1 FROM deliveries x WHERE x.message_id=m.id AND x.state IN('delivered','pending','retry_wait','sending'))`;
/** The qualifying deliveries' event IDs, the next attempt due first, then the oldest mail. The sort reads the whole
 * unsettled range, as the delivery_failed count does on every status read. Binds: ELIGIBLE's. */
export const ELIGIBLE_SQL = `SELECT d.event_id ${ELIGIBLE}
  ORDER BY d.next_attempt_at,m.received_at,m.id`;
/** runOp's one read: the owner's pause, the default target and its holds, and whether any delivery qualifies (in no
 * order, so the walk stops at the first). Binds: ELIGIBLE's. */
export const RETRY_TARGET_SQL = `SELECT s.mode,s.send_paused,s.current_endpoint_id,e.paused,e.archived_at,r.blocked_reason,r.blocked_until,r.blocked_rechecks,
  EXISTS(SELECT 1 ${ELIGIBLE}) eligible
  FROM app_settings s LEFT JOIN webhook_endpoints e ON e.id=s.current_endpoint_id LEFT JOIN endpoint_revisions r ON r.id=e.current_revision_id WHERE s.id=1`;
/** The pass: one statement, which picks and sets its deliveries pending at once (a delivery that changed in between is
 * no longer picked, ELIGIBLE_SQL's state included), each found by its event ID. Binds: the time it is due, then
 * ELIGIBLE_SQL's, then the bound. */
export const RETRY_SQL = `UPDATE deliveries SET ${RETRY_ONCE_SET} WHERE event_id IN(${ELIGIBLE_SQL} LIMIT ?) RETURNING event_id`;

const iso = (time: number) => new Date(time).toISOString();
const windowStart = (now: number) => iso(now - RETRY_WINDOW_MS);

/** The facts the coordinator holds (ops-catalog.ts RetryFacts): the deployment's variables, pause_sending's hold and the
 * snapshot lease. */
export function retryFacts(
  env: Pick<Env, 'MAINTENANCE_MODE' | 'FORCE_SEND_PAUSED'>,
  backupActive: boolean,
  opPaused = false,
): RetryFacts {
  const forceSendPaused = env.FORCE_SEND_PAUSED === 'true' || env.FORCE_SEND_PAUSED === '1';
  return { maintenance: env.MAINTENANCE_MODE === 'true', forceSendPaused, opPaused, backupActive };
}
/** RETRY_TARGET_SQL's row: the settings, the current endpoint and its revision (null without one), and ELIGIBLE. */
interface RetryTargetRow {
  mode: string;
  send_paused: number;
  current_endpoint_id: string | null;
  paused: number | null;
  archived_at: string | null;
  blocked_reason: string | null;
  blocked_until: string | null;
  blocked_rechecks: number | null;
  eligible: number;
}
/** runOp's one D1 read (RETRY_TARGET_SQL) at the time `now`. The revision is blocked for a run while its block holds
 * (no recheck due) and when the recheck due is its last one, as ELIGIBLE excludes it. */
export async function retryTarget(env: Pick<Env, 'DB'>, now: number): Promise<RetryTarget> {
  const row = await env.DB.prepare(RETRY_TARGET_SQL).bind(iso(now), windowStart(now)).first<RetryTargetRow>();
  if (!row) throw new Error('settings_unavailable');
  return {
    sendPaused: !!row.send_paused,
    forwarding: row.mode === 'forward' && !!row.current_endpoint_id,
    endpointPaused: !!row.paused || !!row.archived_at,
    endpointBlocked:
      !!row.blocked_reason &&
      (!row.blocked_until ||
        Date.parse(row.blocked_until) > now ||
        Number(row.blocked_rechecks) >= ROUTE_BLOCK_MAX_RECHECKS),
    eligible: !!row.eligible,
  };
}
/** The pass (RETRY_SQL): the event IDs it set pending, at most MAX_RETRIES_PER_RUN, due at `now`. */
export async function retryFailedDeliveries(env: Pick<Env, 'DB'>, now: number): Promise<string[]> {
  const result = await env.DB.prepare(RETRY_SQL)
    .bind(iso(now), iso(now), windowStart(now), MAX_RETRIES_PER_RUN)
    .all<{ event_id: string }>();
  return result.results.map((row) => row.event_id);
}
