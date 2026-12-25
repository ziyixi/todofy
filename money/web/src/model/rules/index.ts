/**
 * Pure-function classification pipeline: runs all 8 deterministic rules over immutable raw transactions and daily
 * account balances before `makeBook` and `flowGraph`. Updating any rule automatically recomputes all historical days.
 */
import { inferBalanceTransfers } from './balance-transfers.ts';
import { deduplicateCardReplacement } from './card-replacement.ts';
import { splitCdMaturity } from './cd-maturity.ts';
import { estimateEquityIncome } from './equity-income.ts';
import { applyInvestmentRules } from './investments.ts';
import { mergeRentBundles } from './rent-bundle.ts';
import { estimateRetirementContributions } from './retirement.ts';
import {
  buildAccountKinds,
  buildDisplayNames,
  type BalanceKind,
  type BalancePoint,
  type ClassifiedEntry,
  type ClassifiedLedger,
  type RawEntry,
} from './types.ts';
import { flagUnrecognized } from './unrecognized.ts';

export * from './types.ts';

/** Classifies raw transactions and daily account balances into clean ledger entries plus `待查` items. */
export function classifyLedger(
  rawEntries: readonly RawEntry[],
  accountBalances: readonly BalancePoint[] = [],
): ClassifiedLedger {
  const displayName = buildDisplayNames(rawEntries, accountBalances);
  const rawKinds = buildAccountKinds(accountBalances);

  const creditAccounts = new Set<string>();
  for (const [key, kind] of rawKinds) {
    if (kind === 'credit') creditAccounts.add(key.split('\0')[0] ?? '');
  }

  // Rule 3: deduplicate card replacement overlap before grouping or pairing.
  const afterDedup = deduplicateCardReplacement(rawEntries, creditAccounts);
  // Rule 4: merge the rent card's monthly 3-row bundle into one net rent expense.
  const afterRent = mergeRentBundles(afterDedup);
  // Rule 1: cancel same-day opposite reversals and move investment/HSA fund buys out of spending.
  const afterInvestments = applyInvestmentRules(afterRent, { accountKinds: rawKinds, displayName });
  // Rule 2: split CD maturity payout into principal transfer + interest income.
  const cdResult = splitCdMaturity(afterInvestments, accountBalances, displayName);
  // Rule 5: infer cross-account transfers from matching balance drops and rises.
  const transferResult = inferBalanceTransfers(
    cdResult.entries,
    accountBalances,
    displayName,
    cdResult.explainedDeltas,
  );
  // Rule 6: estimate employer stock vesting income from stock-plan balance jumps.
  const equityResult = estimateEquityIncome(
    transferResult.entries,
    accountBalances,
    displayName,
    transferResult.explainedDeltas,
    rawEntries,
  );
  // Rule 7: estimate 401(k) and Roth IRA contributions from retirement balance increases.
  const retirementResult = estimateRetirementContributions(
    equityResult.entries,
    accountBalances,
    rawKinds,
    displayName,
    equityResult.explainedDeltas,
  );
  // Rule 8: isolate large unrecognized transactions and unexplained single-day balance jumps as 待查.
  const finalResult = flagUnrecognized(
    retirementResult.entries,
    accountBalances,
    displayName,
    retirementResult.explainedDeltas,
  );

  const sortedEntries: ClassifiedEntry[] = [...finalResult.entries].sort((a, b) =>
    a.day < b.day ? -1 : a.day > b.day ? 1 : 0,
  );
  const accountKindsByDisplay = new Map<string, BalanceKind>();
  for (const [key, kind] of rawKinds) {
    const [account = '', ending = ''] = key.split('\0');
    accountKindsByDisplay.set(displayName(account, ending), kind);
  }

  return {
    entries: sortedEntries,
    review: finalResult.review,
    accountKinds: accountKindsByDisplay,
    balanceTransfers: transferResult.matches,
  };
}
