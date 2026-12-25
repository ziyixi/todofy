/**
 * Rule 2: CD maturity payout split.
 * When a CD matures and pays out into a bank account, the source often records the whole payout as income.
 * Using the closed/zeroed CD account's last positive balance as principal (transfer), only the interest portion
 * above principal counts as income.
 */
import {
  accountKey,
  daysBetween,
  deltaId,
  groupBalances,
  INCOME,
  LIABILITY_KINDS,
  steadyBalances,
  TRANSFER,
  type BalanceKind,
  type BalancePoint,
  type ClassifiedEntry,
} from './types.ts';

const CD_NAME = /\bcd\b|certificate\s+of\s+deposit|定存/i;
const CD_PAYOUT_WORDS = /\bcd\b|certificate\s+of\s+deposit|matur(?:ity|ed)|定存|到期/i;
const MAX_INTEREST_RATIO = 0.25;
const BEFORE_DAYS = 3;
const AFTER_DAYS = 14;
const CLOSED_STALE_DAYS = 3;

interface ClosedCd {
  readonly key: string;
  readonly kind: BalanceKind;
  readonly displayName: string;
  readonly anchorDay: string;
  readonly fromDay: string | null;
  readonly principalCents: number;
}

function findClosedCds(
  balances: readonly BalancePoint[],
  displayName: (account: string, ending: string) => string,
): ClosedCd[] {
  const latestAll = balances.reduce((latest, point) => (point.day > latest ? point.day : latest), '');
  const grouped = groupBalances(balances);
  const closed: ClosedCd[] = [];

  for (const rawPoints of grouped.values()) {
    const points = steadyBalances(rawPoints);
    const first = points[0];
    if (first === undefined || points.some((point) => LIABILITY_KINDS.has(point.kind))) continue;
    const isCd = points.some((point) => point.kind === 'cd') || CD_NAME.test(first.account);
    if (!isCd) continue;
    const key = accountKey(first.account, first.accountEnding);

    let hadZeroTransition = false;
    for (let index = 1; index < points.length; index++) {
      const prev = points[index - 1];
      const curr = points[index];
      if (prev === undefined || curr === undefined) continue;
      if (prev.balanceCents > 0 && curr.balanceCents === 0) {
        hadZeroTransition = true;
        closed.push({
          key,
          kind: curr.kind,
          displayName: displayName(curr.account, curr.accountEnding),
          anchorDay: curr.day,
          fromDay: prev.day,
          principalCents: prev.balanceCents,
        });
      }
    }
    const last = points.at(-1);
    if (
      !hadZeroTransition &&
      last !== undefined &&
      last.balanceCents > 0 &&
      latestAll !== '' &&
      daysBetween(last.day, latestAll) >= CLOSED_STALE_DAYS
    ) {
      closed.push({
        key,
        kind: last.kind,
        displayName: displayName(last.account, last.accountEnding),
        anchorDay: last.day,
        fromDay: null,
        principalCents: last.balanceCents,
      });
    }
  }
  return closed;
}

function matchesCd(entry: ClassifiedEntry, cd: ClosedCd): boolean {
  if (entry.excluded || entry.amountCents >= 0) return false;
  if (entry.kind !== INCOME && entry.kind !== TRANSFER) return false;
  if (accountKey(entry.account, entry.accountEnding) === cd.key) return false;
  const payout = -entry.amountCents;
  if (payout < cd.principalCents || payout > Math.round(cd.principalCents * (1 + MAX_INTEREST_RATIO))) return false;
  const offset = daysBetween(cd.anchorDay, entry.day);
  if (offset < -BEFORE_DAYS || offset > AFTER_DAYS) return false;
  return entry.kind === INCOME || CD_PAYOUT_WORDS.test(entry.merchant) || CD_PAYOUT_WORDS.test(entry.category);
}

export interface CdMaturityResult {
  readonly entries: readonly ClassifiedEntry[];
  readonly explainedDeltas: ReadonlySet<string>;
}

/** Splits CD maturity payouts into principal transfer (from the closed CD) and interest income. */
export function splitCdMaturity(
  entries: readonly ClassifiedEntry[],
  balances: readonly BalancePoint[],
  displayName: (account: string, ending: string) => string,
): CdMaturityResult {
  const closed = findClosedCds(balances, displayName);
  const explainedDeltas = new Set<string>();
  if (closed.length === 0) return { entries: [...entries], explainedDeltas };
  const used = new Set<number>();

  const next = entries.flatMap((entry) => {
    const matchIndex = closed.findIndex((cd, index) => !used.has(index) && matchesCd(entry, cd));
    if (matchIndex < 0) return [entry];
    const cd = closed[matchIndex];
    if (cd === undefined) return [entry];
    used.add(matchIndex);
    if (cd.fromDay !== null)
      explainedDeltas.add(deltaId({ key: cd.key, kind: cd.kind, fromDay: cd.fromDay, toDay: cd.anchorDay }));
    const payout = -entry.amountCents;
    const interest = payout - cd.principalCents;
    const principalRow: ClassifiedEntry = {
      ...entry,
      amountCents: -cd.principalCents,
      kind: TRANSFER,
      category: '',
      parentCategory: '',
      place: cd.displayName,
      savingsKind: 'savings',
      rule: 'cd-maturity',
    };
    if (interest <= 0) return [principalRow];
    const interestRow: ClassifiedEntry = {
      ...entry,
      merchant: `${entry.merchant}（定存利息）`,
      amountCents: -interest,
      kind: INCOME,
      category: '利息',
      parentCategory: '利息',
      rule: 'cd-maturity',
    };
    return [principalRow, interestRow];
  });
  return { entries: next, explainedDeltas };
}
