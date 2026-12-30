/**
 * What an error's card (../signal-cards.ts) makes of it, without any AI (docs/design.md §11 "The rules"): how long Home
 * waits, which present error it belongs to, and who has it. An error without a card is one an app reports before Home's
 * own release knew it, or one nobody registered: the repair run gets it after UNKNOWN_WAIT_MS, to add the card.
 */
import { cardOf, ANY_SOURCE, type SignalCard } from '../signal-cards.ts';
import { MINUTE_MS, HOUR_MS } from '../time.ts';
import { openAsk, recurs, type Evidence, type Handler, type Item } from './schema.ts';

/** An unknown code waits this long: an app's release comes before Home's (docs/ci-cd.md), which brings the card. */
export const UNKNOWN_WAIT_MS = 2 * HOUR_MS;
/** A card's operation runs at most so often for one item within the recurrence window; then the repair run takes it. */
export const OP_TRIES = 2;
/**
 * A repair has this long to show before its item is one to repair again: something missing now, or anything else. A card
 * whose error can only go away later, by a daily check or at the end of a week's count, says how long (`proof_hours`).
 */
export const PROOF_NOW_MS = 3 * HOUR_MS;
export const PROOF_MS = 24 * HOUR_MS;

export type Cards = readonly SignalCard[];
export const keyOf = (source: string, code: string): string => `${source}/${code}`;

/** How long an error stands before its item opens; null: it passes by itself, so it never opens one. */
export function waitOf(card: SignalCard | undefined): number | null {
  if (card === undefined) return UNKNOWN_WAIT_MS;
  return card.repair === 'self' ? null : (card.wait_minutes ?? 0) * MINUTE_MS;
}

/** The first error of `card`'s causes that is in `present` (keyOf); `*` in a cause is `source`'s own code. */
export function causeOf(card: SignalCard | undefined, source: string, present: ReadonlySet<string>): string | null {
  const causes = (card?.caused_by ?? []).map((cause) =>
    keyOf(cause.source === ANY_SOURCE ? source : cause.source, cause.code),
  );
  return causes.find((cause) => present.has(cause)) ?? null;
}

/** What the owner said last counts: their word on it came after the last report, or there was none. */
function ownerSaid(item: Pick<Item, 'owner_note' | 'report'>): boolean {
  return item.owner_note !== null && item.owner_note.at > (item.report?.at ?? 0);
}

/**
 * Who has open item `item`: the owner while a question waits for them, or for a step only they can take, until they say
 * something else of it; Home while the card's operation may still run (`opReady`: it is offered, within its tries), but
 * not for an error that keeps coming back; else the repair run.
 */
export function handlerOf(card: SignalCard | undefined, item: Item, opReady: boolean, now: number): Handler {
  if (openAsk(item) !== null && !ownerSaid(item)) return 'owner';
  if (item.report !== null || ownerSaid(item)) return 'claude';
  // Their step got it back; what makes it come back is the repair run's to find.
  if (card?.repair === 'owner' && (item.active || !recurs(item, now))) return 'owner';
  return card?.repair === 'op' && opReady && !recurs(item, now) ? 'home' : 'claude';
}

/** How long a repair of the card's error has to show: the card's own time, else PROOF_NOW_MS or PROOF_MS. */
export function proofMs(card: SignalCard | undefined): number {
  if (card?.proof_hours !== undefined) return card.proof_hours * HOUR_MS;
  return card?.loss === 'now' ? PROOF_NOW_MS : PROOF_MS;
}

/**
 * Whether the error of a repaired item, seen now with `metrics`, happened again since the repair, so that its card's
 * `proof_hours` are no reason to wait: a metric that only a new failure raises (`fails_again`) is higher than the
 * item's evidence has it, or the error had gone away and is back.
 */
export function failedAgain(card: SignalCard | undefined, item: Item, metrics: Evidence['metrics']): boolean {
  if (item.state !== 'fixed_pending_verify' || card?.fails_again === undefined) return false;
  return !item.active || card.fails_again.some((name) => (metrics[name] ?? 0) > (item.evidence.metrics[name] ?? 0));
}

export { cardOf };
