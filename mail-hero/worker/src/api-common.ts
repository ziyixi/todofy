// What the owner API's modules share (api-messages.ts, api-deliveries.ts, api-endpoints.ts, api-settings.ts): D1
// helpers, the AIP-155 action ledger (ui_actions), and the delivery and endpoint rows. These modules take plain inputs
// and answer D1 rows; api-v2.ts maps mailhero.ui.v2 requests to them and their rows to its messages. They throw
// HttpError with a code of their own (security.ts), which api-v2.ts maps to an ErrorInfo reason (errors.proto); the
// admin bootstrap (deploy/configure-webhook.mjs) prints the same codes.
import type { Env } from './types';
import { HttpError, actionHash } from './security.ts';

/** A D1 row as the API's mapping (api-v2.ts) reads it: each value checked where it is used. */
export type Row = Record<string, unknown>;
export const now = () => new Date().toISOString();
/** The resource changed since the version the request carried (ETAG_MISMATCH). */
export function conflict(message = '状态已改变，请刷新后重试'): never {
  throw new HttpError(409, 'etag_mismatch', message);
}
export function bad(message: string, code = 'invalid_request'): never {
  throw new HttpError(400, code, message);
}
export function missing(): never {
  throw new HttpError(404, 'not_found', '记录不存在');
}
export function gone(): never {
  throw new HttpError(410, 'content_deleted', '内容已删除');
}
export const paused = (env: Env) => env.FORCE_SEND_PAUSED === 'true' || env.FORCE_SEND_PAUSED === '1';
/** pause_sending's hold in force (ops-catalog.ts), read from the coordinator: its end (epoch ms), or null. A read that
 * fails answers null: a held delivery still waits, the coordinator enforcing the hold itself (pipeline.ts deliverJob). */
export async function sendPauseUntil(env: Pick<Env, 'COORDINATOR'>): Promise<number | null> {
  try {
    const response = await env.COORDINATOR.get(env.COORDINATOR.idFromName('inbox-v1')).fetch(
      'https://coordinator/ops/pause',
      { method: 'GET', signal: AbortSignal.timeout(3000) },
    );
    if (!response.ok) return null;
    const value = await response.json<{ until?: unknown }>();
    return typeof value.until === 'number' && Number.isFinite(value.until) ? value.until : null;
  } catch {
    return null;
  }
}
export function uuid(value: unknown, field = 'ID'): string {
  if (
    typeof value !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  )
    return bad(`${field} 无效`);
  return value;
}
export function boolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') return bad(`${field} 必须为布尔值`);
  return value;
}
/** The first row of a query, typed as the caller states its columns (as D1's own first<T>() does). */
export async function first<T extends object = Row>(env: Env, sql: string, ...values: unknown[]): Promise<T | null> {
  return env.DB.prepare(sql)
    .bind(...values)
    .first<T>();
}
export async function rows<T extends object = Row>(env: Env, sql: string, ...values: unknown[]): Promise<T[]> {
  const result = await env.DB.prepare(sql)
    .bind(...values)
    .all<T>();
  return result.results;
}
export async function required<T extends object = Row>(env: Env, sql: string, ...values: unknown[]): Promise<T> {
  return (await first<T>(env, sql, ...values)) ?? missing();
}

/** Conditions of a WHERE clause, all of which hold, and the values their `?` bind, in order. */
export interface Conditions {
  conditions: string[];
  binds: unknown[];
}

/** A keyset position in a list ordered by (time DESC, id DESC): the last row of the previous page. */
export interface Cursor {
  time: string;
  id: string;
}
/** A page of rows, and the cursor of the next one (null on the last page). */
export interface Page {
  items: Row[];
  next: Cursor | null;
}
/** The page of `items` (queried with LIMIT limit + 1): the extra row only says there is a next page. Its time and ID
 * fields are NOT NULL text columns. */
export function paged(items: Row[], limit: number, timeField: string, idField: string): Page {
  if (items.length <= limit) return { items, next: null };
  const page = items.slice(0, limit),
    last = page.at(-1);
  return {
    items: page,
    next: last === undefined ? null : { time: String(last[timeField]), id: String(last[idField]) },
  };
}

/** A ui_actions row: the reservation of one owner request (AIP-155), and its result once it has one. */
export interface ActionRow {
  id: string;
  owner: string;
  action_request_id: string;
  operation: string;
  resource_id: string | null;
  request_hash: string;
  result_ref: string | null;
  http_status: number | null;
  created_at: string;
}
/** An owner request to reserve: its request ID as sent, the operation, the resource and the input it hashes. */
export interface ActionRequest {
  readonly id: unknown;
  readonly operation: string;
  readonly resource: string;
  readonly input: unknown;
}
// An action reservation is an intent, not an acknowledgement of its side effect.
// Retrying the same request resumes an unfinished idempotent operation.
export async function action(env: Env, owner: string, request: ActionRequest): Promise<ActionRow> {
  const { operation, resource, input } = request;
  const id = uuid(request.id, 'action_request_id');
  const hash = await actionHash(env, [operation, resource, input]);
  // Reserve and read in one D1 call; a failed read rolls back the reservation before any side effect.
  const [, selected] = await env.DB.batch<ActionRow>([
    env.DB.prepare(
      `INSERT OR IGNORE INTO ui_actions(id,owner,action_request_id,operation,resource_id,request_hash,created_at) VALUES(?,?,?,?,?,?,?)`,
    ).bind(crypto.randomUUID(), owner, id, operation, resource || null, hash, now()),
    env.DB.prepare('SELECT * FROM ui_actions WHERE owner=? AND action_request_id=?').bind(owner, id),
  ]);
  const entry = selected?.results[0] ?? missing();
  if (entry.operation !== operation || entry.request_hash !== hash || (entry.resource_id || '') !== resource) {
    throw new HttpError(400, 'request_id_reused', '操作 ID 已用于不同请求');
  }
  return entry;
}
export async function finishAction(env: Env, entry: ActionRow, result: string, status: number): Promise<void> {
  await env.DB.prepare('UPDATE ui_actions SET result_ref=?,http_status=? WHERE id=?')
    .bind(result, status, entry.id)
    .run();
}

export const deliverySelect = `SELECT d.event_id,d.message_id,e.id endpoint_id,COALESCE(m.subject,'') subject,
COALESCE(m.from_text,'') "from",e.label endpoint_label,r.url endpoint_url,d.state,d.attempt_count,d.created_at,
d.next_attempt_at,d.delivered_at,d.last_error,d.generation,d.replay_of_event_id,d.retry_mode,
(m.content_deleted_at IS NOT NULL) content_deleted,(m.canary_run_id IS NOT NULL) canary,e.paused endpoint_paused,s.send_paused global_paused,r.blocked_reason,r.blocked_until
FROM deliveries d JOIN messages m ON m.id=d.message_id JOIN endpoint_revisions r ON r.id=d.endpoint_revision_id
JOIN webhook_endpoints e ON e.id=r.endpoint_id JOIN app_settings s ON s.id=1`;
/** deliverySelect's row. */
export type DeliveryRow = {
  event_id: string;
  message_id: string;
  endpoint_id: string;
  subject: string;
  from: string;
  endpoint_label: string;
  endpoint_url: string;
  state: string;
  attempt_count: number;
  created_at: string;
  next_attempt_at: string;
  delivered_at: string | null;
  last_error: string | null;
  generation: number;
  replay_of_event_id: string | null;
  retry_mode: string;
  content_deleted: number;
  canary: number;
  endpoint_paused: number;
  global_paused: number;
  blocked_reason: string | null;
  blocked_until: string | null;
};
/** A delivery as the owner API answers it: the row without its pause inputs, with flags and the effective state. */
export type DeliveryView = Omit<
  DeliveryRow,
  'endpoint_paused' | 'global_paused' | 'blocked_reason' | 'blocked_until' | 'content_deleted' | 'canary'
> & { content_deleted: boolean; canary: boolean; effective_state: string };
/** A delivery row for the owner API. `opPaused`: pause_sending's hold is in force (sendPauseUntil), a hold like the
 * deployment's FORCE_SEND_PAUSED. */
export function deliveryJSON(env: Env, row: DeliveryRow, opPaused = false): DeliveryView {
  const { endpoint_paused, global_paused, blocked_reason, blocked_until, ...value } = row;
  // An expired cooldown is not a pause: the scheduler sends on the next attempt.
  const blocked = blocked_reason && (!blocked_until || Date.parse(blocked_until) > Date.now());
  const held =
    ['pending', 'retry_wait'].includes(value.state) &&
    (endpoint_paused || global_paused || blocked || paused(env) || opPaused);
  return {
    ...value,
    content_deleted: !!value.content_deleted,
    // A contracts/ops-v1 canary (synthetic); the UI labels it.
    canary: !!value.canary,
    effective_state: held ? 'paused' : value.state,
  };
}
export async function delivery(env: Env, id: string): Promise<DeliveryView> {
  const row = await required<DeliveryRow>(env, deliverySelect + ' WHERE d.event_id=?', id);
  return deliveryJSON(env, row, ['pending', 'retry_wait'].includes(row.state) && (await sendPauseUntil(env)) !== null);
}

export const endpointSelect = `SELECT e.id,e.label,r.url,r.auth_type,(r.credential_ciphertext IS NOT NULL) credential_configured,
e.rate_per_minute,r.timeout_ms/1000 timeout_seconds,e.paused,e.paused_reason,r.blocked_reason,r.blocked_until,r.blocked_rechecks,e.version,
e.current_revision_id,e.archived_at,e.created_at,r.revision,r.credential_ciphertext FROM webhook_endpoints e
JOIN endpoint_revisions r ON r.id=e.current_revision_id`;
/** endpointSelect's row. */
export type EndpointRow = {
  id: string;
  label: string;
  url: string;
  auth_type: string;
  credential_configured: number;
  rate_per_minute: number;
  timeout_seconds: number;
  paused: number;
  paused_reason: string | null;
  blocked_reason: string | null;
  blocked_until: string | null;
  blocked_rechecks: number | null;
  version: number;
  current_revision_id: string;
  archived_at: string | null;
  created_at: string;
  revision: number;
  credential_ciphertext: string | null;
};
/** A target as the owner API answers it: no ciphertext or revision number, flags as booleans. */
export type EndpointView = Omit<
  EndpointRow,
  'credential_ciphertext' | 'revision' | 'credential_configured' | 'paused' | 'blocked_rechecks'
> & { credential_configured: boolean; paused: boolean; blocked_rechecks: number };
export function endpointJSON(row: EndpointRow): EndpointView {
  const { credential_ciphertext, revision, ...value } = row;
  return {
    ...value,
    credential_configured: !!value.credential_configured,
    paused: !!value.paused,
    // Rechecks belong to the current block episode; an unblocked revision has used none.
    blocked_rechecks: value.blocked_reason ? Number(value.blocked_rechecks) || 0 : 0,
  };
}
