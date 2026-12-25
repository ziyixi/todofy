/**
 * Rule 7: 401(k) and Roth IRA retirement contribution estimation.
 * - Reclassifies any spending row targeting a retirement account to a transfer (never spending).
 * - Anchors 401(k) payroll contributions to a short window after detected payroll deposit dates (with safe fallback
 *   when payroll rows are absent for the period), and subtracts estimated same-day market gain/loss from peer
 *   broad-market accounts so market appreciation is never counted as contributions.
 * - Leaves unusually large single-day jumps above normal contribution caps unexplained so Rule 8 flags them as 待查.
 */
import { monthOf } from '../months.ts';
import type { HoldingSpan } from './holdings.ts';
import {
  accountKey,
  balanceSeriesKey,
  daysBetween,
  deltaId,
  deltasOf,
  groupBalances,
  INCOME,
  median,
  normalizeMerchant,
  RETIREMENT_INCOME_NAME,
  SPENDING,
  steadyBalances,
  TRANSFER,
  type BalanceDelta,
  type BalanceKind,
  type BalancePoint,
  type ClassifiedEntry,
} from './types.ts';

const MAX_RETIREMENT_GAP_DAYS = 7;
const MIN_401K_CENTS = 30_000;
/** Single regular 401(k) payroll deposit ceiling ($6,000); unexplained jumps above this go to Rule 8 (待查). */
const MAX_401K_CENTS = 600_000;
const MIN_ROTH_CENTS = 20_000;
/** Annual Roth IRA contribution ceiling ($8,000); unexplained jumps above this go to Rule 8 (待查). */
const MAX_ROTH_CENTS = 800_000;
const MIN_PCT_STEP = 0.025;
const PAYDAY_WINDOW_MAX = 6;
const PAYDAY_COVERAGE_MARGIN = 35;
const MIN_PAYROLL_CENTS = 50_000;
const PEER_MARKET_KINDS = new Set<BalanceKind>(['investment', 'hsa', 'roth_ira', 'retirement_401k']);
const MIN_PEER_VOLATILITY = 0.0015;
const MAX_PEER_RETURN = 0.08;
const PAYROLL_WORDS = /\b(?:payroll|salary|paycheck|direct\s*dep(?:osit)?|employer|wages?)\b|工资|薪资|薪水|发薪/i;
const NON_PAYROLL_WORDS =
  /\b(?:interest|dividend|refund|tax\s*ref|irs|reimburs|cd\s*matur)\b|利息|分红|退税|报销|定存/i;

function isRetirementKind(kind: BalanceKind): kind is 'retirement_401k' | 'roth_ira' {
  return kind === 'retirement_401k' || kind === 'roth_ira';
}

function isNonPayrollIncome(entry: ClassifiedEntry): boolean {
  return (
    NON_PAYROLL_WORDS.test(entry.merchant) ||
    NON_PAYROLL_WORDS.test(entry.category) ||
    NON_PAYROLL_WORDS.test(entry.parentCategory)
  );
}

/** Extracts sorted unique payroll deposit dates from original non-estimated income entries. */
function findPaydays(entries: readonly ClassifiedEntry[]): string[] {
  const candidates = entries.filter(
    (entry) =>
      !entry.excluded &&
      entry.kind === INCOME &&
      entry.amountCents < 0 &&
      entry.estimated !== true &&
      entry.synthetic !== true &&
      entry.rule !== 'cd-maturity' &&
      !isNonPayrollIncome(entry),
  );
  const monthsByMerchant = new Map<string, Set<number>>();
  for (const entry of candidates) {
    if (-entry.amountCents < MIN_PAYROLL_CENTS) continue;
    const key = normalizeMerchant(entry.merchant);
    if (key === '') continue;
    monthsByMerchant.set(key, (monthsByMerchant.get(key) ?? new Set<number>()).add(monthOf(entry.day)));
  }
  const recurring = new Set([...monthsByMerchant].filter(([, set]) => set.size >= 2).map(([key]) => key));
  const days = new Set<string>();
  for (const entry of candidates) {
    const tagged =
      PAYROLL_WORDS.test(entry.merchant) ||
      PAYROLL_WORDS.test(entry.category) ||
      PAYROLL_WORDS.test(entry.parentCategory);
    if (tagged || (-entry.amountCents >= MIN_PAYROLL_CENTS && recurring.has(normalizeMerchant(entry.merchant))))
      days.add(entry.day);
  }
  return [...days].sort();
}

function paydaysCover(day: string, paydays: readonly string[]): boolean {
  const first = paydays[0];
  const last = paydays.at(-1);
  if (first === undefined || last === undefined) return false;
  if (paydays.length === 1) {
    const offset = daysBetween(first, day);
    return offset >= 0 && offset <= PAYDAY_WINDOW_MAX;
  }
  return daysBetween(first, day) >= -PAYDAY_COVERAGE_MARGIN && daysBetween(day, last) <= PAYDAY_COVERAGE_MARGIN;
}

function matchedPayday(day: string, paydays: readonly string[]): string | null {
  let latest: string | null = null;
  for (const payday of paydays) {
    const offset = daysBetween(payday, day);
    if (offset >= 0 && offset <= PAYDAY_WINDOW_MAX) latest = payday;
  }
  return latest;
}

interface MarketPeer {
  readonly seriesKey: string;
  readonly key: string;
  readonly kind: BalanceKind;
  readonly byDay: ReadonlyMap<string, number>;
  readonly typicalPct: number;
}

function buildMarketPeers(grouped: ReadonlyMap<string, readonly BalancePoint[]>): MarketPeer[] {
  const peers: MarketPeer[] = [];
  for (const [seriesKey, rawPoints] of grouped) {
    const latest = rawPoints.at(-1);
    if (latest === undefined || !PEER_MARKET_KINDS.has(latest.kind)) continue;
    const clean = steadyBalances(rawPoints);
    const byDay = new Map<string, number>();
    const pcts: number[] = [];
    for (let index = 0; index < clean.length; index++) {
      const curr = clean[index];
      if (curr === undefined) continue;
      byDay.set(curr.day, curr.balanceCents);
      const prev = clean[index - 1];
      if (prev === undefined || prev.balanceCents <= 0) continue;
      const gap = daysBetween(prev.day, curr.day);
      if (gap > 0 && gap <= 3 && curr.balanceCents !== prev.balanceCents)
        pcts.push(Math.abs(curr.balanceCents - prev.balanceCents) / (prev.balanceCents * Math.sqrt(gap)));
    }
    const typicalPct = pcts.length >= 3 ? median(pcts) : 0;
    if (typicalPct < MIN_PEER_VOLATILITY) continue;
    peers.push({
      seriesKey,
      key: accountKey(latest.account, latest.accountEnding),
      kind: latest.kind,
      byDay,
      typicalPct,
    });
  }
  return peers;
}

function hasRawTxInSpan(entries: readonly ClassifiedEntry[], acctKey: string, fromDay: string, toDay: string): boolean {
  return entries.some(
    (entry) =>
      !entry.excluded &&
      entry.synthetic !== true &&
      entry.estimated !== true &&
      accountKey(entry.account, entry.accountEnding) === acctKey &&
      entry.day > fromDay &&
      entry.day <= toDay,
  );
}

function estimateMarketGain(
  delta: BalanceDelta,
  selfSeriesKey: string,
  peers: readonly MarketPeer[],
  entries: readonly ClassifiedEntry[],
  alreadyExplained: ReadonlySet<string>,
): { readonly gainCents: number; readonly hasPeer: boolean } {
  if (delta.prevCents <= 0) return { gainCents: 0, hasPeer: false };
  const returns: number[] = [];
  for (const peer of peers) {
    if (peer.seriesKey === selfSeriesKey) continue;
    const prev = peer.byDay.get(delta.fromDay);
    const curr = peer.byDay.get(delta.toDay);
    if (prev === undefined || curr === undefined || prev <= 0) continue;
    if (alreadyExplained.has(deltaId({ key: peer.key, kind: peer.kind, fromDay: delta.fromDay, toDay: delta.toDay })))
      continue;
    if (hasRawTxInSpan(entries, peer.key, delta.fromDay, delta.toDay)) continue;
    const rate = (curr - prev) / prev;
    const maxMove = Math.min(MAX_PEER_RETURN, Math.max(0.04, peer.typicalPct * 4 * Math.sqrt(delta.gapDays)));
    if (Math.abs(rate) > maxMove) continue;
    returns.push(rate);
  }
  if (returns.length === 0) return { gainCents: 0, hasPeer: false };
  return { gainCents: Math.round(delta.prevCents * median(returns)), hasPeer: true };
}

function typicalAbsDelta(deltas: readonly BalanceDelta[]): number {
  const moves = deltas.filter((delta) => delta.gapDays <= 3).map((delta) => Math.abs(delta.deltaCents));
  return moves.length >= 4 ? median(moves) : 0;
}

function isFallbackStep(netCents: number, delta: BalanceDelta, medianMove: number): boolean {
  if (delta.prevCents <= 0) return true;
  if (netCents / delta.prevCents >= MIN_PCT_STEP) return true;
  return medianMove > 0 && netCents >= Math.max(40_000, Math.round(medianMove * 2.2));
}

function isPaydayStep(netCents: number, delta: BalanceDelta, medianMove: number, hasPeer: boolean): boolean {
  if (hasPeer) {
    const floor = delta.prevCents > 0 ? Math.max(MIN_401K_CENTS, Math.round(delta.prevCents * 0.003)) : MIN_401K_CENTS;
    return netCents >= floor;
  }
  return isFallbackStep(netCents, delta, medianMove);
}

interface ContributionCandidate {
  readonly delta: BalanceDelta;
  readonly cents: number;
  readonly payday: string | null;
}

interface ContributionContext {
  readonly paydays: readonly string[];
  readonly peers: readonly MarketPeer[];
  readonly entries: readonly ClassifiedEntry[];
  readonly alreadyExplained: ReadonlySet<string>;
  readonly covered?: HoldingSpan;
}

function collectAccountContributions(
  points: readonly BalancePoint[],
  name: string,
  ctx: ContributionContext,
): ContributionCandidate[] {
  const latest = points.at(-1);
  if (latest === undefined || !isRetirementKind(latest.kind)) return [];
  const seriesKey = balanceSeriesKey(latest.account, latest.accountEnding, latest.kind);
  const deltas = deltasOf(points, name, MAX_RETIREMENT_GAP_DAYS);
  const medianMove = typicalAbsDelta(deltas);
  const [minCents, maxCents] =
    latest.kind === 'retirement_401k' ? [MIN_401K_CENTS, MAX_401K_CENTS] : [MIN_ROTH_CENTS, MAX_ROTH_CENTS];
  const byPayday = new Map<string, ContributionCandidate>();
  const fallback: ContributionCandidate[] = [];

  for (const delta of deltas) {
    if (ctx.covered !== undefined && delta.toDay >= ctx.covered.start && delta.toDay <= ctx.covered.end) continue;
    if (ctx.alreadyExplained.has(deltaId(delta))) continue;
    const { gainCents, hasPeer } = estimateMarketGain(delta, seriesKey, ctx.peers, ctx.entries, ctx.alreadyExplained);
    const netCents = delta.deltaCents - gainCents;
    if (netCents < minCents || netCents > maxCents) continue;
    if (delta.kind === 'retirement_401k' && paydaysCover(delta.toDay, ctx.paydays)) {
      const payday = matchedPayday(delta.toDay, ctx.paydays);
      if (payday === null || !isPaydayStep(netCents, delta, medianMove, hasPeer)) continue;
      const existing = byPayday.get(payday);
      if (existing === undefined || netCents > existing.cents) byPayday.set(payday, { delta, cents: netCents, payday });
      continue;
    }
    if (!isFallbackStep(netCents, delta, medianMove)) continue;
    fallback.push({ delta, cents: netCents, payday: null });
  }
  return [...byPayday.values(), ...fallback].sort((a, b) => (a.delta.toDay < b.delta.toDay ? -1 : 1));
}

export interface RetirementResult {
  readonly entries: readonly ClassifiedEntry[];
  readonly explainedDeltas: ReadonlySet<string>;
}

export interface RetirementOptions {
  readonly alreadyExplained: ReadonlySet<string>;
  readonly coveredByHoldings?: ReadonlyMap<string, HoldingSpan>;
}

/** Estimates 401(k) and Roth IRA contributions from balance increases and keeps retirement rows out of spending. */
export function estimateRetirementContributions(
  entries: readonly ClassifiedEntry[],
  balances: readonly BalancePoint[],
  accountKinds: ReadonlyMap<string, BalanceKind>,
  displayName: (account: string, ending: string) => string,
  alreadyExplainedOrOptions: ReadonlySet<string> | RetirementOptions,
): RetirementResult {
  const options =
    'alreadyExplained' in alreadyExplainedOrOptions
      ? alreadyExplainedOrOptions
      : { alreadyExplained: alreadyExplainedOrOptions };
  const { alreadyExplained, coveredByHoldings } = options;
  const cleaned = entries.map((entry): ClassifiedEntry => {
    if (entry.excluded || entry.kind !== SPENDING) return entry;
    const ownKind = accountKinds.get(accountKey(entry.account, entry.accountEnding));
    if (ownKind !== undefined && isRetirementKind(ownKind)) {
      return {
        ...entry,
        kind: TRANSFER,
        savingsKind: 'retirement',
        place: displayName(entry.account, entry.accountEnding),
        rule: 'retirement',
      };
    }
    return entry;
  });

  const grouped = groupBalances(balances);
  const paydays = findPaydays(cleaned);
  const peers = buildMarketPeers(grouped);
  const added: ClassifiedEntry[] = [];
  const explainedDeltas = new Set<string>(alreadyExplained);

  for (const points of grouped.values()) {
    const latest = points.at(-1);
    if (latest === undefined || !isRetirementKind(latest.kind)) continue;
    const name = displayName(latest.account, latest.accountEnding);
    const covered = coveredByHoldings?.get(accountKey(latest.account, latest.accountEnding));
    const chosen = collectAccountContributions(points, name, {
      paydays,
      peers,
      entries: cleaned,
      alreadyExplained: explainedDeltas,
      ...(covered === undefined ? {} : { covered }),
    });
    for (const { delta, cents } of chosen) {
      explainedDeltas.add(deltaId(delta));
      // 401(k) contributions are payroll-deducted before checking; Roth IRA contributions come from after-tax funds.
      const payrollDirect = delta.kind === 'retirement_401k';
      added.push({
        day: delta.toDay,
        merchant: `${name}存入（估算）`,
        amountCents: -cents,
        kind: payrollDirect ? INCOME : TRANSFER,
        category: payrollDirect ? RETIREMENT_INCOME_NAME : '',
        parentCategory: payrollDirect ? RETIREMENT_INCOME_NAME : '',
        account: delta.account,
        accountEnding: delta.accountEnding,
        excluded: false,
        estimated: true,
        synthetic: true,
        sourceKind: 'retirement',
        savingsKind: 'retirement',
        place: name,
        rule: 'retirement',
      });
    }
  }

  return { entries: [...cleaned, ...added], explainedDeltas };
}
