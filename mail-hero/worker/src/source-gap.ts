/**
 * Mail that reached the source mailbox and never came here. Mailsort reads the same Gmail every few minutes, so it knows
 * what Gmail received after the last mail Mail Hero saved (MailTiers CountArrivals, a count and a time, no text). Status
 * asks for it (ops-core.ts): several such mails mean that forwarding or the way in is broken, within an hour and not
 * after 36 silent ones. Mailsort's failure or silence is never an alarm; the long silence still is one.
 */
import { within } from '@ziyixi/worker-kit/dependency';
import type { IntakeFacts } from './intake.ts';
import type { Env } from './types.ts';

/** How long Mailsort may take before status answers without it; app.toml says the same. */
const NEIGHBOUR_MS = 3_000;
/** Forwarding takes seconds, on a busy day minutes: mail this old should have arrived. */
export const MISSED_AFTER_MS = 30 * 60_000;
/** One mail may stay behind for a reason of its own (sent by the owner to themself, for one); three do not. */
export const MISSED_MIN = 3;

/** What Gmail received since the last mail saved here. */
export interface SourceGap {
  count: number;
  first_at: number;
}

/** Asks Mailsort, once this long has passed without a mail; null when there is nothing to ask or no answer. */
export async function sourceGap(
  env: Pick<Env, 'TIERS'>,
  intake: IntakeFacts | undefined,
  time: number,
): Promise<SourceGap | null> {
  if (env.TIERS === undefined || intake === undefined) return null;
  const after = intake.last_saved_at ?? intake.since;
  if (time - after < MISSED_AFTER_MS) return null;
  try {
    const asked = env.TIERS.countArrivals({ after_time: new Date(after).toISOString() });
    const { arrival_count: count, first_receive_time: first } = await within('TIERS', NEIGHBOUR_MS, asked);
    return first === undefined ? null : { count, first_at: Date.parse(first) };
  } catch {
    return null;
  }
}

/** Whether the gap is an outage and not one odd mail or a slow quarter of an hour. */
export function mailMissed(gap: SourceGap | null | undefined, time: number): gap is SourceGap {
  return !!gap && gap.count >= MISSED_MIN && time - gap.first_at >= MISSED_AFTER_MS;
}
