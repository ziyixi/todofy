/** A stored raw mail's path to a parsed message: its D1 record (registerRaw), its parse under a claim, and the
 * automatic forward's delivery once it is parsed. */
import type { Env, Job } from './types.ts';
import { sha256 } from './security.ts';
import { parseMail, ParseError, type ParsedMail } from './parser.ts';
import { MAX_RAW_BYTES, RAW_KEY } from './ingest.ts';
import {
  reserveObjectCapacity,
  settleObjectCapacity,
  releaseObjectCapacity,
  capacitySnapshot,
  MAX_PARSED_JSON_BYTES,
  MAX_PARSE_EXTRA_BYTES,
} from './capacity.ts';
import { all, CLAIM_MS, deletePrefix, first, now, stamp, utf8 } from './pipeline-common.ts';
import { purgeDeletedContent } from './pipeline-content.ts';
import { createDelivery } from './pipeline-create.ts';

/** The message columns parsing reads. */
export type ParseMessage = {
  id: string;
  content_deleted_at: string | null;
  raw_expired_at: string | null;
  raw_key: string | null;
  size_bytes: number;
  content_bytes: number;
  parse_state: string;
  parsed_key: string | null;
  receive_mode: string;
  endpoint_revision_id: string | null;
  lease_until: string | null;
};
/** A raw object's custom metadata, as the email handler (ingest.ts) wrote it. */
type RawMetadata = Record<string, string>;

/** The message an earlier arrival of this raw object recorded; an object that duplicates another message is
 * deleted with its capacity. */
async function receiptMessage(env: Env, key: string, messageID: string, id: string): Promise<ParseMessage | null> {
  const existing = await first<ParseMessage>(env, 'SELECT * FROM messages WHERE id=?', messageID);
  await dropDuplicate(env, key, existing, id);
  return existing;
}
/** A raw object saved under another message's identity is a duplicate arrival: its object and capacity go. */
async function dropDuplicate(env: Env, key: string, message: ParseMessage | null, id: string): Promise<void> {
  if (message && message.id !== id) {
    await env.MAIL_STORE.delete(key);
    await releaseObjectCapacity(env, key);
  }
}
/** The metadata the email handler wrote is whole and consistent with the object. */
function validMetadata(size: number, metadata: RawMetadata): boolean {
  const to = metadata.to ?? '',
    receivedAt = metadata.received_at ?? '';
  return (
    size <= MAX_RAW_BYTES &&
    String(size) === metadata.raw_size &&
    /^[^\s@]+@[^\s@]+$/.test(to) &&
    to.length <= 254 &&
    Number.isFinite(Date.parse(receivedAt))
  );
}
/** A damaged object must be visible and retain its raw bytes, rather than spending an unlimited alarm budget
 * repeating a deterministic failure. */
async function recordDamaged(env: Env, key: string, id: string, size: number): Promise<ParseMessage | null> {
  const keyHash = await sha256(`invalid-metadata:${key}`),
    date = now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO messages(id,ingest_key,origin,received_at,last_received_at,envelope_from,envelope_recipient,raw_key,size_bytes,receive_mode,parse_state,parse_error,content_bytes)
        VALUES(?,?,'cloudflare',?,?,'','',?,?,'archive','failed','raw_metadata_invalid',?)`,
    ).bind(id, keyHash, date, date, key, size, size),
    env.DB.prepare('UPDATE app_settings SET logical_bytes=logical_bytes+? WHERE id=1 AND changes()>0').bind(size),
    env.DB.prepare(
      `INSERT OR IGNORE INTO ingest_receipts(source,external_id,message_id,ingest_key,received_at,created_at) VALUES('cloudflare',?,?,?,?,?)`,
    ).bind(id, id, keyHash, date, date),
  ]);
  return first<ParseMessage>(env, 'SELECT * FROM messages WHERE id=?', id);
}
/** The message's frozen forward target and policy error; a revision that no longer exists is a policy error. */
async function frozenRoute(
  env: Env,
  metadata: RawMetadata,
): Promise<{ revision: string | null; policyError: string | null }> {
  const revision = metadata.mode === 'forward' && metadata.revision ? metadata.revision : null;
  const policyError = metadata.policy_error || null;
  if (revision && !(await first(env, 'SELECT id FROM endpoint_revisions WHERE id=?', revision)))
    return { revision: null, policyError: 'policy_revision_missing' };
  return { revision, policyError };
}
/** The retention policy frozen at arrival: its version, and each period when it is a whole number in range. */
function frozenPolicy(metadata: RawMetadata): (number | null)[] {
  const policyNumber = (name: string, min: number, max: number): number | null => {
    const value = Number(metadata[name]);
    return metadata[name] && Number.isInteger(value) && value >= min && value <= max ? value : null;
  };
  const policyVersion = policyNumber('lifecycle_policy_version', 1, 1_000_000);
  return [
    policyVersion,
    policyVersion ? policyNumber('raw_retention_days', 1, 3650) : null,
    policyVersion ? policyNumber('content_retention_days', 1, 3650) : null,
    policyVersion ? policyNumber('ledger_retention_days', 90, 3650) : null,
  ];
}
/** Records a new raw object's message (or another arrival of the same bytes) and its receipt. */
async function recordArrival(
  env: Env,
  raw: { key: string; id: string; metadata: RawMetadata; bytes: ArrayBuffer },
): Promise<ParseMessage | null> {
  const { key, id, metadata, bytes } = raw;
  const to = metadata.to ?? '',
    receivedAt = metadata.received_at ?? '';
  const hash = await sha256(bytes);
  const ingestKey = await sha256(`${hash}\0${metadata.from ?? ''}\0${to.toLowerCase()}`);
  const { revision, policyError } = await frozenRoute(env, metadata);
  const date = now(),
    received = new Date(receivedAt).toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO messages(id,ingest_key,origin,received_at,last_received_at,envelope_from,envelope_recipient,raw_key,raw_sha256,size_bytes,receive_mode,endpoint_revision_id,policy_error,content_bytes,
      retention_policy_version,raw_retention_days,content_retention_days,ledger_retention_days)
      VALUES(?,?,'cloudflare',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(ingest_key) DO NOTHING`,
    ).bind(
      id,
      ingestKey,
      received,
      received,
      metadata.from ?? '',
      to,
      key,
      hash,
      bytes.byteLength,
      revision ? 'forward' : 'archive',
      revision,
      policyError,
      bytes.byteLength,
      ...frozenPolicy(metadata),
    ),
    env.DB.prepare('UPDATE app_settings SET logical_bytes=logical_bytes+? WHERE id=1 AND changes()>0').bind(
      bytes.byteLength,
    ),
    env.DB.prepare(
      `INSERT INTO ingest_receipts(source,external_id,message_id,ingest_key,received_at,created_at)
      SELECT 'cloudflare',?,id,?,?,? FROM messages WHERE ingest_key=? ON CONFLICT(source,external_id) DO NOTHING`,
    ).bind(id, ingestKey, received, date, ingestKey),
    env.DB.prepare(
      `UPDATE messages SET arrival_count=arrival_count+1,last_received_at=max(last_received_at,?) WHERE ingest_key=? AND id<>? AND changes()>0`,
    ).bind(received, ingestKey, id),
  ]);
  const saved = await first<ParseMessage>(env, 'SELECT * FROM messages WHERE ingest_key=?', ingestKey);
  await dropDuplicate(env, key, saved, id);
  return saved;
}
/** The message of a raw object (`raw/<id>.eml`), recorded on its first arrival; null for another key or an object
 * that is gone. */
export async function registerRaw(env: Env, key: string): Promise<ParseMessage | null> {
  const id = RAW_KEY.exec(key)?.[1];
  if (!id) return null;
  const receipt = await first<{ message_id: string }>(
    env,
    "SELECT message_id FROM ingest_receipts WHERE source='cloudflare' AND external_id=?",
    id,
  );
  if (receipt) return receiptMessage(env, key, receipt.message_id, id);
  const object = await env.MAIL_STORE.get(key);
  if (!object) return null;
  const metadata = object.customMetadata ?? {};
  if (!validMetadata(object.size, metadata)) return recordDamaged(env, key, id, object.size);
  return recordArrival(env, { key, id, metadata, bytes: await object.arrayBuffer() });
}
export async function cleanupPreviousParses(env: Env, messageID: string): Promise<void> {
  // Publication and this intent commit in one D1 batch. Do not reduce the old
  // allocation while superseded parsed objects might still occupy R2.
  // A UUID in the LIKE pattern exceeds D1's 50-byte LIKE/GLOB limit. The
  // adjacent ASCII bounds include only keys beginning with this exact UUID
  // and colon, and use the maintenance primary-key index.
  const lower = `parse_cleanup:${messageID}:`,
    upper = `parse_cleanup:${messageID};`;
  const intents = await all<{ id: string; value: string }>(
    env,
    'SELECT id,value FROM maintenance WHERE id>=? AND id<? ORDER BY id LIMIT 4',
    lower,
    upper,
  );
  for (const intent of intents) {
    await deletePrefix(env, intent.value);
    await env.DB.prepare('DELETE FROM maintenance WHERE id=?').bind(intent.id).run();
  }
  if (intents.length === 4) throw new Error('parse_cleanup_pending');
}
/** A message parsed or failed before: its capacity settles, and a parsed forward without a delivery gets one. */
async function settleParsed(env: Env, message: ParseMessage, capacityKey: string): Promise<void> {
  if (message.parse_state === 'ready') {
    const publishedPrefix = message.parsed_key?.slice(0, message.parsed_key.lastIndexOf('/'));
    await settleObjectCapacity(env, capacityKey, message.content_bytes, message.content_bytes, publishedPrefix);
    if (
      message.receive_mode === 'forward' &&
      message.endpoint_revision_id &&
      !(await first(env, 'SELECT event_id FROM deliveries WHERE message_id=?', message.id))
    ) {
      await createDelivery(env, { messageID: message.id, revisionID: message.endpoint_revision_id });
    }
    return;
  }
  await settleObjectCapacity(env, capacityKey, message.content_bytes, message.content_bytes);
}
/** One parse under its claim: the message, its claim token and the R2 prefix its objects go to. */
interface ParseClaim {
  message: ParseMessage;
  token: string;
  prefix: string;
  capacityKey: string;
}
/** The search text of a parsed message: subject, senders and text, lower case, at most 16 KiB of UTF-8. */
function searchText(mail: Pick<ParsedMail, 'subject' | 'from' | 'text'>): { search: string; truncated: boolean } {
  const fullSearch =
    `${mail.subject}\n${mail.from.map((a) => `${a.name} ${a.address}`).join(' ')}\n${mail.text}`.toLocaleLowerCase();
  const searchBytes = utf8.encode(fullSearch);
  return {
    search: new TextDecoder().decode(searchBytes.subarray(0, 16384)),
    truncated: searchBytes.length > 16384,
  };
}
/** Publishes a parse: the message's parsed record and search chunks, its capacity and the old parse's cleanup
 * intent, in one batch that commits only while the claim holds and the logical capacity has room. */
async function publishParse(
  env: Env,
  claim: ParseClaim,
  parsed: { mail: ParsedMail; bytes: number },
  stored: { parsedKey: string; jsonSize: number },
): Promise<{ committed: boolean; contentBytes: number }> {
  const { message, token } = claim,
    { parsedKey, jsonSize } = stored;
  const { search, truncated } = searchText(parsed.mail);
  const contentBytes = message.size_bytes + jsonSize + parsed.bytes;
  const statements = [
    env.DB.prepare(
      `UPDATE messages SET parse_state='ready',parsed_key=?,parsed_size_bytes=?,content_bytes=?,parser_version='postal-mime-v1',
        subject=?,from_text=?,search_text=?,has_attachment=?,search_index_truncated=?,needs_review=?,parse_error=NULL,claim_token=NULL,lease_until=NULL,version=version+1
        WHERE id=? AND claim_token=? AND content_deleted_at IS NULL
        AND EXISTS(SELECT 1 FROM app_settings WHERE id=1 AND logical_bytes+?<=logical_limit_bytes)`,
    ).bind(
      parsedKey,
      jsonSize,
      contentBytes,
      parsed.mail.subject,
      parsed.mail.from.map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)).join(', '),
      search.slice(0, 2000),
      parsed.mail.attachments.length ? 1 : 0,
      truncated ? 1 : 0,
      parsed.mail.needs_review ? 1 : 0,
      message.id,
      token,
      contentBytes - message.content_bytes,
    ),
    env.DB.prepare('UPDATE app_settings SET logical_bytes=max(0,logical_bytes+?) WHERE id=1 AND changes()>0').bind(
      contentBytes - message.content_bytes,
    ),
    env.DB.prepare(
      'DELETE FROM message_search WHERE message_id=? AND EXISTS(SELECT 1 FROM messages WHERE id=? AND parsed_key=?)',
    ).bind(message.id, message.id, parsedKey),
  ];
  if (message.parsed_key)
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO maintenance(id,value) SELECT ?,? WHERE EXISTS(SELECT 1 FROM messages WHERE id=? AND parsed_key=? AND content_deleted_at IS NULL)`,
      ).bind(
        `parse_cleanup:${message.id}:${token}`,
        message.parsed_key.slice(0, message.parsed_key.lastIndexOf('/') + 1),
        message.id,
        parsedKey,
      ),
    );
  // Overlap preserves substring searches crossing a chunk boundary; each row
  // stays well below D1's 2 MB row cap, including non-ASCII UTF-8 text.
  for (let offset = 0, index = 0; offset < search.length; offset += 32000, index++)
    statements.push(
      env.DB.prepare(
        `INSERT INTO message_search(message_id,chunk_no,body)
      SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM messages WHERE id=? AND parsed_key=? AND content_deleted_at IS NULL)`,
      ).bind(message.id, index, search.slice(offset, offset + 32200), message.id, parsedKey),
    );
  const result = await env.DB.batch(statements);
  return { committed: !!result[0]?.meta.changes, contentBytes };
}
/** Parses the claimed message's raw bytes and publishes the result. */
async function parseClaimed(env: Env, claim: ParseClaim): Promise<void> {
  const { message, token, prefix, capacityKey } = claim;
  const raw = message.raw_key === null ? null : await env.MAIL_STORE.get(message.raw_key);
  if (!raw || raw.size !== message.size_bytes) throw new ParseError('raw_content_unavailable');
  const capacity = await capacitySnapshot(env);
  const preserveAttachments = capacity.used_bytes < capacity.limit_bytes * 0.95;
  const parsed = await parseMail(await raw.arrayBuffer(), env, prefix, {
    storeAttachmentCopies: preserveAttachments,
  });
  const json = JSON.stringify(parsed.mail),
    parsedKey = `${prefix}/message.json`,
    jsonSize = utf8.encode(json).length;
  if (jsonSize > MAX_PARSED_JSON_BYTES) throw new ParseError('parsed_content_too_large');
  await env.MAIL_STORE.put(parsedKey, json, { httpMetadata: { contentType: 'application/json' } });
  const published = await publishParse(env, claim, parsed, { parsedKey, jsonSize });
  if (!published.committed) {
    await env.DB.prepare(
      "UPDATE messages SET parse_state='failed',parse_error='logical_capacity',claim_token=NULL,lease_until=NULL WHERE id=? AND claim_token=? AND content_deleted_at IS NULL",
    )
      .bind(message.id, token)
      .run();
    await deletePrefix(env, prefix + '/');
    await releaseObjectCapacity(env, prefix);
    return;
  }
  await cleanupPreviousParses(env, message.id);
  await settleObjectCapacity(env, capacityKey, published.contentBytes, message.content_bytes, prefix);
  if (message.receive_mode === 'forward' && message.endpoint_revision_id)
    await createDelivery(env, { messageID: message.id, revisionID: message.endpoint_revision_id });
}
/** A parse the mail itself refused: the message fails with the parser's code, and the claim's objects go. */
async function parseRefused(env: Env, claim: ParseClaim, err: ParseError): Promise<void> {
  const { message, token, prefix, capacityKey } = claim;
  await env.DB.prepare(
    `UPDATE messages SET parse_state='failed',parse_error=?,claim_token=NULL,lease_until=NULL,version=version+1 WHERE id=? AND claim_token=? AND content_deleted_at IS NULL`,
  )
    .bind(err.message, message.id, token)
    .run();
  await deletePrefix(env, prefix + '/');
  await releaseObjectCapacity(env, prefix);
  await settleObjectCapacity(env, capacityKey, message.content_bytes, message.content_bytes);
}
export async function parseJob(env: Env, key: string, attempts = 0): Promise<number | null> {
  const message = await registerRaw(env, key);
  if (!message) return Date.now() + Math.min(6 * 3600_000, 30_000 * 2 ** Math.min(attempts, 10));
  if (message.content_deleted_at) {
    await purgeDeletedContent(env, message.id);
    return null;
  }
  if (message.raw_expired_at) return null;
  const capacityKey = message.raw_key || `raw/${message.id}.eml`;
  await cleanupPreviousParses(env, message.id);
  if (message.parse_state === 'ready' || message.parse_state === 'failed') {
    await settleParsed(env, message, capacityKey);
    return null;
  }
  const token = crypto.randomUUID(),
    date = now();
  const claimed = await env.DB.prepare(
    `UPDATE messages SET parse_state='parsing',claim_token=?,lease_until=? WHERE id=? AND content_deleted_at IS NULL
    AND (parse_state='pending' OR (parse_state='parsing' AND lease_until<?))`,
  )
    .bind(token, stamp(Date.now() + CLAIM_MS), message.id, date)
    .run();
  if (!claimed.meta.changes) return Date.parse(message.lease_until ?? stamp(Date.now() + CLAIM_MS));
  const prefix = `parsed/${message.id}/${token}`;
  await reserveObjectCapacity(env, prefix, MAX_PARSE_EXTRA_BYTES);
  const claim: ParseClaim = { message, token, prefix, capacityKey };
  try {
    await parseClaimed(env, claim);
    return null;
  } catch (err) {
    // Storage failures retain the lease and immutable content for later recovery.
    if (!(err instanceof ParseError)) throw err;
    await parseRefused(env, claim, err);
    return null;
  }
}

export async function markInterruptedJob(env: Env, job: Job): Promise<void> {
  if (job.type !== 'parse') return;
  const message = await registerRaw(env, job.key);
  if (!message) return;
  const failed = await env.DB.prepare(
    "UPDATE messages SET parse_state='failed',parse_error='processing_interrupted_limit',claim_token=NULL,lease_until=NULL,version=version+1 WHERE id=? AND parse_state IN('pending','parsing') AND content_deleted_at IS NULL",
  )
    .bind(message.id)
    .run();
  if (failed.meta.changes)
    await settleObjectCapacity(
      env,
      message.raw_key || `raw/${message.id}.eml`,
      message.content_bytes,
      message.content_bytes,
    );
}
