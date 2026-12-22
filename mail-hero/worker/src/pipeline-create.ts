/** Creating a delivery: its event's identity and frozen bytes, its D1 record and its first job. The coordinator
 * creates every delivery, for automatic forwards from its Alarm and for Worker requests through requestDelivery. */
import { step } from '@ziyixi/tracing';
import type { Env } from './types.ts';
import { HttpError, sha256 } from './security.ts';
import type { ParsedMail } from './parser.ts';
import { coordinatorRequest, releaseObjectCapacity, reserveObjectCapacity } from './capacity.ts';
import { enqueue, first, error, now, one, utf8 } from './pipeline-common.ts';
import { buildPayload, isCanaryRunID, syntheticCanaryMail, syntheticTestMail } from './pipeline-payload.ts';

export interface CreateOptions {
  messageID: string;
  revisionID: string;
  eventID?: string | undefined;
  actionID?: string | undefined;
  replayOf?: string | undefined;
  retryMode?: 'auto' | 'once' | undefined;
  expectedMessageVersion?: number | undefined;
}
/** The identity of an existing delivery, as a repeated or concurrent request compares it. */
type DeliveryIdentity = {
  event_id: string;
  message_id: string;
  endpoint_revision_id: string;
  replay_of_event_id: string | null;
};
/** The message columns creating a delivery reads. */
type SourceMessage = {
  version: number;
  received_at: string;
  envelope_recipient: string;
  canary_run_id: string | null;
  content_deleted_at: string | null;
  parse_state: string;
  parsed_key: string | null;
};
/** A message whose parsed record is published. */
type ReadyMessage = SourceMessage & { parsed_key: string };
/** The event's frozen bytes, or none and the reason it failed at once. */
type EventPayload = { payload: string; payloadError: string | null };

/** The same message, revision and replay: an existing delivery that answers this request. */
function sameDelivery(existing: DeliveryIdentity, options: CreateOptions): boolean {
  return (
    existing.message_id === options.messageID &&
    existing.endpoint_revision_id === options.revisionID &&
    (existing.replay_of_event_id ?? '') === (options.replayOf ?? '')
  );
}
/** The event this action already created (scheduled again), or null when it created none. */
async function actionReplay(env: Env, options: CreateOptions): Promise<string | null> {
  if (!options.actionID) return null;
  const existing = await first<DeliveryIdentity>(
    env,
    'SELECT * FROM deliveries WHERE action_request_id=?',
    options.actionID,
  );
  if (!existing) return null;
  if (!sameDelivery(existing, options)) error(409, 'action_conflict');
  await enqueue(env, { type: 'deliver', eventID: existing.event_id });
  return existing.event_id;
}
async function readyMessage(env: Env, options: CreateOptions): Promise<ReadyMessage> {
  const message = await first<SourceMessage>(env, 'SELECT * FROM messages WHERE id=?', options.messageID);
  if (!message) error(404, 'message_not_found');
  if (message.content_deleted_at) error(410, 'content_deleted');
  const parsedKey = message.parsed_key;
  if (message.parse_state !== 'ready' || !parsedKey) error(409, 'message_not_ready');
  if (options.expectedMessageVersion && options.expectedMessageVersion !== message.version)
    error(409, 'version_conflict');
  return { ...message, parsed_key: parsedKey };
}
/** The new event's generation, or the first event's ID for an automatic or concurrent first request. */
async function nextGeneration(
  env: Env,
  options: CreateOptions,
): Promise<{ generation: number } | { existing: string }> {
  const previous = await one<{ generation: number }>(
    env,
    'SELECT COALESCE(MAX(generation),0) AS generation FROM deliveries WHERE message_id=?',
    options.messageID,
  );
  const generation = previous.generation + 1;
  if (!options.replayOf && generation !== 1) {
    // Automatic recovery and concurrent generation-one requests return the
    // original identity. Manual requests using a different action conflict.
    const existing = await first<{ event_id: string }>(
      env,
      'SELECT * FROM deliveries WHERE message_id=? AND generation=1',
      options.messageID,
    );
    if (!options.actionID && existing) return { existing: existing.event_id };
    error(409, 'delivery_exists');
  }
  return { generation };
}
/** A replay names an event of the same message, and the revision belongs to an endpoint that is not archived. */
async function checkTargets(env: Env, options: CreateOptions): Promise<void> {
  if (
    options.replayOf &&
    !(await first(
      env,
      'SELECT event_id FROM deliveries WHERE event_id=? AND message_id=?',
      options.replayOf,
      options.messageID,
    ))
  )
    error(409, 'invalid_replay');
  if (
    !(await first(
      env,
      'SELECT r.id FROM endpoint_revisions r JOIN webhook_endpoints e ON e.id=r.endpoint_id WHERE r.id=? AND e.archived_at IS NULL',
      options.revisionID,
    ))
  )
    error(409, 'endpoint_unavailable');
}
/** The event's bytes. An automatic event of a message that needs review, or one the contract refuses, is recorded
 * as failed without bytes; an owner's action is refused instead. */
function eventPayload(
  env: Env,
  event: { options: CreateOptions; message: ReadyMessage; parsed: ParsedMail; eventID: string },
): EventPayload {
  const { options, message, parsed, eventID } = event;
  try {
    if (!options.actionID && parsed.needs_review) return { payload: '', payloadError: 'message_needs_review' };
    // A canary message's every event is a canary, including an owner's resend as a new event.
    const payload = buildPayload({
      eventID,
      messageID: options.messageID,
      receivedAt: message.received_at,
      parsed,
      address: message.envelope_recipient || env.RECEIVE_ADDRESS,
      currentAddress: env.RECEIVE_ADDRESS,
      canary: message.canary_run_id ? { run_id: message.canary_run_id } : undefined,
    });
    return { payload, payloadError: null };
  } catch (err) {
    if (options.actionID || !(err instanceof HttpError) || err.code !== 'invalid_payload') throw err;
    return { payload: '', payloadError: 'invalid_payload' };
  }
}
/** What the delivery's D1 record is written from. */
interface DeliveryRecord {
  options: CreateOptions;
  message: ReadyMessage;
  generation: number;
  eventID: string;
  key: string | null;
  hash: string;
  size: number;
  payloadError: string | null;
}
/** Inserts the delivery while its message is unchanged and the logical capacity has room; refuses otherwise. */
async function insertDelivery(env: Env, record: DeliveryRecord): Promise<void> {
  const { options, message, generation, eventID, key, hash, size, payloadError } = record;
  const created = now();
  const result = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO deliveries(event_id,message_id,endpoint_revision_id,generation,replay_of_event_id,action_request_id,payload_key,payload_sha256,payload_size_bytes,state,retry_mode,next_attempt_at,created_at,last_error)
       SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,? FROM messages m WHERE m.id=? AND m.content_deleted_at IS NULL AND m.parse_state='ready' AND m.parsed_key=? AND m.version=?
       AND NOT EXISTS(SELECT 1 FROM deliveries d WHERE d.message_id=m.id AND d.generation=?)
       AND EXISTS(SELECT 1 FROM app_settings WHERE id=1 AND logical_bytes+?<=logical_limit_bytes)`,
    ).bind(
      eventID,
      options.messageID,
      options.revisionID,
      generation,
      options.replayOf ?? null,
      options.actionID ?? null,
      key,
      hash,
      size,
      payloadError ? 'failed' : 'pending',
      options.retryMode ?? 'auto',
      created,
      created,
      payloadError,
      options.messageID,
      message.parsed_key,
      message.version,
      generation,
      size,
    ),
    env.DB.prepare('UPDATE app_settings SET logical_bytes=logical_bytes+? WHERE id=1 AND changes()>0').bind(size),
  ]);
  if (!result[0]?.meta.changes) error(409, 'message_changed');
}
/** After a failed insert: a concurrent identical request may have won, so its event answers; otherwise the error
 * stands. The payload object is deleted only when no committed record can refer to it. */
async function recoverInsert(env: Env, record: DeliveryRecord, err: unknown): Promise<string> {
  const { options, generation, eventID, key } = record;
  // A concurrent identical action may have won. Read first; never delete an
  // object whose D1 commit result is uncertain.
  const existing = options.actionID
    ? await first<DeliveryIdentity>(env, 'SELECT * FROM deliveries WHERE action_request_id=?', options.actionID)
    : await first<DeliveryIdentity>(
        env,
        'SELECT * FROM deliveries WHERE message_id=? AND generation=?',
        options.messageID,
        generation,
      );
  if (existing && sameDelivery(existing, options)) {
    if (key && existing.event_id !== eventID) {
      await env.MAIL_STORE.delete(key);
      await releaseObjectCapacity(env, key);
    }
    return existing.event_id;
  }
  const published = await first(env, 'SELECT event_id FROM deliveries WHERE event_id=?', eventID);
  if (!published && key) {
    await env.MAIL_STORE.delete(key);
    await releaseObjectCapacity(env, key);
  }
  throw err;
}
export async function createDelivery(env: Env, options: CreateOptions): Promise<string> {
  const replayed = await actionReplay(env, options);
  if (replayed !== null) return replayed;
  const message = await readyMessage(env, options);
  const next = await nextGeneration(env, options);
  if ('existing' in next) return next.existing;
  await checkTargets(env, options);
  const object = await env.MAIL_STORE.get(message.parsed_key);
  if (!object) error(503, 'parsed_content_unavailable');
  const parsed = await object.json<ParsedMail>();
  const eventID = options.eventID ?? crypto.randomUUID();
  return step('mail.create_event', [options.messageID, eventID], () =>
    publishEvent(env, { options, message, parsed, eventID }, next.generation),
  );
}
/** Writes a new event's frozen bytes, its job and its record. */
async function publishEvent(
  env: Env,
  event: { options: CreateOptions; message: ReadyMessage; parsed: ParsedMail; eventID: string },
  generation: number,
): Promise<string> {
  const { options, message, eventID } = event;
  const { payload, payloadError } = eventPayload(env, event);
  const size = utf8.encode(payload).length,
    hash = await sha256(payload),
    key = payload ? `payload/${eventID}.json` : null;
  if (key) {
    await reserveObjectCapacity(env, key, size);
    await env.MAIL_STORE.put(key, payload, { httpMetadata: { contentType: 'application/json' } });
  }
  // Schedule before the D1 record. Missing rows are retried, so an interrupted
  // publish is repairable and a successful publication never lacks an alarm.
  await enqueue(env, { type: 'deliver', eventID });
  const record: DeliveryRecord = {
    options,
    message,
    generation,
    eventID,
    key,
    hash,
    size,
    payloadError,
  };
  try {
    await insertDelivery(env, record);
  } catch (err) {
    return await recoverInsert(env, record, err);
  }
  return eventID;
}

export async function createSyntheticTestDelivery(env: Env, revisionID: string, actionID: string): Promise<string> {
  return createSyntheticDelivery(env, { revisionID, actionID, parsed: syntheticTestMail(), retryMode: 'once' });
}
/** The action ID of a canary run; owner action IDs are UUIDs, so they never collide. */
export const canaryActionID = (runID: string) => `canary:${runID}`;
/** contracts/ops-v1 startCanary: the connection-test path with the canary text and marker, and the
 * normal automatic retries (the owner's connection test stays a single attempt). */
export async function createSyntheticCanaryDelivery(env: Env, revisionID: string, runID: string): Promise<string> {
  // Before the synthetic message is stored: its run ID is also its action ID and its messages.canary_run_id.
  if (!isCanaryRunID(runID)) error(422, 'invalid_payload');
  return createSyntheticDelivery(env, {
    revisionID,
    actionID: canaryActionID(runID),
    parsed: syntheticCanaryMail(),
    retryMode: 'auto',
    canaryRunID: runID,
  });
}
/** A synthetic message's delivery: the connection test's, or a canary's (`canaryRunID`). */
interface SyntheticDelivery {
  revisionID: string;
  actionID: string;
  parsed: ParsedMail;
  retryMode: 'auto' | 'once';
  canaryRunID?: string;
}
async function createSyntheticDelivery(env: Env, synthetic: SyntheticDelivery): Promise<string> {
  const { revisionID, actionID, parsed, retryMode, canaryRunID } = synthetic;
  const old = await first<{ event_id: string }>(
    env,
    'SELECT event_id FROM deliveries WHERE action_request_id=?',
    actionID,
  );
  if (old) return old.event_id;
  // Deterministic identity lets a retry resume after raw/D1 publication but
  // before the API received its result. This is synthetic content only.
  const hash = await sha256(`synthetic:${actionID}`);
  const id = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  const date = now(),
    key = `parsed/${id}/synthetic/message.json`;
  const content = JSON.stringify(parsed),
    size = utf8.encode(content).length;
  await reserveObjectCapacity(env, `raw/${id}.eml`, size);
  await env.MAIL_STORE.put(key, content, { httpMetadata: { contentType: 'application/json' } });
  // The connection test's statement stays exactly as before; only a canary names the 0010 column.
  const canary = canaryRunID === undefined ? { column: '', value: '' } : { column: ',canary_run_id', value: ',?' };
  const inserted = await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO messages(id,origin,received_at,last_received_at,envelope_from,envelope_recipient,size_bytes,receive_mode,parse_state,parsed_key,parsed_size_bytes,content_bytes,subject,from_text${canary.column})
      SELECT ?,'synthetic_test',?,?,'synthetic@example.org','',0,'archive','ready',?,?,?,?,'Mail Hero'${canary.value} WHERE EXISTS(SELECT 1 FROM app_settings WHERE id=1 AND logical_bytes+?<=logical_limit_bytes)`,
    ).bind(id, date, date, key, size, size, parsed.subject, ...(canaryRunID === undefined ? [] : [canaryRunID]), size),
    env.DB.prepare('UPDATE app_settings SET logical_bytes=logical_bytes+? WHERE id=1 AND changes()>0').bind(size),
  ]);
  // Refused by logical capacity (not an earlier identical call): leave no object behind. The DO
  // reservation stays under this deterministic key, so a retry of the same action reuses it.
  if (!inserted[0]?.meta.changes && !(await first(env, 'SELECT id FROM messages WHERE id=?', id)))
    await env.MAIL_STORE.delete(key);
  return createDelivery(env, { messageID: id, revisionID, actionID, retryMode });
}
/** A delivery a Worker request asks the coordinator to create: an owner's send or resend (`message`), an endpoint's
 * connection test, or a dashboard canary (contracts/ops-v1 startCanary). */
export type DeliveryRequest =
  | { kind: 'message'; options: CreateOptions }
  | { kind: 'connection_test'; revisionID: string; actionID: string }
  | { kind: 'canary'; revisionID: string; runID: string };
/** An error code the coordinator may pass back as is: ours (logical_capacity, scheduler_unavailable...), never a
 * provider's text (which can hold SQL, keys or URLs). */
const SAFE_CODE = /^[a-z][a-z0-9_]{0,63}$/;
/** Worker side of DeliveryRequest. Creating a delivery builds its event (createDelivery): it reads the message's
 * parsed record from R2 (up to MAX_PARSED_JSON_BYTES of JSON), truncates its text and writes the event with the wire
 * codec, which a Worker request cannot afford within Workers Free's 10 ms of CPU. The coordinator, a Durable Object
 * (30 s per invocation), creates it as its alarm does for automatic forwards; the request waits for the event ID.
 * Same result and errors as calling createDelivery here: an HttpError keeps its status, code and message, another
 * error its code when it is one of ours (SAFE_CODE). */
export async function requestDelivery(env: Env, request: DeliveryRequest): Promise<string> {
  const response = await coordinatorRequest(env, '/deliveries/create', request);
  let body: { event_id?: unknown; error?: { status?: unknown; code?: unknown; message?: unknown } } | null = null;
  try {
    body = await response.json();
  } catch {
    /* not ours: unavailable */
  }
  if (response.ok && typeof body?.event_id === 'string') return body.event_id;
  const failure = body?.error,
    code = typeof failure?.code === 'string' && SAFE_CODE.test(failure.code) ? failure.code : 'scheduler_unavailable';
  if (typeof failure?.status === 'number' && failure.status >= 400 && failure.status < 600)
    throw new HttpError(failure.status, code, typeof failure.message === 'string' ? failure.message : code);
  throw new Error(code);
}
const text = (value: unknown, max = 200): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max;
const optionalText = (value: unknown): value is string | undefined => value === undefined || text(value);
/** A message delivery's options read from the request, or null when any is malformed. */
function messageOptions(value: unknown): CreateOptions | null {
  if (!value || typeof value !== 'object') return null;
  const o = value as Record<string, unknown>;
  const { messageID, revisionID, eventID, actionID, replayOf, retryMode, expectedMessageVersion } = o;
  if (
    !text(messageID) ||
    !text(revisionID) ||
    !optionalText(eventID) ||
    !optionalText(actionID) ||
    !optionalText(replayOf) ||
    (retryMode !== undefined && retryMode !== 'auto' && retryMode !== 'once') ||
    (expectedMessageVersion !== undefined && !Number.isSafeInteger(expectedMessageVersion))
  )
    return null;
  return {
    messageID,
    revisionID,
    eventID,
    actionID,
    replayOf,
    retryMode,
    expectedMessageVersion: expectedMessageVersion as number | undefined,
  };
}
/** A DeliveryRequest read from the coordinator's request body, or null. Only the Worker sends it (the coordinator has
 * no public route); the shape is still checked, so a bad call cannot reach createDelivery with other types. */
function deliveryRequest(value: unknown): DeliveryRequest | null {
  if (!value || typeof value !== 'object') return null;
  const input = value as Record<string, unknown>;
  if (input.kind === 'connection_test')
    return text(input.revisionID) && text(input.actionID)
      ? { kind: 'connection_test', revisionID: input.revisionID, actionID: input.actionID }
      : null;
  if (input.kind === 'canary')
    return text(input.revisionID) && text(input.runID)
      ? { kind: 'canary', revisionID: input.revisionID, runID: input.runID }
      : null;
  if (input.kind !== 'message') return null;
  const options = messageOptions(input.options);
  return options ? { kind: 'message', options } : null;
}
/** Coordinator side of requestDelivery (POST /deliveries/create): 200 {event_id}, or {error} with the HttpError's
 * status, else 503. */
export async function handleDeliveryRequest(env: Env, request: Request): Promise<Response> {
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  if (Number(request.headers.get('Content-Length') || 0) > 4096) return new Response(null, { status: 413 });
  let input: unknown;
  try {
    input = await request.json();
  } catch {
    return new Response(null, { status: 400 });
  }
  const job = deliveryRequest(input);
  if (!job) return new Response(null, { status: 400 });
  try {
    const eventID =
      job.kind === 'message'
        ? await createDelivery(env, job.options)
        : job.kind === 'connection_test'
          ? await createSyntheticTestDelivery(env, job.revisionID, job.actionID)
          : await createSyntheticCanaryDelivery(env, job.revisionID, job.runID);
    return Response.json({ event_id: eventID });
  } catch (err) {
    if (err instanceof HttpError)
      return Response.json(
        { error: { status: err.status, code: err.code, message: err.message } },
        { status: err.status },
      );
    return Response.json(
      { error: { code: err instanceof Error && SAFE_CODE.test(err.message) ? err.message : 'delivery_unavailable' } },
      { status: 503 },
    );
  }
}
