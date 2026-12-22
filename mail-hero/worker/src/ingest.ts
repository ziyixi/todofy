import { step } from '@ziyixi/tracing';
import type { Env } from './types.ts';
import { enqueue } from './pipeline-common.ts';
import { coordinatorRequest } from './capacity.ts';
import { classifySender } from './sender-class.ts';

export const MAX_RAW_BYTES = 25 * 1024 * 1024;
export const RAW_KEY = /^raw\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.eml$/i;

/** A reservation field as R2 metadata text: empty when absent (the coordinator sends strings). */
function metadataText(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';
}

/** The R2 object is the durable receipt. The scheduler and D1 are repairable indexes. */
export async function emailHandler(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
  if (env.MAINTENANCE_MODE === 'true') throw new Error('maintenance');
  if (message.to.toLowerCase() !== env.RECEIVE_ADDRESS.toLowerCase()) {
    message.setReject('Unknown recipient');
    return;
  }
  if (!Number.isSafeInteger(message.rawSize) || message.rawSize < 1 || message.rawSize > MAX_RAW_BYTES) {
    message.setReject('Message size exceeds limit');
    return;
  }
  const id = crypto.randomUUID();
  await step('mail.receive', [id], () => receive(message, env, ctx, `raw/${id}.eml`));
}

/** Stores an accepted message under its key, its parse job registered first. */
async function receive(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext, key: string): Promise<void> {
  // Classified from the envelope and the receiving server's own header, before anything is reserved (sender-class.ts).
  const sender = await classifySender(message, env);
  // Register BEFORE accepting raw: every successful R2 write has durable work
  // scheduled, even when the post-write notification is lost.
  const reservation = await coordinatorRequest(env, '/reserve-ingest', {
    key,
    size: message.rawSize,
    sender_class: sender.senderClass,
    auth: sender.auth,
    sender_hash: sender.hash,
  });
  // 403 only under INGEST_SENDER_POLICY enforce: untrusted mail's share is used up, so it is refused for good.
  if (reservation.status === 403) {
    message.setReject('Sender limit reached');
    return;
  }
  if (!reservation.ok)
    throw new Error(reservation.status === 429 ? 'logical_or_daily_capacity' : 'scheduler_unavailable');
  const policy = await reservation.json<Record<string, unknown>>();
  if (
    !Number.isSafeInteger(policy.ingest_seq) ||
    Number(policy.ingest_seq) < 1 ||
    !['archive', 'forward'].includes(String(policy.mode))
  )
    throw new Error('invalid_intake_reservation');
  const lifecycle: Record<string, string> = {};
  for (const name of [
    'lifecycle_policy_version',
    'raw_retention_days',
    'content_retention_days',
    'ledger_retention_days',
  ]) {
    if (Number.isSafeInteger(policy[name]) && Number(policy[name]) > 0) lifecycle[name] = String(policy[name]);
  }
  const fixed = new FixedLengthStream(message.rawSize);
  const abort = new AbortController();
  const pipe = message.raw.pipeTo(fixed.writable, { signal: abort.signal });
  const put = env.MAIL_STORE.put(key, fixed.readable, {
    httpMetadata: { contentType: 'message/rfc822' },
    customMetadata: {
      from: message.from,
      to: message.to,
      received_at: new Date().toISOString(),
      raw_size: String(message.rawSize),
      mode: String(policy.mode),
      revision: metadataText(policy.revision),
      policy_error: metadataText(policy.policy_error),
      ingest_seq: String(policy.ingest_seq),
      sender_class: sender.senderClass,
      ...lifecycle,
    },
    onlyIf: { etagDoesNotMatch: '*' },
  }).then(
    (value) => {
      if (!value) {
        abort.abort();
        void fixed.readable.cancel().catch(() => undefined);
      }
      return value;
    },
    (error: unknown) => {
      abort.abort();
      void fixed.readable.cancel().catch(() => undefined);
      throw error;
    },
  );
  // Both promises are observed even if either fails. A truncated raw stream must
  // never become a successful receipt. No waitUntil for the durable write.
  const result = await Promise.allSettled([pipe, put]);
  if (result.some((item) => item.status === 'rejected') || (result[1].status === 'fulfilled' && !result[1].value)) {
    // The DO checks R2 before releasing. An uncertain successful PUT retains
    // both its receipt and reservation; a confirmed absent object releases once.
    await coordinatorRequest(env, '/ingest/settle', { key, saved: false }).catch(() => undefined);
    throw new Error('raw_storage_failed');
  }
  await coordinatorRequest(env, '/ingest/settle', { key, saved: true }).catch(() => undefined);
  // Job registration is already durable. A failed wake only adds alarm latency.
  ctx.waitUntil(enqueue(env, { type: 'parse', key }).catch(() => undefined));
}
