/** Deleting a message's content: the tombstone first, then the purge of its R2 objects and capacity, which a crash
 * resumes. Also the canary's content cleanup, which takes the same path. */
import type { Env } from './types.ts';
import { resolvedDueSQL, resolvedTerminalSQL, safeTerminalSQL } from './lifecycle.ts';
import { recordDeletion } from './backup-artifacts.ts';
import { releaseObjectCapacity } from './capacity.ts';
import { all, DAY, deleteKeys, deletePrefix, first, error, now, stamp } from './pipeline-common.ts';

/** The message columns a content delete reads. */
type DeletableMessage = {
  content_deleted_at: string | null;
  version: number;
  raw_key: string | null;
  content_bytes: number;
};
/** The capacity a delete releases once its objects are gone (maintenance `delete_accounting:<id>`). */
type DeleteLedger = { raw_key: string; content_bytes: number; payloads: { key: string; bytes: number }[] };
/** `guard` true requires a safe terminal. {dueBy} requires an owner-resolved
 * exception, not clocked, due by the live resolved period at or before that time. */
export async function deleteMessageContent(
  env: Env,
  messageID: string,
  expectedVersion?: number,
  guard: boolean | { dueBy: string } = false,
): Promise<void> {
  const message = await first<DeletableMessage>(env, 'SELECT * FROM messages WHERE id=?', messageID);
  if (!message) error(404, 'message_not_found');
  if (message.content_deleted_at) {
    await purgeDeletedContent(env, messageID);
    return;
  }
  const version = expectedVersion ?? message.version;
  const date = now(),
    deleteMarker = `delete:${crypto.randomUUID()}`;
  const predicate =
    guard === true
      ? safeTerminalSQL('messages')
      : guard
        ? `messages.retention_started_at IS NULL AND ${resolvedTerminalSQL('messages')} AND ${resolvedDueSQL('messages')}<=?`
        : '1=1';
  // The tombstone wins first. Late parse and queued delivery publications have
  // state predicates and cannot restore content after this transaction.
  const result = await env.DB.batch([
    env.DB.prepare(
      `UPDATE messages SET content_deleted_at=?,version=version+1,claim_token=NULL,lease_until=NULL,
      raw_key=NULL,parsed_key=NULL,subject=NULL,from_text=NULL,search_text=NULL,has_attachment=0,
      parse_error=NULL,parsed_size_bytes=0,pending_delete_bytes=content_bytes+COALESCE((SELECT sum(payload_size_bytes) FROM deliveries WHERE message_id=messages.id),0),
      content_bytes=0,content_purge_pending=1 WHERE id=? AND version=? AND content_deleted_at IS NULL AND ${predicate}`,
    ).bind(date, messageID, version, ...(typeof guard === 'object' ? [guard.dueBy] : [])),
    env.DB.prepare('INSERT INTO maintenance(id,value) SELECT ?,? WHERE changes()>0').bind(deleteMarker, messageID),
    env.DB.prepare(
      `INSERT OR IGNORE INTO maintenance(id,value) SELECT ?,json_object('raw_key',?,'content_bytes',?,'payloads',json(COALESCE((SELECT json_group_array(json_object('key','payload/'||event_id||'.json','bytes',payload_size_bytes)) FROM deliveries WHERE message_id=?),'[]'))) WHERE EXISTS(SELECT 1 FROM maintenance WHERE id=?)`,
    ).bind(
      `delete_accounting:${messageID}`,
      message.raw_key || `raw/${messageID}.eml`,
      message.content_bytes,
      messageID,
      deleteMarker,
    ),
    env.DB.prepare(
      `UPDATE app_settings SET logical_bytes=max(0,logical_bytes-?-COALESCE((SELECT sum(payload_size_bytes) FROM deliveries WHERE message_id=?),0))
      WHERE id=1 AND EXISTS(SELECT 1 FROM maintenance WHERE id=?)`,
    ).bind(message.content_bytes, messageID, deleteMarker),
    env.DB.prepare(
      `UPDATE deliveries SET payload_key=NULL,payload_size_bytes=0,state=CASE WHEN state='sending' THEN state WHEN state='delivered' THEN state ELSE 'cancelled' END,
      last_error=CASE WHEN state='sending' THEN 'content_deleted_inflight' ELSE last_error END
      WHERE message_id=? AND EXISTS(SELECT 1 FROM maintenance WHERE id=?)`,
    ).bind(messageID, deleteMarker),
    env.DB.prepare(
      'DELETE FROM message_search WHERE message_id=? AND EXISTS(SELECT 1 FROM maintenance WHERE id=?)',
    ).bind(messageID, deleteMarker),
    env.DB.prepare(
      'UPDATE delivery_attempts SET response_preview=NULL WHERE event_id IN(SELECT event_id FROM deliveries WHERE message_id=?) AND EXISTS(SELECT 1 FROM maintenance WHERE id=?)',
    ).bind(messageID, deleteMarker),
    env.DB.prepare('DELETE FROM maintenance WHERE id=?').bind(deleteMarker),
  ]);
  if (!result[0]?.meta.changes) error(409, 'version_conflict');
  // Purge uses identities rather than cleared pointers so a crash is resumable.
  await purgeDeletedContent(env, messageID);
  await env.DB.prepare('INSERT OR IGNORE INTO maintenance(id,value) VALUES(?,?)')
    .bind(`purged:${messageID}`, now())
    .run();
}
export async function purgeDeletedContent(env: Env, messageID: string): Promise<void> {
  const tombstone = await first<{ content_deleted_at: string | null }>(
    env,
    'SELECT content_deleted_at FROM messages WHERE id=?',
    messageID,
  );
  if (tombstone?.content_deleted_at) await recordDeletion(env, messageID, 'content', tombstone.content_deleted_at);
  const receipts = await all<{ external_id: string }>(
    env,
    'SELECT external_id FROM ingest_receipts WHERE message_id=?',
    messageID,
  );
  await deleteKeys(env, [`raw/${messageID}.eml`, ...receipts.map((r) => `raw/${r.external_id}.eml`)]);
  await deletePrefix(env, `parsed/${messageID}/`);
  const events = await all<{ event_id: string }>(env, 'SELECT event_id FROM deliveries WHERE message_id=?', messageID);
  if (events.length)
    await deleteKeys(
      env,
      events.map((e) => `payload/${e.event_id}.json`),
    );
  const accounting = await first<{ value: string }>(
    env,
    'SELECT value FROM maintenance WHERE id=?',
    `delete_accounting:${messageID}`,
  );
  if (accounting) {
    const ledger = JSON.parse(accounting.value) as DeleteLedger;
    await releaseObjectCapacity(env, ledger.raw_key, ledger.content_bytes);
    for (const payload of ledger.payloads) await releaseObjectCapacity(env, payload.key, payload.bytes);
  }
  await env.DB.prepare(
    'UPDATE messages SET pending_delete_bytes=0,content_purge_pending=0 WHERE id=? AND content_deleted_at IS NOT NULL',
  )
    .bind(messageID)
    .run();
}
/** Deferrable (ops-v1 `canary_cleanup`): one live canary message older than 7 days per pass, with no
 * delivery still in flight, loses its content through the owner-delete path (capacity, deletion
 * manifest, tombstone). Owner connection tests keep their content as before. */
export const CANARY_CONTENT_DAYS = 7;
export async function cleanupCanaryContent(env: Env, time = Date.now()): Promise<boolean> {
  const row = await first<{ id: string; version: number }>(
    env,
    `SELECT m.id,m.version FROM messages m INDEXED BY messages_canary_idx WHERE m.canary_run_id IS NOT NULL AND m.content_deleted_at IS NULL
    AND m.received_at<? AND NOT EXISTS(SELECT 1 FROM deliveries d WHERE d.message_id=m.id AND d.state IN('pending','retry_wait','sending')) ORDER BY m.received_at LIMIT 1`,
    stamp(time - CANARY_CONTENT_DAYS * DAY),
  );
  if (!row) return false;
  await deleteMessageContent(env, row.id, row.version);
  return true;
}
