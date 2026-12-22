/** What Mail Hero took in since a moment (proto/mailhero/intake/v1): the counts the `MailIntake` entrypoint
 * (mail-intake-entry.ts) answers the 邮件 suite's overview. Counts and times only, from the messages' own index; nothing
 * here reads a subject, sender or address. Kept free of `cloudflare:workers` so Node tests import it directly. */
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs, timestampMs } from '@ziyixi/proto/protobuf/wkt';
import {
  CountIntakeRequestSchema,
  CountIntakeResponseSchema,
  type CountIntakeRequest,
} from '@ziyixi/proto/mailhero/intake/v1/intake_pb';
import type * as wire from '@ziyixi/proto/mailhero/intake/v1/intake_wire';
import { fromWire, prepareWire, toWire } from '@ziyixi/proto/wire-json';
import type { Env } from './types.ts';

const SPAN_MAX_MS = 8 * 86_400_000;
prepareWire(CountIntakeRequestSchema);
prepareWire(CountIntakeResponseSchema);

const fail = (code: wire.ErrorCode): never => {
  throw new Error(code);
};

/** The first moment to count from (epoch ms), checked. */
function startOf(input: unknown, now: number): number {
  let request: CountIntakeRequest;
  try {
    request = fromWire(CountIntakeRequestSchema, input, { strict: true }).message;
  } catch {
    return fail('invalid_input');
  }
  const start = request.startTime === undefined ? NaN : timestampMs(request.startTime);
  return start <= now && start >= now - SPAN_MAX_MS ? start : fail('invalid_input');
}

interface Counted {
  received: number;
  parsed: number;
  parse_failed: number;
  delivered: number;
  waiting: number;
  failed: number;
}

/** A message counts by its latest delivery, as the inbox shows it. */
const COUNTS = `WITH day AS (
    SELECT m.parse_state,(SELECT d.state FROM deliveries d WHERE d.message_id=m.id ORDER BY d.generation DESC LIMIT 1) state
    FROM messages m WHERE m.received_at>=? AND m.origin='cloudflare')
  SELECT count(*) received,coalesce(sum(parse_state='ready'),0) parsed,coalesce(sum(parse_state='failed'),0) parse_failed,
    coalesce(sum(state='delivered'),0) delivered,coalesce(sum(state IN('pending','sending','retry_wait')),0) waiting,
    coalesce(sum(state='failed'),0) failed FROM day`;
const LAST = `SELECT received_at FROM messages WHERE origin='cloudflare' ORDER BY received_at DESC,id DESC LIMIT 1`;

export async function mailIntake(env: Pick<Env, 'DB'>, input: unknown, now: number): Promise<wire.CountIntakeResponse> {
  const start = startOf(input, now);
  let counted: Counted | undefined, last: { received_at: string } | undefined;
  try {
    const [counts, newest] = await env.DB.batch([
      env.DB.prepare(COUNTS).bind(new Date(start).toISOString()),
      env.DB.prepare(LAST),
    ]);
    counted = counts?.results[0] as Counted | undefined;
    last = newest?.results[0] as { received_at: string } | undefined;
  } catch {
    return fail('unavailable');
  }
  if (counted === undefined) return fail('unavailable');
  return toWire(
    CountIntakeResponseSchema,
    create(CountIntakeResponseSchema, {
      receivedCount: counted.received,
      parsedCount: counted.parsed,
      parseFailedCount: counted.parse_failed,
      deliveredCount: counted.delivered,
      deliveryWaitingCount: counted.waiting,
      deliveryFailedCount: counted.failed,
      ...(last === undefined ? {} : { lastReceiveTime: timestampFromMs(Date.parse(last.received_at)) }),
    }),
  );
}
