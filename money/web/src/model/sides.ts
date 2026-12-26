/**
 * The two sides of a transfer: the same amount out of one account and into another a few days apart. Round amounts
 * repeat, so of several candidates the two names that go together most often in the ledger win, then the nearest days.
 */
import { daysBetween, normalizeMerchant } from './rules/types.ts';

/** One transfer row, as either form of the ledger has it. */
export interface Side {
  readonly day: string;
  readonly merchant: string;
  /** US cents: positive when money leaves the account. */
  readonly cents: number;
  readonly account: string;
  /** The other account, where a rule already found it. */
  readonly place?: string | undefined;
}

/** The two sides of a transfer are dated at most this many days apart. */
const SIDES_APART = 5;
const NAME_WORDS = 3;
/** Two names that meet only once over an amount that others have too are no pair when one of them has this many rows. */
const OFTEN = 5;

/** What pays a card, a loan or another bill: no money put aside, and never the way to one of the owner's accounts. */
export const BILL_PAYMENT =
  /\b(?:auto-?pay|payment|pymt|epay|e-payment|crd|credit card|card(?:member)? (?:serv|pay)|thank you|american express ach|bill\s*pay|loan|mortgage)\b|信用卡|还款|房贷|车贷/i;

/** Words that say how money moved, not where. */
export const TRANSFER_WORDS =
  /\b(?:online|internet|mobile|web|ach|wire|instant|scheduled|recurring|automatic|auto|transfers?|xfer|trnsfr|tfr|deposits?|withdrawals?|contributions?|buy|purchases?|sent|to|from|id|ref|ppd|ccd|des|indn|co|llc|inc|svc|moneyline)\b|转账|转到|转入|转出|转回|存入|存到|取回|取出|从/gi;

const wordsOf = (text: string): string[] => text.split(' ').filter((word) => word !== '');

/** Whether a transfer says more than that it is one. */
export function namesSomeone(merchant: string): boolean {
  return wordsOf(normalizeMerchant(merchant).replace(TRANSFER_WORDS, ' ')).length > 0;
}

/** The words that stand for whoever is behind a transfer, without its references. */
export function transferName(merchant: string): string {
  const all = normalizeMerchant(merchant);
  const words = wordsOf(namesSomeone(merchant) ? all.replace(TRANSFER_WORDS, ' ') : all);
  return words.slice(0, NAME_WORDS).join(' ');
}

function mayMeet(out: Side, into: Side): boolean {
  if (out.account === into.account || Math.abs(daysBetween(out.day, into.day)) > SIDES_APART) return false;
  if (out.place !== undefined && out.place !== into.account) return false;
  return into.place === undefined || into.place === out.account;
}

/** The pairs among `rows`: the side the money leaves, then the one it arrives in. */
export function pairSides<T>(rows: readonly T[], sideOf: (row: T) => Side): [T, T][] {
  const sides = rows.map((row) => ({ row, side: sideOf(row) })).filter(({ side }) => side.cents !== 0);
  const arriving = new Map<number, typeof sides>();
  for (const each of sides)
    if (each.side.cents < 0) arriving.set(-each.side.cents, [...(arriving.get(-each.side.cents) ?? []), each]);
  const candidates = sides
    .filter(({ side }) => side.cents > 0)
    .flatMap((out) =>
      (arriving.get(out.side.cents) ?? [])
        .filter((into) => mayMeet(out.side, into.side))
        .map((into) => ({ out, into })),
    )
    .map((pair) => ({
      ...pair,
      names: `${transferName(pair.out.side.merchant)}\0${transferName(pair.into.side.merchant)}`,
      apart: Math.abs(daysBetween(pair.out.side.day, pair.into.side.day)),
    }));
  const together = new Map<string, number>();
  for (const { names } of candidates) together.set(names, (together.get(names) ?? 0) + 1);
  const rowsOf = new Map<string, number>();
  for (const { side } of sides)
    rowsOf.set(transferName(side.merchant), (rowsOf.get(transferName(side.merchant)) ?? 0) + 1);
  const sameAmount = new Map<number, number>();
  for (const { side } of sides) sameAmount.set(Math.abs(side.cents), (sameAmount.get(Math.abs(side.cents)) ?? 0) + 1);
  const areStrangers = (names: string, cents: number): boolean =>
    (sameAmount.get(cents) ?? 0) > 2 &&
    together.get(names) === 1 &&
    names.split('\0').some((name) => name !== '' && (rowsOf.get(name) ?? 0) >= OFTEN);
  candidates.sort((a, b) => (together.get(b.names) ?? 0) - (together.get(a.names) ?? 0) || a.apart - b.apart);
  const used = new Set<T>();
  const pairs: [T, T][] = [];
  for (const { out, into, names } of candidates) {
    if (used.has(out.row) || used.has(into.row) || areStrangers(names, out.side.cents)) continue;
    used.add(out.row);
    used.add(into.row);
    pairs.push([out.row, into.row]);
  }
  return pairs;
}
