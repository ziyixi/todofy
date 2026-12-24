/**
 * Which decision a forwarded letter belongs to (tiers.ts): the same sender's mail that Gmail received at most
 * MATCH_BEFORE_MS before the letter arrived. Two mails of one sender within minutes go to the nearest letter each.
 */
import { timestampMs } from '@ziyixi/proto/protobuf/wkt';
import {
  CountArrivalsRequestSchema,
  MatchTiersRequestSchema,
  type MatchTiersRequest,
} from '@ziyixi/proto/mailsort/tiers/v1/tiers_pb';
import type { CountArrivalsResponse } from '@ziyixi/proto/mailsort/tiers/v1/tiers_wire';
import { fromWire, prepareWire } from '@ziyixi/proto/wire-json';
import { DAY, MINUTE } from './limits.ts';
import { senderHash } from './mask.ts';
import type { Store } from './store.ts';

/** A letter as its reader names it, with its sender hashed (mask.ts senderHash). */
export interface LetterQuery {
  readonly key: string;
  readonly senderHash: string;
  readonly receivedAt: number;
}

export interface LetterTier {
  readonly key: string;
  readonly tier: string;
  readonly archived: boolean;
}

/** Gmail forwards within seconds; a busy day takes minutes. Clocks differ by less than one minute. */
const MATCH_BEFORE_MS = 10 * MINUTE;
const MATCH_AFTER_MS = MINUTE;
/** A mail is decided within a batch or two; one deferred for longer counts as not sorted yet. */
const DECIDED_WITHIN_MS = 7 * DAY;
const CANDIDATES_MAX = 20;

type Candidate = { message_id: string; received_at: number; tier: string; archived: number };

const KEY_CHARS_MAX = 100;
const SENDER_CHARS_MAX = 320;

prepareWire(MatchTiersRequestSchema);
prepareWire(CountArrivalsRequestSchema);

/** The request's letters with their senders hashed, or null when a letter lacks a key, a sender or a time. */
export async function letterQueries(input: unknown): Promise<LetterQuery[] | null> {
  let request: MatchTiersRequest;
  try {
    request = fromWire(MatchTiersRequestSchema, input, { strict: true }).message;
  } catch {
    return null;
  }
  const letters = request.letters.map(({ key, sender, receiveTime }) =>
    key.length === 0 || key.length > KEY_CHARS_MAX || sender.length > SENDER_CHARS_MAX || receiveTime === undefined
      ? null
      : { key, sender: sender.trim(), receivedAt: timestampMs(receiveTime) },
  );
  if (letters.some((letter) => letter === null || letter.sender === '')) return null;
  return Promise.all(
    letters
      .filter((letter) => letter !== null)
      .map(async ({ key, sender, receivedAt }) => ({ key, senderHash: await senderHash(sender), receivedAt })),
  );
}

function candidates(store: Store, letter: LetterQuery): Candidate[] {
  const from = letter.receivedAt - MATCH_BEFORE_MS;
  return store.all<Candidate>(
    `SELECT d.message_id, d.received_at, CASE WHEN d.verdict = 'corrected' THEN d.verdict_label ELSE d.label_id END AS tier,
       EXISTS (SELECT 1 FROM ledger l WHERE l.message_id = d.message_id AND l.archived = 1 AND l.state = 'applied') AS archived
     FROM decisions d
     WHERE d.sender_hash = ? AND d.dmarc IN (0, 1) AND d.decided_at >= ? AND d.decided_at < ?
       AND d.received_at BETWEEN ? AND ? AND d.label_id IS NOT NULL
     LIMIT ?`,
    letter.senderHash,
    from,
    letter.receivedAt + DECIDED_WITHIN_MS,
    from,
    letter.receivedAt + MATCH_AFTER_MS,
    CANDIDATES_MAX,
  );
}

/** The tier of each letter that has a decision, in the letters' order; a decision answers one letter at most. */
export function matchTiers(store: Store, letters: readonly LetterQuery[]): LetterTier[] {
  const pairs = letters.flatMap((letter) =>
    candidates(store, letter).map((decision) => ({
      letter,
      decision,
      apart: Math.abs(letter.receivedAt - decision.received_at),
    })),
  );
  pairs.sort((a, b) => a.apart - b.apart);
  const found = new Map<string, LetterTier>();
  const taken = new Set<string>();
  for (const { letter, decision } of pairs) {
    if (found.has(letter.key) || taken.has(decision.message_id)) continue;
    taken.add(decision.message_id);
    found.set(letter.key, {
      key: letter.key,
      tier: store.canonicalLabelId(decision.tier),
      archived: decision.archived === 1,
    });
  }
  return letters.map((letter) => found.get(letter.key)).filter((tier) => tier !== undefined);
}

/** CountArrivals' answer on the wire. */
export type Arrivals = CountArrivalsResponse;
const ARRIVALS_MAX = 100;

/** The request's time in epoch milliseconds, or null without one. */
export function arrivalsAfter(input: unknown): number | null {
  try {
    const { startTime } = fromWire(CountArrivalsRequestSchema, input, { strict: true }).message;
    return startTime === undefined ? null : timestampMs(startTime);
  } catch {
    return null;
  }
}

/** Sorted mail that Gmail received after `after`. A mail is decided after it arrives, so the index on that time bounds it. */
export function countArrivals(store: Store, after: number): Arrivals {
  const [row] = store.all<{ n: number; oldest: number | null }>(
    `SELECT count(*) AS n, min(received_at) AS oldest FROM
       (SELECT received_at FROM decisions WHERE decided_at > ? AND received_at > ? AND label_id IS NOT NULL
        ORDER BY decided_at LIMIT ?)`,
    after,
    after,
    ARRIVALS_MAX,
  );
  const oldest = row?.oldest ?? null;
  return {
    arrival_count: row?.n ?? 0,
    ...(oldest === null ? {} : { first_receive_time: new Date(oldest).toISOString() }),
  };
}
