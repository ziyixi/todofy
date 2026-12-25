/**
 * Rule 5: Cross-account balance transfer inference.
 * Infers an internal transfer when account A's balance drops and account B's balance rises by a matching amount
 * within a few days (tolerating missing intermediate balance days) AND both sides clearly exceed their respective
 * account's normal daily fluctuation. Reclassifies matching single-sided transactions to transfers with the resolved
 * destination account, and marks matched balance deltas as explained.
 */
import {
  accountKey,
  daysBetween,
  deltaId,
  deltasOf,
  groupBalances,
  INCOME,
  LIABILITY_KINDS,
  MARKET_PRICED_KINDS,
  median,
  SPENDING,
  steadyBalances,
  TRANSFER,
  type BalanceDelta,
  type BalanceKind,
  type BalancePoint,
  type BalanceTransferMatch,
  type ClassifiedEntry,
} from './types.ts';

const MAX_BALANCE_GAP_DAYS = 7;
const MIN_TRANSFER_CENTS = 10_000;
const MIN_MATCH_DAYS = -2;
const MAX_MATCH_DAYS = 7;
const AMOUNT_TOLERANCE_RATIO = 0.02;
const AMOUNT_TOLERANCE_FLOOR = 500;
const MIN_NOISE_SAMPLES = 5;
const ACTIVE_DAY_RATIO = 0.4;
const NOISE_MULTIPLIER = 3;
const SAVINGS_KINDS = new Set<BalanceKind>([
  'savings',
  'cd',
  'investment',
  'hsa',
  'stock_plan',
  'retirement_401k',
  'roth_ira',
]);

interface AccountNoise {
  readonly absPerDay: number;
  readonly pctPerDay: number;
}

function percentile(values: readonly number[], ratio: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * ratio));
  return sorted[index] ?? 0;
}

/** Measures an account's typical daily balance fluctuation from short consecutive intervals (1-3 days). */
function accountNoise(points: readonly BalancePoint[]): AccountNoise {
  const clean = steadyBalances(points);
  const allAbs: number[] = [];
  const allPct: number[] = [];
  const nonZeroAbs: number[] = [];
  const nonZeroPct: number[] = [];

  for (let index = 1; index < clean.length; index++) {
    const prev = clean[index - 1];
    const curr = clean[index];
    if (prev === undefined || curr === undefined) continue;
    const gap = daysBetween(prev.day, curr.day);
    if (gap <= 0 || gap > 3) continue;
    const scale = Math.sqrt(gap);
    const absMove = Math.abs(curr.balanceCents - prev.balanceCents) / scale;
    const pctMove = prev.balanceCents > 0 ? absMove / prev.balanceCents : 0;
    allAbs.push(absMove);
    allPct.push(pctMove);
    if (curr.balanceCents !== prev.balanceCents) {
      nonZeroAbs.push(absMove);
      nonZeroPct.push(pctMove);
    }
  }
  if (allAbs.length < MIN_NOISE_SAMPLES) return { absPerDay: 0, pctPerDay: 0 };
  if (nonZeroAbs.length / allAbs.length >= ACTIVE_DAY_RATIO)
    return { absPerDay: median(nonZeroAbs), pctPerDay: median(nonZeroPct) };
  return { absPerDay: percentile(allAbs, 0.75), pctPerDay: percentile(allPct, 0.75) };
}

function exceedsNormalFluctuation(delta: BalanceDelta, noise: AccountNoise): boolean {
  const magnitude = Math.abs(delta.deltaCents);
  if (magnitude < MIN_TRANSFER_CENTS) return false;
  const scale = Math.sqrt(delta.gapDays);
  if (MARKET_PRICED_KINDS.has(delta.kind) && delta.prevCents > 0 && noise.pctPerDay > 0) {
    const threshold = Math.max(
      MIN_TRANSFER_CENTS,
      Math.round(delta.prevCents * noise.pctPerDay * NOISE_MULTIPLIER * scale),
    );
    return magnitude >= threshold;
  }
  const threshold = Math.max(MIN_TRANSFER_CENTS, Math.round(noise.absPerDay * NOISE_MULTIPLIER * scale));
  return magnitude >= threshold;
}

function amountsMatch(a: number, b: number): boolean {
  const limit = Math.max(AMOUNT_TOLERANCE_FLOOR, Math.round(Math.max(a, b) * AMOUNT_TOLERANCE_RATIO));
  return Math.abs(a - b) <= limit;
}

function savingsKindOf(kind: BalanceKind): 'investment' | 'retirement' | 'savings' | undefined {
  if (kind === 'retirement_401k' || kind === 'roth_ira') return 'retirement';
  if (kind === 'investment' || kind === 'stock_plan' || kind === 'hsa') return 'investment';
  if (kind === 'savings' || kind === 'cd') return 'savings';
  return undefined;
}

interface CandidatePair {
  readonly drop: BalanceDelta;
  readonly rise: BalanceDelta;
  readonly score: number;
}

function findPairs(drops: readonly BalanceDelta[], rises: readonly BalanceDelta[]): [BalanceDelta, BalanceDelta][] {
  const candidates: CandidatePair[] = [];
  for (const drop of drops) {
    const dropAmount = -drop.deltaCents;
    for (const rise of rises) {
      if (drop.key === rise.key) continue;
      const offset = daysBetween(drop.toDay, rise.toDay);
      if (offset < MIN_MATCH_DAYS || offset > MAX_MATCH_DAYS) continue;
      if (!amountsMatch(dropAmount, rise.deltaCents)) continue;
      const diff = Math.abs(dropAmount - rise.deltaCents);
      candidates.push({ drop, rise, score: diff * 10 + Math.abs(offset) });
    }
  }
  candidates.sort((a, b) => a.score - b.score);
  const usedDrops = new Set<string>();
  const usedRises = new Set<string>();
  const matched: [BalanceDelta, BalanceDelta][] = [];
  for (const { drop, rise } of candidates) {
    const dId = deltaId(drop);
    const rId = deltaId(rise);
    if (usedDrops.has(dId) || usedRises.has(rId)) continue;
    usedDrops.add(dId);
    usedRises.add(rId);
    matched.push([drop, rise]);
  }
  return matched;
}

function matchTransactionIndex(
  entries: readonly ClassifiedEntry[],
  delta: BalanceDelta,
  sign: 1 | -1,
  usedTx: ReadonlySet<number>,
): number {
  const expected = Math.abs(delta.deltaCents);
  return entries.findIndex((entry, index) => {
    if (usedTx.has(index) || entry.excluded) return false;
    if (accountKey(entry.account, entry.accountEnding) !== delta.key) return false;
    if (Math.sign(entry.amountCents) !== sign) return false;
    if (!amountsMatch(Math.abs(entry.amountCents), expected)) return false;
    const offset = daysBetween(delta.fromDay, entry.day);
    return offset >= -2 && offset <= delta.gapDays + 2;
  });
}

export interface BalanceTransferResult {
  readonly entries: readonly ClassifiedEntry[];
  readonly matches: readonly BalanceTransferMatch[];
  readonly explainedDeltas: ReadonlySet<string>;
}

function collectBalanceChanges(
  balances: readonly BalancePoint[],
  displayName: (account: string, ending: string) => string,
  alreadyExplained: ReadonlySet<string>,
): { readonly drops: BalanceDelta[]; readonly rises: BalanceDelta[] } {
  const drops: BalanceDelta[] = [];
  const rises: BalanceDelta[] = [];
  for (const points of groupBalances(balances).values()) {
    const latest = points.at(-1);
    if (latest === undefined || LIABILITY_KINDS.has(latest.kind)) continue;
    const name = displayName(latest.account, latest.accountEnding);
    const noise = accountNoise(points);
    for (const delta of deltasOf(points, name, MAX_BALANCE_GAP_DAYS)) {
      if (alreadyExplained.has(deltaId(delta)) || !exceedsNormalFluctuation(delta, noise)) continue;
      if (delta.deltaCents <= -MIN_TRANSFER_CENTS) drops.push(delta);
      else if (delta.deltaCents >= MIN_TRANSFER_CENTS) rises.push(delta);
    }
  }
  return { drops, rises };
}

interface ReclassifyOptions {
  readonly place?: string;
  readonly savingsKind?: 'investment' | 'retirement' | 'savings';
  readonly skipMove?: boolean;
}

function reclassifyLeg(
  next: ClassifiedEntry[],
  index: number,
  usedTx: Set<number>,
  { place, savingsKind, skipMove }: ReclassifyOptions,
): void {
  const row = next[index];
  if (row === undefined) return;
  usedTx.add(index);
  next[index] = {
    ...row,
    kind: TRANSFER,
    ...(place === undefined ? {} : { place }),
    ...(savingsKind === undefined ? {} : { savingsKind }),
    ...(skipMove === true ? { skipMove: true } : {}),
    rule: 'balance-transfers',
  };
}

function applyMatchedPair(
  pair: readonly [BalanceDelta, BalanceDelta],
  next: ClassifiedEntry[],
  usedTx: Set<number>,
  matches: BalanceTransferMatch[],
  explainedDeltas: Set<string>,
): void {
  const [drop, rise] = pair;
  explainedDeltas.add(deltaId(drop));
  explainedDeltas.add(deltaId(rise));
  const amount = Math.round((-drop.deltaCents + rise.deltaCents) / 2);
  matches.push({
    fromKey: drop.key,
    toKey: rise.key,
    fromDisplay: drop.displayName,
    toDisplay: rise.displayName,
    day: drop.toDay,
    cents: amount,
  });
  const outIdx = matchTransactionIndex(next, drop, 1, usedTx);
  const inIdx = matchTransactionIndex(next, rise, -1, usedTx);
  const destKind = savingsKindOf(rise.kind);
  const neitherSavings = !SAVINGS_KINDS.has(drop.kind) && !SAVINGS_KINDS.has(rise.kind);
  if (outIdx >= 0) {
    reclassifyLeg(next, outIdx, usedTx, {
      ...(SAVINGS_KINDS.has(rise.kind) ? { place: rise.displayName } : {}),
      ...(destKind === undefined ? {} : { savingsKind: destKind }),
      ...(neitherSavings ? { skipMove: true } : {}),
    });
  }
  if (inIdx >= 0) {
    const fromPlace = SAVINGS_KINDS.has(drop.kind) && !SAVINGS_KINDS.has(rise.kind) ? drop.displayName : undefined;
    reclassifyLeg(next, inIdx, usedTx, {
      ...(fromPlace === undefined ? {} : { place: fromPlace }),
      ...(neitherSavings ? { skipMove: true } : {}),
    });
  }
  if (outIdx < 0 && inIdx < 0 && !neitherSavings) {
    next.push(...syntheticTransfers(drop, rise, amount, destKind));
  }
}

/** Matches cross-account balance drops and rises as internal transfers when both exceed normal daily noise. */
export function inferBalanceTransfers(
  entries: readonly ClassifiedEntry[],
  balances: readonly BalancePoint[],
  displayName: (account: string, ending: string) => string,
  alreadyExplained: ReadonlySet<string> = new Set(),
): BalanceTransferResult {
  const { drops, rises } = collectBalanceChanges(balances, displayName, alreadyExplained);
  const next = [...entries];
  const matches: BalanceTransferMatch[] = [];
  const explainedDeltas = new Set<string>(alreadyExplained);
  const usedTx = new Set<number>();

  for (const pair of findPairs(drops, rises)) applyMatchedPair(pair, next, usedTx, matches, explainedDeltas);

  // Also reclassify one-sided misclassified spending/income rows whose exact amount matches an unexplained opposite rise.
  matchOneSidedRows(next, rises, usedTx, explainedDeltas, matches);
  return { entries: next, matches, explainedDeltas };
}

function syntheticTransfers(
  drop: BalanceDelta,
  rise: BalanceDelta,
  amount: number,
  destKind: 'investment' | 'retirement' | 'savings' | undefined,
): ClassifiedEntry[] {
  const fromSavings = SAVINGS_KINDS.has(drop.kind);
  const intoSavings = SAVINGS_KINDS.has(rise.kind);
  if (fromSavings && intoSavings) {
    return [
      {
        day: drop.toDay,
        merchant: `转到${rise.displayName}`,
        amountCents: amount,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: drop.account,
        accountEnding: drop.accountEnding,
        excluded: false,
        synthetic: true,
        rule: 'balance-transfers',
      },
      {
        day: drop.toDay,
        merchant: `转自${drop.displayName}`,
        amountCents: -amount,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: rise.account,
        accountEnding: rise.accountEnding,
        excluded: false,
        synthetic: true,
        ...(destKind === undefined ? {} : { savingsKind: destKind }),
        rule: 'balance-transfers',
      },
    ];
  }
  return [
    {
      day: drop.toDay,
      merchant: `转到${rise.displayName}`,
      amountCents: intoSavings ? amount : -amount,
      kind: TRANSFER,
      category: '',
      parentCategory: '',
      account: intoSavings ? drop.account : rise.account,
      accountEnding: intoSavings ? drop.accountEnding : rise.accountEnding,
      excluded: false,
      synthetic: true,
      place: intoSavings ? rise.displayName : drop.displayName,
      ...(destKind === undefined ? {} : { savingsKind: destKind }),
      rule: 'balance-transfers',
    },
  ];
}

function matchOneSidedRows(
  entries: ClassifiedEntry[],
  rises: readonly BalanceDelta[],
  usedTx: Set<number>,
  explainedDeltas: Set<string>,
  matches: BalanceTransferMatch[],
): void {
  for (const rise of rises) {
    const rId = deltaId(rise);
    if (explainedDeltas.has(rId) || !SAVINGS_KINDS.has(rise.kind)) continue;
    const idx = entries.findIndex((entry, index) => {
      if (usedTx.has(index) || entry.excluded) return false;
      if (entry.kind !== SPENDING && entry.kind !== TRANSFER) return false;
      if (entry.amountCents < MIN_TRANSFER_CENTS) return false;
      if (accountKey(entry.account, entry.accountEnding) === rise.key) return false;
      const offset = daysBetween(entry.day, rise.toDay);
      if (offset < MIN_MATCH_DAYS || offset > MAX_MATCH_DAYS) return false;
      if (!amountsMatch(entry.amountCents, rise.deltaCents)) return false;
      return (
        entry.kind === TRANSFER || entry.category === '' || (entry.kind === SPENDING && entry.amountCents >= 50_000)
      );
    });
    if (idx < 0) continue;
    const row = entries[idx];
    if (row === undefined || row.kind === INCOME) continue;
    usedTx.add(idx);
    explainedDeltas.add(rId);
    const destKind = savingsKindOf(rise.kind);
    entries[idx] = {
      ...row,
      kind: TRANSFER,
      place: rise.displayName,
      ...(destKind === undefined ? {} : { savingsKind: destKind }),
      rule: 'balance-transfers',
    };
    matches.push({
      fromKey: accountKey(row.account, row.accountEnding),
      toKey: rise.key,
      fromDisplay: row.account,
      toDisplay: rise.displayName,
      day: row.day,
      cents: row.amountCents,
    });
  }
}
