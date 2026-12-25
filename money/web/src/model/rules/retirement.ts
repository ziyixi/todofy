/**
 * Rule 7: 401(k) and Roth IRA retirement contribution estimation.
 * - Reclassifies any spending row targeting a retirement account to a transfer (never spending).
 * - Estimates regular 401(k) and Roth IRA contributions from unexplained retirement account balance increases,
 *   flagged `estimated: true` and routed to savings/retirement placement.
 * - Leaves unusually large single-day jumps above normal contribution caps unexplained so Rule 8 flags them
 *   as `待查` rather than guessing.
 */
import {
  accountKey,
  deltaId,
  deltasOf,
  groupBalances,
  INCOME,
  median,
  RETIREMENT_INCOME_NAME,
  SPENDING,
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

function isRetirementKind(kind: BalanceKind): kind is 'retirement_401k' | 'roth_ira' {
  return kind === 'retirement_401k' || kind === 'roth_ira';
}

function isRegularContribution(delta: BalanceDelta, medianMove: number): boolean {
  const [minCents, maxCents] =
    delta.kind === 'retirement_401k' ? [MIN_401K_CENTS, MAX_401K_CENTS] : [MIN_ROTH_CENTS, MAX_ROTH_CENTS];
  if (delta.deltaCents < minCents || delta.deltaCents > maxCents) return false;
  if (delta.prevCents <= 0) return true;
  const pct = delta.deltaCents / delta.prevCents;
  if (pct >= MIN_PCT_STEP) return true;
  return medianMove > 0 && delta.deltaCents >= Math.max(40_000, Math.round(medianMove * 2.2));
}

function typicalAbsDelta(deltas: readonly BalanceDelta[]): number {
  const moves = deltas.filter((delta) => delta.gapDays <= 3).map((delta) => Math.abs(delta.deltaCents));
  return moves.length >= 4 ? median(moves) : 0;
}

export interface RetirementResult {
  readonly entries: readonly ClassifiedEntry[];
  readonly explainedDeltas: ReadonlySet<string>;
}

/** Estimates 401(k) and Roth IRA contributions from balance increases and keeps retirement rows out of spending. */
export function estimateRetirementContributions(
  entries: readonly ClassifiedEntry[],
  balances: readonly BalancePoint[],
  accountKinds: ReadonlyMap<string, BalanceKind>,
  displayName: (account: string, ending: string) => string,
  alreadyExplained: ReadonlySet<string>,
): RetirementResult {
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
  const added: ClassifiedEntry[] = [];
  const explainedDeltas = new Set<string>(alreadyExplained);

  for (const points of grouped.values()) {
    const latest = points.at(-1);
    if (latest === undefined || !isRetirementKind(latest.kind)) continue;
    const name = displayName(latest.account, latest.accountEnding);
    const deltas = deltasOf(points, name, MAX_RETIREMENT_GAP_DAYS);
    const medianMove = typicalAbsDelta(deltas);
    for (const delta of deltas) {
      const id = deltaId(delta);
      if (explainedDeltas.has(id) || !isRegularContribution(delta, medianMove)) continue;
      explainedDeltas.add(id);
      // 401(k) contributions are payroll-deducted before checking; Roth IRA contributions come from after-tax funds.
      const payrollDirect = delta.kind === 'retirement_401k';
      added.push({
        day: delta.toDay,
        merchant: `${name}存入（估算）`,
        amountCents: -delta.deltaCents,
        kind: payrollDirect ? INCOME : TRANSFER,
        category: payrollDirect ? RETIREMENT_INCOME_NAME : '',
        parentCategory: payrollDirect ? RETIREMENT_INCOME_NAME : '',
        account: delta.account,
        accountEnding: delta.accountEnding,
        excluded: false,
        estimated: true,
        savingsKind: 'retirement',
        place: name,
        rule: 'retirement',
      });
    }
  }

  return { entries: [...cleaned, ...added], explainedDeltas };
}
