/** Mail Hero's jobs: a delivery's attempts and its durable retry policy (network, 429 and 5xx retries, the route-class
 * grace, auth and route blocks with their automatic rechecks, and the retry windows), the Alarm's maintenance passes,
 * and the entry points of the pipeline modules it runs (parsing, delivery creation, content deletion, payloads). */
import { inject, step } from '@ziyixi/tracing';
import type { Env, Job } from './types.ts';
import { sha256, decryptCredential, validateTarget } from './security.ts';
import { RAW_KEY } from './ingest.ts';
import { runLifecycle } from './lifecycle.ts';
import { evaluateAlerts } from './alerts.ts';
import { recordDeletion } from './backup-artifacts.ts';
import type { OpsDeferral } from './ops-guard.ts';
import { releaseObjectCapacity, reconcileCapacity } from './capacity.ts';
import { all, CLAIM_MS, DAY, first, now, stamp, utf8 } from './pipeline-common.ts';
import { cleanupCanaryContent, deleteMessageContent, purgeDeletedContent } from './pipeline-content.ts';
import { parseJob } from './pipeline-parse.ts';
import { startAt } from './r2.ts';

export { enqueue, wake } from './pipeline-common.ts';
export { buildPayload, isCanaryRunID, syntheticCanaryMail, syntheticTestMail } from './pipeline-payload.ts';
export type { PayloadInput } from './pipeline-payload.ts';
export {
  canaryActionID,
  createDelivery,
  createSyntheticCanaryDelivery,
  createSyntheticTestDelivery,
  handleDeliveryRequest,
  requestDelivery,
} from './pipeline-create.ts';
export type { CreateOptions, DeliveryRequest } from './pipeline-create.ts';
export { CANARY_CONTENT_DAYS, cleanupCanaryContent, deleteMessageContent } from './pipeline-content.ts';
export { cleanupPreviousParses, markInterruptedJob } from './pipeline-parse.ts';

// 404/405/3xx are often a transient deploy or routing gap; auth failures are not.
export const ROUTE_BLOCK_GRACE_MS = 30 * 60_000;
export const ROUTE_BLOCK_COOLDOWN_MS = 6 * 3600_000;
// Eight cooldowns: about two days of automatic rechecks, then the owner decides.
export const ROUTE_BLOCK_MAX_RECHECKS = 8;
/** Sendable: never blocked, or an automatic recheck is due. Binds one timestamp. */
const unblockedSQL = (r: string) =>
  `(${r}.blocked_reason IS NULL OR (${r}.blocked_until IS NOT NULL AND ${r}.blocked_until<=?))`;

export function retryAfter(value: string | null, time = Date.now()): number | null {
  if (!value) return null;
  if (/^\d+$/.test(value.trim())) {
    const seconds = Number(value);
    // Extremely large valid delays pause the endpoint; they must not overflow
    // Date and accidentally turn a configuration pause into repeated sends.
    if (!Number.isFinite(seconds) || seconds > 86400) return time + 2 * DAY;
    return time + seconds * 1000;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? Math.max(time, parsed) : null;
}

/** deliverJob's row: the delivery, its message's tombstone, its revision's target and block, its endpoint's pause
 * and pace, and the global pause and pace. */
type DeliveryJobRow = {
  event_id: string;
  endpoint_revision_id: string;
  state: string;
  retry_mode: string;
  attempt_count: number;
  next_attempt_at: string;
  created_at: string;
  lease_until: string | null;
  payload_key: string | null;
  payload_sha256: string;
  blocking_since: string | null;
  content_deleted_at: string | null;
  url: string;
  auth_type: string;
  credential_ciphertext: string | null;
  credential_key_id: string | null;
  timeout_ms: number;
  blocked_reason: string | null;
  blocked_until: string | null;
  blocked_rechecks: number;
  endpoint_id: string;
  paused: number;
  archived_at: string | null;
  rate_per_minute: number;
  endpoint_next: string | null;
  send_paused: number;
  global_next: string | null;
};
const DELIVERY_JOB_SQL = `SELECT d.*,m.content_deleted_at,r.url,r.auth_type,r.credential_ciphertext,r.credential_key_id,r.timeout_ms,
    r.blocked_reason,r.blocked_until,r.blocked_rechecks,e.id endpoint_id,e.paused,e.archived_at,e.rate_per_minute,e.next_send_at endpoint_next,
    s.send_paused,s.next_send_at global_next FROM deliveries d JOIN messages m ON m.id=d.message_id
    JOIN endpoint_revisions r ON r.id=d.endpoint_revision_id JOIN webhook_endpoints e ON e.id=r.endpoint_id
    JOIN app_settings s ON s.id=1 WHERE d.event_id=?`;
/** An attempt whose result was lost (its lease ran out while sending) ends as result_unknown and waits to retry. */
async function recoverSending(env: Env, row: DeliveryJobRow, eventID: string): Promise<number> {
  if (row.lease_until && Date.parse(row.lease_until) > Date.now()) return Date.parse(row.lease_until);
  const date = now();
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE delivery_attempts SET finished_at=?,outcome='interrupted',error_code='result_unknown' WHERE event_id=? AND finished_at IS NULL
        AND EXISTS(SELECT 1 FROM deliveries WHERE event_id=? AND state='sending' AND (lease_until IS NULL OR lease_until<=?))`,
    ).bind(date, eventID, eventID, date),
    env.DB.prepare(
      `UPDATE deliveries SET state=CASE WHEN payload_key IS NULL THEN 'cancelled' WHEN retry_mode='once' THEN 'failed' ELSE 'retry_wait' END,
        last_error='result_unknown',claim_token=NULL,lease_until=NULL,next_attempt_at=? WHERE event_id=? AND state='sending' AND (lease_until IS NULL OR lease_until<=?)`,
    ).bind(stamp(Date.now() + 30_000), eventID, date),
  ]);
  return Date.now() + 30_000;
}
/** Held: the deployment's FORCE_SEND_PAUSED, pause_sending's hold, the owner's pause, the target's. */
function sendingHeld(env: Env, row: DeliveryJobRow, sendHeld: boolean): boolean {
  return (
    env.FORCE_SEND_PAUSED === 'true' ||
    env.FORCE_SEND_PAUSED === '1' ||
    sendHeld ||
    !!row.send_paused ||
    !!row.paused ||
    !!row.archived_at
  );
}
/** An event past its retry window (7 days or 48 attempts automatically, 30 days in all) fails; true when it did. */
async function expireWindow(env: Env, row: DeliveryJobRow, eventID: string): Promise<boolean> {
  const age = Date.now() - Date.parse(row.created_at);
  if (!((row.retry_mode === 'auto' && (age >= 7 * DAY || row.attempt_count >= 48)) || age >= 30 * DAY)) return false;
  await env.DB.prepare(
    `UPDATE deliveries SET state='failed',last_error='retry_window_expired' WHERE event_id=? AND state IN('pending','retry_wait')`,
  )
    .bind(eventID)
    .run();
  return true;
}
/** When the event may next be sent: its own next attempt, and the endpoint's and the global pace. */
function dueAt(row: DeliveryJobRow): number {
  return Math.max(
    Date.parse(row.next_attempt_at),
    row.endpoint_next ? Date.parse(row.endpoint_next) : 0,
    row.global_next ? Date.parse(row.global_next) : 0,
  );
}
/** The Authorization header of a Bearer or Basic credential. */
function authorization(authType: string, credential: string): string {
  if (authType === 'bearer') return `Bearer ${credential}`;
  if (!credential.includes(':')) throw new Error('credential_invalid');
  let binary = '';
  for (const b of utf8.encode(credential)) binary += String.fromCharCode(b);
  return `Basic ${btoa(binary)}`;
}
/** The target and headers of an attempt; throws when the target or a credential is unusable. */
async function requestOf(env: Env, row: DeliveryJobRow, eventID: string): Promise<{ target: URL; headers: Headers }> {
  const target = validateTarget(env, row.url);
  if (!row.credential_ciphertext || !['bearer', 'basic'].includes(row.auth_type)) throw new Error('credential_invalid');
  const credential = await decryptCredential(env, row.endpoint_revision_id, row.url, row.credential_ciphertext);
  if (!credential || /[\r\n]/.test(credential)) throw new Error('credential_invalid');
  // Identify the webhook client explicitly; some public ingress filters reject
  // an absent/default User-Agent before the consumer receives authentication.
  const headers = new Headers({
    'Content-Type': 'application/json',
    'Idempotency-Key': eventID,
    'User-Agent': 'MailHero/1.0',
  });
  headers.set('Authorization', authorization(row.auth_type, credential));
  if (env.ACCESS_SERVICE_ORIGIN && target.origin === new URL(env.ACCESS_SERVICE_ORIGIN).origin) {
    if (new URL(env.ACCESS_SERVICE_ORIGIN).protocol !== 'https:' || !env.ACCESS_CLIENT_ID || !env.ACCESS_CLIENT_SECRET)
      throw new Error('service_auth_invalid');
    headers.set('CF-Access-Client-Id', env.ACCESS_CLIENT_ID);
    headers.set('CF-Access-Client-Secret', env.ACCESS_CLIENT_SECRET);
  }
  return { target, headers };
}
/** The attempt's request; null after blocking the revision when its target or credential is unusable. */
async function prepareRequest(
  env: Env,
  row: DeliveryJobRow,
  eventID: string,
): Promise<{ target: URL; headers: Headers } | null> {
  try {
    return await requestOf(env, row, eventID);
  } catch {
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE endpoint_revisions SET blocked_reason='credential_or_target_invalid',blocked_until=NULL WHERE id=?`,
      ).bind(row.endpoint_revision_id),
      env.DB.prepare(
        `UPDATE deliveries SET last_error='credential_or_target_invalid',blocking_since=NULL WHERE event_id=?`,
      ).bind(eventID),
    ]);
    return null;
  }
}
/** The event's frozen bytes; null after failing an event whose bytes no longer match their hash. */
async function frozenPayload(env: Env, row: DeliveryJobRow, payloadKey: string): Promise<ArrayBuffer | null> {
  const object = await env.MAIL_STORE.get(payloadKey);
  if (!object) throw new Error('payload_unavailable');
  const payload = await object.arrayBuffer();
  if ((await sha256(payload)) === row.payload_sha256) return payload;
  await env.DB.prepare(
    `UPDATE deliveries SET state='failed',last_error='payload_integrity' WHERE event_id=? AND state IN('pending','retry_wait')`,
  )
    .bind(row.event_id)
    .run();
  return null;
}
/** One attempt's claim: its token on the delivery and the ID of its attempt record. */
interface Claim {
  eventID: string;
  token: string;
  attemptID: string;
}
/** Claims the event for one attempt while it is still sendable and paced, recording the attempt and the next pace;
 * null when another claim or a change got there first. */
async function claimDelivery(env: Env, row: DeliveryJobRow, eventID: string): Promise<Claim | null> {
  const token = crypto.randomUUID(),
    date = now(),
    attemptID = crypto.randomUUID();
  const claimed = await env.DB.batch([
    env.DB.prepare(
      `UPDATE deliveries SET state='sending',claim_token=?,lease_until=?,attempt_count=attempt_count+1 WHERE event_id=?
      AND state IN('pending','retry_wait') AND next_attempt_at<=? AND payload_key IS NOT NULL
      AND EXISTS(SELECT 1 FROM messages WHERE id=deliveries.message_id AND content_deleted_at IS NULL)
      AND EXISTS(SELECT 1 FROM endpoint_revisions r JOIN webhook_endpoints e ON e.id=r.endpoint_id WHERE r.id=deliveries.endpoint_revision_id AND ${unblockedSQL('r')} AND e.paused=0 AND e.archived_at IS NULL AND (e.next_send_at IS NULL OR e.next_send_at<=?))
      AND EXISTS(SELECT 1 FROM app_settings WHERE id=1 AND send_paused=0 AND (next_send_at IS NULL OR next_send_at<=?))`,
    ).bind(token, stamp(Date.now() + CLAIM_MS), eventID, date, date, date, date),
    env.DB.prepare(
      `UPDATE webhook_endpoints SET next_send_at=? WHERE id=? AND EXISTS(SELECT 1 FROM deliveries WHERE event_id=? AND claim_token=?)`,
    ).bind(stamp(Date.now() + Math.ceil(60_000 / row.rate_per_minute)), row.endpoint_id, eventID, token),
    env.DB.prepare(
      `UPDATE app_settings SET next_send_at=? WHERE id=1 AND EXISTS(SELECT 1 FROM deliveries WHERE event_id=? AND claim_token=?)`,
    ).bind(stamp(Date.now() + 6000), eventID, token),
    env.DB.prepare(
      `INSERT INTO delivery_attempts(id,event_id,attempt_no,started_at,credential_key_id) SELECT ?,event_id,attempt_count,?,? FROM deliveries WHERE event_id=? AND claim_token=?`,
    ).bind(attemptID, date, row.credential_key_id, eventID, token),
  ]);
  return claimed[0]?.meta.changes ? { eventID, token, attemptID } : null;
}
/** Last check after loading content/decrypting: mutations during those awaits must stop an unstarted HTTP request.
 * A later in-flight delete is not recall. False after releasing the claim unsent. */
async function stillAllowed(env: Env, claim: Claim): Promise<boolean> {
  const { eventID, token, attemptID } = claim;
  const allowed = await first(
    env,
    `SELECT d.event_id FROM deliveries d JOIN messages m ON m.id=d.message_id JOIN endpoint_revisions r ON r.id=d.endpoint_revision_id
    JOIN webhook_endpoints e ON e.id=r.endpoint_id JOIN app_settings s ON s.id=1 WHERE d.event_id=? AND d.claim_token=? AND d.state='sending'
    AND m.content_deleted_at IS NULL AND s.send_paused=0 AND e.paused=0 AND e.archived_at IS NULL AND ${unblockedSQL('r')}`,
    eventID,
    token,
    now(),
  );
  if (allowed && env.MAINTENANCE_MODE !== 'true') return true;
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE delivery_attempts SET finished_at=?,outcome='not_sent',error_code='state_changed' WHERE id=?`,
    ).bind(now(), attemptID),
    env.DB.prepare(
      `UPDATE deliveries SET state=CASE WHEN payload_key IS NULL THEN 'cancelled' ELSE 'retry_wait' END,last_error='state_changed',claim_token=NULL,lease_until=NULL WHERE event_id=? AND claim_token=?`,
    ).bind(eventID, token),
  ]);
  return false;
}
/** What one HTTP attempt returned: its status (null without a response), its error code and its Retry-After. */
interface Sent {
  status: number | null;
  code: string;
  responseAfter: number | null;
  start: number;
}
async function send(
  request: { target: URL; headers: Headers },
  payload: ArrayBuffer,
  timeoutMS: number,
): Promise<Sent> {
  let status: number | null = null,
    code: string,
    responseAfter: number | null = null;
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(
    () => {
      controller.abort();
    },
    Math.min(timeoutMS, 120_000),
  );
  // The receiver is another Worker behind a public name, where the runtime does not carry the trace on.
  inject(request.headers);
  try {
    const response = await fetch(request.target, {
      method: 'POST',
      headers: request.headers,
      body: payload,
      redirect: 'manual',
      signal: controller.signal,
    });
    status = response.status;
    responseAfter = retryAfter(response.headers.get('Retry-After'));
    code = `http_${status}`;
    // Response bodies are untrusted, unneeded for the acknowledgement contract,
    // and can echo credentials. Never retain them in the mail UI or logs.
    await response.body?.cancel();
  } catch {
    code = controller.signal.aborted ? 'timeout' : 'network_error';
  } finally {
    clearTimeout(timer);
  }
  return { status, code, responseAfter, start };
}
/** The class of an HTTP result: accepted, worth retrying, a route-class rejection or an auth rejection. */
function statusClass(status: number | null) {
  return {
    success: status !== null && status >= 200 && status < 300,
    transient: status === null || status === 408 || status === 429 || status >= 500,
    route: status !== null && (status === 404 || status === 405 || (status >= 300 && status < 400)),
    auth: status === 401 || status === 403,
  };
}
/** Route-class rejections retry normally within the grace period of one episode, then block the revision until an
 * automatic recheck. A manual single attempt blocks at once and ends: only automatic events wait out the cooldown, so
 * it is never resent unasked. After the last automatic recheck the block is permanent and, like an auth rejection,
 * waits for the owner. */
function routeBlock(row: DeliveryJobRow, route: boolean, finished: string) {
  const time = Date.parse(finished);
  const since = route ? (row.blocking_since ?? finished) : null;
  const grace = since !== null && row.retry_mode === 'auto' && time - Date.parse(since) < ROUTE_BLOCK_GRACE_MS;
  // A revision that is not blocked starts a new episode, whatever count an
  // older Worker (which never resets it) left behind.
  const exhausted = route && !grace && row.blocked_reason !== null && row.blocked_rechecks >= ROUTE_BLOCK_MAX_RECHECKS;
  const blockedUntil = route && !grace && !exhausted ? time + ROUTE_BLOCK_COOLDOWN_MS : null;
  return { since, grace, exhausted, blockedUntil };
}
/** What an attempt's result does to its event: its state, its next attempt and any block of its revision. */
interface Outcome {
  success: boolean;
  transient: boolean;
  grace: boolean;
  permanent: boolean;
  blocked: boolean;
  blockedUntil: number | null;
  since: string | null;
  state: string;
  next: number;
  finished: string;
}
function outcomeOf(row: DeliveryJobRow, sent: Sent): Outcome {
  const { success, transient, route, auth } = statusClass(sent.status);
  const attempt = row.attempt_count + 1,
    finished = now();
  const backoff = Math.min(6 * 3600_000, 30_000 * Math.pow(2, Math.min(attempt - 1, 16))) * (0.8 + Math.random() * 0.4);
  let next = Math.max(Date.now() + Math.round(backoff), sent.responseAfter ?? 0);
  const { since, grace, exhausted, blockedUntil } = routeBlock(row, route, finished);
  const permanent = auth || exhausted;
  const blocked = permanent || blockedUntil !== null;
  const retrying =
    (transient || grace) && row.retry_mode === 'auto' && attempt < 48 && next < Date.parse(row.created_at) + 7 * DAY;
  let state = success ? 'delivered' : retrying ? 'retry_wait' : 'failed';
  if (permanent || (blockedUntil !== null && row.retry_mode === 'auto')) state = 'retry_wait';
  if (blockedUntil !== null) next = blockedUntil;
  return { success, transient, grace, permanent, blocked, blockedUntil, since, state, next, finished };
}
/** The attempt record's outcome. A transient HTTP result that exhausts its retry window is a failure, not a
 * scheduled retry. */
function attemptOutcome(outcome: Outcome): string {
  if (outcome.success) return 'delivered';
  if (outcome.blocked) return 'rejected';
  if (outcome.state === 'failed') return 'failed';
  return outcome.transient || outcome.grace ? 'retryable' : 'rejected';
}
/** The revision's block and the endpoint's Retry-After pause or pace that an attempt's result writes. */
function targetStatements(env: Env, row: DeliveryJobRow, outcome: Outcome, sent: Sent): D1PreparedStatement[] {
  const { success, blocked, blockedUntil, finished } = outcome,
    { code, responseAfter } = sent;
  const statements: D1PreparedStatement[] = [];
  if (blocked)
    statements.push(
      env.DB.prepare(
        `UPDATE endpoint_revisions SET blocked_reason=?1,blocked_until=?2,
    blocked_rechecks=CASE WHEN blocked_reason IS NULL THEN ?3 ELSE blocked_rechecks+?3 END WHERE id=?4`,
      ).bind(
        code,
        blockedUntil === null ? null : stamp(blockedUntil),
        blockedUntil === null ? 0 : 1,
        row.endpoint_revision_id,
      ),
    );
  // Success ends only an automatic-recheck block and its recheck count;
  // permanent blocks (auth, or rechecks used up) need the owner.
  if (success)
    statements.push(
      env.DB.prepare(
        'UPDATE endpoint_revisions SET blocked_reason=NULL,blocked_until=NULL,blocked_rechecks=0 WHERE id=? AND (blocked_until IS NOT NULL OR (blocked_reason IS NULL AND blocked_rechecks<>0))',
      ).bind(row.endpoint_revision_id),
    );
  if (!success && responseAfter !== null) {
    if (responseAfter > Date.now() + DAY)
      statements.push(
        env.DB.prepare(
          `UPDATE webhook_endpoints SET paused=1,paused_reason='retry_after_over_24h',version=version+1,updated_at=? WHERE id=?`,
        ).bind(finished, row.endpoint_id),
      );
    else
      statements.push(
        env.DB.prepare('UPDATE webhook_endpoints SET next_send_at=max(COALESCE(next_send_at,?),?) WHERE id=?').bind(
          finished,
          stamp(responseAfter),
          row.endpoint_id,
        ),
      );
  }
  return statements;
}
/** Records an attempt's result: the attempt itself (immutable once finished), the event, and its target's state. */
async function recordOutcome(env: Env, row: DeliveryJobRow, claim: Claim, sent: Sent): Promise<Outcome> {
  const outcome = outcomeOf(row, sent);
  const { success, state, next, since, finished } = outcome;
  await env.DB.batch([
    // Keep the attempt's terminal result immutable. A transient HTTP result
    // that exhausts its retry window is a failure, not a scheduled retry.
    env.DB.prepare(
      `UPDATE delivery_attempts SET finished_at=?,http_status=?,duration_ms=?,outcome=?,error_code=? WHERE id=? AND finished_at IS NULL`,
    ).bind(
      finished,
      sent.status,
      Date.now() - sent.start,
      attemptOutcome(outcome),
      success ? null : sent.code,
      claim.attemptID,
    ),
    env.DB.prepare(
      `UPDATE deliveries SET state=CASE WHEN payload_key IS NULL AND ?<>'delivered' THEN 'cancelled' ELSE ? END,delivered_at=?,last_error=?,next_attempt_at=?,blocking_since=?,claim_token=NULL,lease_until=NULL WHERE event_id=? AND claim_token=?`,
    ).bind(
      state,
      state,
      success ? finished : null,
      success ? null : sent.code,
      stamp(next),
      since,
      claim.eventID,
      claim.token,
    ),
    ...targetStatements(env, row, outcome, sent),
  ]);
  return outcome;
}
/** Sends one attempt of a due event and records its result; returns when to run the job again (null: not by
 * itself). */
async function attemptDelivery(
  env: Env,
  row: DeliveryJobRow,
  eventID: string,
  payloadKey: string,
): Promise<number | null> {
  const request = await prepareRequest(env, row, eventID);
  if (!request) return null;
  const payload = await frozenPayload(env, row, payloadKey);
  if (!payload) return null;
  const claim = await claimDelivery(env, row, eventID);
  if (!claim) return Date.now() + 6000;
  if (!(await stillAllowed(env, claim))) return null;
  const sent = await send(request, payload, row.timeout_ms);
  const { state, permanent, next } = await recordOutcome(env, row, claim, sent);
  const pausedLong = sent.responseAfter !== null && sent.responseAfter > Date.now() + DAY;
  if (state !== 'retry_wait' || permanent || pausedLong) return null;
  return next;
}
async function deliverJob(env: Env, eventID: string, attempts = 0, sendHeld = false): Promise<number | null> {
  const row = await first<DeliveryJobRow>(env, DELIVERY_JOB_SQL, eventID);
  if (!row) return Date.now() + Math.min(6 * 3600_000, 30_000 * 2 ** Math.min(attempts, 10));
  if (['delivered', 'failed', 'cancelled'].includes(row.state)) return null;
  if (row.state === 'sending') return recoverSending(env, row, eventID);
  if (row.content_deleted_at || !row.payload_key) {
    await env.DB.prepare(
      `UPDATE deliveries SET state='cancelled',last_error='content_deleted' WHERE event_id=? AND state IN('pending','retry_wait')`,
    )
      .bind(eventID)
      .run();
    return null;
  }
  // The job ends while held; the repair pass schedules it again once the hold is gone (an ended hold wakes that pass
  // at once).
  if (sendingHeld(env, row, sendHeld)) return null;
  // A cooldown block re-runs this job when its automatic recheck is due.
  if (row.blocked_reason && (!row.blocked_until || Date.parse(row.blocked_until) > Date.now()))
    return row.blocked_until ? Date.parse(row.blocked_until) : null;
  if (await expireWindow(env, row, eventID)) return null;
  const due = dueAt(row);
  if (due > Date.now()) return due;
  return attemptDelivery(env, row, eventID, row.payload_key);
}

/** One job. `sendHeld`: pause_sending's hold (the coordinator's), which a delivery obeys as it obeys FORCE_SEND_PAUSED. */
export async function runJob(env: Env, job: Job, attempts = 0, sendHeld = false): Promise<number | null> {
  if (env.MAINTENANCE_MODE === 'true') return Date.now() + DAY;
  // Each run is an Alarm of its own: the mail's and the event's IDs are what join it to the runs before it.
  if (job.type === 'parse')
    return step('mail.parse', [RAW_KEY.exec(job.key)?.[1] ?? ''], () => parseJob(env, job.key, attempts));
  return step('mail.deliver', [job.eventID], () => deliverJob(env, job.eventID, attempts, sendHeld));
}

/** A maintenance pass's result: the jobs to schedule, and when the next pass runs. */
type MaintenancePass = { jobs: Job[]; continueSoon: boolean; nextDelayMS?: number };
/** A shed guard (contracts/ops-v1) defers only cleanup; alert evaluation always runs. A job records its run only
 * once it has caught up, so the 48 h bound covers the whole backlog, not one bounded batch of it: once due, a job
 * keeps its normal cadence until nothing is left. */
async function alertsPhase(env: Env, deferral?: OpsDeferral): Promise<MaintenancePass> {
  await evaluateAlerts(env);
  if (!deferral?.defers('canary_cleanup')) {
    // A failure is retried next cycle; it must not hold the phase cycle (repair) on this phase.
    try {
      if (!(await cleanupCanaryContent(env))) deferral?.ran('canary_cleanup');
    } catch {
      /* next cycle */
    }
  }
  await env.DB.prepare(
    "INSERT INTO maintenance(id,value) VALUES('maintenance_phase','repair') ON CONFLICT(id) DO UPDATE SET value=excluded.value",
  ).run();
  return { jobs: [], continueSoon: false, nextDelayMS: 600_000 };
}
async function lifecyclePhase(env: Env, deferral?: OpsDeferral): Promise<MaintenancePass> {
  // A prior full purge is resumed instead of starting another large batch.
  const deleted = await all<{ id: string }>(
    env,
    `SELECT id FROM messages WHERE content_purge_pending=1 ORDER BY id LIMIT 1`,
  );
  const [pending] = deleted;
  if (pending) {
    await purgeDeletedContent(env, pending.id);
    await env.DB.prepare('INSERT OR IGNORE INTO maintenance(id,value) VALUES(?,?)')
      .bind(`purged:${pending.id}`, now())
      .run();
  } else if (!deferral?.defers('lifecycle_retention')) {
    const lifecycle = await runLifecycle(env, {
      deleteContent: (id, version, resolved) => deleteMessageContent(env, id, version, resolved ?? true),
      withMutation: (operation) => operation(),
    });
    // At most two items a pass: only a pass that left nothing due counts as the job's run.
    if (!lifecycle.continueSoon) deferral?.ran('lifecycle_retention');
  }
  await env.DB.prepare("UPDATE maintenance SET value='alerts' WHERE id='maintenance_phase'").run();
  return { jobs: [], continueSoon: true, nextDelayMS: 1000 };
}
/** Parse jobs for messages waiting to be parsed, with an expired parse claim, or parsed as a forward without a
 * delivery. Separate index ranges: an OR here would scan every stored message. */
async function parseJobsDue(env: Env, date: string): Promise<Job[]> {
  const live = "origin='cloudflare' AND content_deleted_at IS NULL AND raw_expired_at IS NULL AND raw_key IS NOT NULL";
  const messages = [
    ...(await all<{ raw_key: string }>(
      env,
      `SELECT raw_key FROM messages INDEXED BY messages_live_lifecycle_idx WHERE parse_state='pending' AND ${live} ORDER BY received_at LIMIT 100`,
    )),
    ...(await all<{ raw_key: string }>(
      env,
      `SELECT raw_key FROM messages INDEXED BY messages_live_lifecycle_idx WHERE parse_state='parsing' AND lease_until<=? AND ${live} ORDER BY received_at LIMIT 100`,
      date,
    )),
    ...(await all<{ raw_key: string }>(
      env,
      `SELECT m.raw_key FROM messages m INDEXED BY messages_unsettled_idx WHERE m.origin='cloudflare' AND m.content_deleted_at IS NULL AND m.retention_started_at IS NULL
      AND m.raw_expired_at IS NULL AND m.raw_key IS NOT NULL AND m.parse_state='ready' AND m.receive_mode='forward'
      AND NOT EXISTS(SELECT 1 FROM deliveries WHERE message_id=m.id) ORDER BY m.received_at LIMIT 100`,
    )),
  ];
  return [...new Set(messages.map((message) => message.raw_key))].map((key) => ({ type: 'parse', key }));
}
/** Route-class blocks written without a cooldown (before 0008, by the older Worker during the deploy gap or after a
 * rollback) get their recheck now. Blocks whose automatic rechecks are used up stay permanent. Events held by a pause
 * or a block past their window then fail as deliverJob would on its next run, so the in-flight set stays bounded in
 * time. */
async function repairHolds(env: Env, date: string): Promise<void> {
  await env.DB.prepare(
    `UPDATE endpoint_revisions SET blocked_until=? WHERE id IN(SELECT id FROM endpoint_revisions INDEXED BY endpoint_revisions_uncooled_idx
    WHERE blocked_reason IS NOT NULL AND blocked_until IS NULL AND (blocked_reason IN('http_404','http_405') OR blocked_reason GLOB 'http_3[0-9][0-9]') AND blocked_rechecks<${ROUTE_BLOCK_MAX_RECHECKS})`,
  )
    .bind(date)
    .run();
  await env.DB.prepare(
    `UPDATE deliveries SET state='failed',last_error='retry_window_expired' WHERE event_id IN(SELECT event_id FROM deliveries
    INDEXED BY deliveries_waiting_created_idx WHERE state IN('pending','retry_wait') AND created_at<=? AND (retry_mode='auto' OR created_at<=?) ORDER BY created_at LIMIT 20)`,
  )
    .bind(stamp(Date.now() - 7 * DAY), stamp(Date.now() - 30 * DAY))
    .run();
}
/** Only due events: a job that is not yet due is already scheduled, and pulling it forward would spend an alarm
 * just to reschedule it. */
async function deliveryJobsDue(env: Env, date: string): Promise<Job[]> {
  const deliveries = await all<{ event_id: string }>(
    env,
    `SELECT d.event_id FROM deliveries d INDEXED BY deliveries_due_idx JOIN endpoint_revisions r ON r.id=d.endpoint_revision_id
    JOIN webhook_endpoints e ON e.id=r.endpoint_id JOIN app_settings s ON s.id=1 WHERE d.state IN('pending','retry_wait','sending')
    AND (d.state='sending' OR (d.next_attempt_at<=? AND e.paused=0 AND e.archived_at IS NULL AND s.send_paused=0 AND ${unblockedSQL('r')}))
    ORDER BY d.next_attempt_at LIMIT 100`,
    date,
    date,
  );
  return deliveries.map((delivery) => ({ type: 'deliver', eventID: delivery.event_id }));
}
/** One page of raw objects: an object without a receipt gets a parse job; a duplicate arrival's object goes. */
async function reconcileRawPage(env: Env, objects: R2Object[], jobs: Job[]): Promise<void> {
  const candidates = objects.flatMap((o) => {
    const id = RAW_KEY.exec(o.key)?.[1];
    return id ? [{ id, key: o.key }] : [];
  });
  if (!candidates.length) return;
  const known = await all<{ external_id: string; message_id: string }>(
    env,
    `SELECT i.external_id,i.message_id,m.content_deleted_at,m.raw_expired_at FROM ingest_receipts i JOIN messages m ON m.id=i.message_id WHERE i.external_id IN(${candidates.map(() => '?').join(',')})`,
    ...candidates.map((o) => o.id),
  );
  const seen = new Set(known.map((row) => row.external_id));
  const duplicates = new Set(known.filter((row) => row.message_id !== row.external_id).map((row) => row.external_id));
  for (const object of candidates) {
    if (!seen.has(object.id)) jobs.push({ type: 'parse', key: object.key });
    else if (duplicates.has(object.id)) {
      await env.MAIL_STORE.delete(object.key);
      await releaseObjectCapacity(env, object.key);
    }
  }
}
/** Continue recovery pages promptly, but do not rescan an idle bucket every ten minutes merely because the
 * independent alert clock is due. A shed guard defers this safety net (jobs are registered before the R2 write)
 * within its bound: only the start of a new pass. A pass in progress keeps its 10-minute pages, and only a finished
 * pass counts as the job's run, so under a renewed guard a full scan still ends within about 48 h plus its pages
 * (one read gives both the cursor and the checkpoint). */
async function reconcileRaw(env: Env, jobs: Job[], deferral?: OpsDeferral): Promise<void> {
  const reconcile = new Map(
    (
      await all<{ id: string; value: string }>(
        env,
        "SELECT id,value FROM maintenance WHERE id IN('raw_reconcile_cursor','raw_reconcile_after')",
      )
    ).map((row) => [row.id, row.value]),
  );
  const cursor = reconcile.get('raw_reconcile_cursor') || undefined,
    after = reconcile.get('raw_reconcile_after');
  const deferred = !cursor && !!deferral?.defers('raw_reconcile');
  const due = !deferred && (after === undefined || Number(after) <= Date.now());
  if (!due) return;
  const raw = await env.MAIL_STORE.list({ prefix: 'raw/', limit: 100, ...startAt(cursor) });
  await reconcileRawPage(env, raw.objects, jobs);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO maintenance(id,value) VALUES('raw_reconcile_cursor',?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
    ).bind(raw.truncated ? raw.cursor : ''),
    env.DB.prepare(
      "INSERT INTO maintenance(id,value) VALUES('raw_reconcile_after',?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
    ).bind(String(Date.now() + (raw.truncated ? 600_000 : DAY))),
  ]);
  await collectOrphans(env);
  if (!raw.truncated) deferral?.ran('raw_reconcile');
}
async function repairPhase(env: Env, deferral?: OpsDeferral): Promise<MaintenancePass> {
  const date = now();
  const jobs = await parseJobsDue(env, date);
  await repairHolds(env, date);
  jobs.push(...(await deliveryJobsDue(env, date)));
  await reconcileRaw(env, jobs, deferral);
  await reconcileCapacity(env);
  await env.DB.prepare(
    "INSERT INTO maintenance(id,value) VALUES('maintenance_phase','lifecycle') ON CONFLICT(id) DO UPDATE SET value=excluded.value",
  ).run();
  return { jobs, continueSoon: true, nextDelayMS: 1000 };
}
/** Three separate Alarm invocations keep each pass within the 50 D1 queries this
 * app allows one. The short phase handoff is durable; alerts are evaluated every 10 minutes. */
export async function runMaintenance(env: Env, deferral?: OpsDeferral): Promise<MaintenancePass> {
  if (env.MAINTENANCE_MODE === 'true') return { jobs: [], continueSoon: false };
  const phase =
    (await first<{ value: string }>(env, "SELECT value FROM maintenance WHERE id='maintenance_phase'"))?.value ??
    'repair';
  if (phase === 'alerts') return alertsPhase(env, deferral);
  if (phase === 'lifecycle') return lifecyclePhase(env, deferral);
  return repairPhase(env, deferral);
}

/** The message rows that own parsed objects, as orphan collection reads them. */
type ParsedOwner = {
  id: string;
  parsed_key: string | null;
  claim_token: string | null;
  lease_until: string | null;
  content_deleted_at: string | null;
};
/** Parsed objects older than an hour that no live message or claim owns go, and a claim's capacity once its
 * prefix is empty. */
async function collectParsedOrphans(env: Env, candidates: R2Object[]): Promise<void> {
  const ids = [...new Set(candidates.map((object) => object.key.split('/')[1] ?? ''))];
  if (!ids.length) return;
  const rows = await all<ParsedOwner>(
    env,
    `SELECT id,parsed_key,claim_token,lease_until,content_deleted_at FROM messages WHERE id IN(${ids.map(() => '?').join(',')})`,
    ...ids,
  );
  const records = new Map(rows.map((row) => [row.id, row]));
  for (const row of rows)
    if (row.content_deleted_at) await recordDeletion(env, row.id, 'content', row.content_deleted_at);
  const remove = candidates
    .filter((object) => {
      const parts = object.key.split('/'),
        record = records.get(parts[1] ?? '');
      if (!record || record.content_deleted_at) return true;
      if (record.parsed_key?.startsWith(`${parts.slice(0, 3).join('/')}/`)) return false;
      return !(
        record.claim_token === parts[2] &&
        record.lease_until !== null &&
        Date.parse(record.lease_until) > Date.now()
      );
    })
    .map((object) => object.key);
  if (!remove.length) return;
  await env.MAIL_STORE.delete(remove);
  for (const claim of new Set(remove.map((key) => key.split('/').slice(0, 3).join('/')))) {
    if (!(await env.MAIL_STORE.list({ prefix: claim + '/', limit: 1 })).objects.length)
      await releaseObjectCapacity(env, claim);
  }
}
/** Payload objects older than an hour that no delivery refers to go with their capacity. */
async function collectPayloadOrphans(env: Env, candidates: R2Object[]): Promise<void> {
  const ids = [...new Set(candidates.map((object) => object.key.slice(8, -5)))];
  if (!ids.length) return;
  const rows = await all<{
    id: string;
    message_id: string;
    payload_key: string | null;
    content_deleted_at: string | null;
  }>(
    env,
    `SELECT d.event_id id,d.message_id,d.payload_key,m.content_deleted_at FROM deliveries d JOIN messages m ON m.id=d.message_id WHERE d.event_id IN(${ids.map(() => '?').join(',')})`,
    ...ids,
  );
  const records = new Map(rows.map((row) => [row.id, row]));
  for (const row of rows)
    if (row.content_deleted_at) await recordDeletion(env, row.message_id, 'content', row.content_deleted_at);
  const remove = candidates
    .filter((object) => records.get(object.key.slice(8, -5))?.payload_key !== object.key)
    .map((object) => object.key);
  if (!remove.length) return;
  await env.MAIL_STORE.delete(remove);
  for (const key of remove) await releaseObjectCapacity(env, key);
}
async function collectOrphans(env: Env): Promise<void> {
  for (const prefix of ['parsed/', 'payload/']) {
    const cursorID = `gc:${prefix}`,
      cursor = (await first<{ value: string }>(env, 'SELECT value FROM maintenance WHERE id=?', cursorID))?.value;
    const page = await env.MAIL_STORE.list({ prefix, limit: 50, ...startAt(cursor) });
    const candidates = page.objects.filter((object) => Date.now() - object.uploaded.getTime() > 3600_000);
    if (prefix === 'parsed/') await collectParsedOrphans(env, candidates);
    else await collectPayloadOrphans(env, candidates);
    await env.DB.prepare(
      'INSERT INTO maintenance(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value',
    )
      .bind(cursorID, page.truncated ? page.cursor : '')
      .run();
  }
}
