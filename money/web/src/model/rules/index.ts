/**
 * Pure-function classification pipeline: runs all deterministic rules over immutable raw transactions, daily account
 * balances, and optional daily security holdings before `makeBook`, `flowGraph`, and `incomeSummary`. Updating any
 * rule automatically recomputes all historical days.
 */
import { inferBalanceTransfers } from './balance-transfers.ts';
import { deduplicateCardReplacement } from './card-replacement.ts';
import { splitCdMaturity } from './cd-maturity.ts';
import { estimateEquityIncome } from './equity-income.ts';
import { emitHoldingIncome, inferSecurityTransfers } from './holdings.ts';
import { applyInvestmentRules } from './investments.ts';
import { mergeRentBundles } from './rent-bundle.ts';
import { estimateRetirementContributions } from './retirement.ts';
import { estimateTreasuryInterest } from './treasury-interest.ts';
import {
  buildAccountKinds,
  buildDisplayNames,
  type BalanceKind,
  type BalancePoint,
  type ClassifiedEntry,
  type ClassifiedLedger,
  type HoldingPoint,
  type RawEntry,
} from './types.ts';
import { flagUnrecognized } from './unrecognized.ts';

export * from './types.ts';

/** Classifies raw transactions, daily account balances, and optional holdings into clean ledger entries plus 待查. */
export function classifyLedger(
  rawEntries: readonly RawEntry[],
  accountBalances: readonly BalancePoint[] = [],
  accountHoldings: readonly HoldingPoint[] = [],
): ClassifiedLedger {
  const displayName = buildDisplayNames(rawEntries, accountBalances);
  const rawKinds = buildAccountKinds(accountBalances);

  const creditAccounts = new Set<string>();
  for (const [key, kind] of rawKinds) {
    if (kind === 'credit') creditAccounts.add(key.split('\0')[0] ?? '');
  }

  // Rule 3: deduplicate card replacement overlap before grouping or pairing.
  const afterDedup = deduplicateCardReplacement(rawEntries, creditAccounts);
  // Rule 4: merge the rent card's monthly bundle (same- or cross-account, tolerating missing sub-lines).
  const afterRent = mergeRentBundles(afterDedup);
  // Rule 1: cancel same-day opposite reversals and move investment/HSA fund buys out of spending.
  const afterInvestments = applyInvestmentRules(afterRent, { accountKinds: rawKinds, displayName });
  // Rule 2: split CD maturity payout into principal transfer + interest income (anchored on arrival date).
  const cdResult = splitCdMaturity(afterInvestments, accountBalances, displayName);
  // Holdings Step 1: guard 100x anomalies & pair same-security cross-brokerage transfers BEFORE balance-transfer pairing.
  const securityResult = inferSecurityTransfers(cdResult.entries, {
    balances: accountBalances,
    holdings: accountHoldings,
    accountKinds: rawKinds,
    displayName,
    alreadyExplained: cdResult.explainedDeltas,
  });
  // Rule 5: infer cross-account transfers from remaining unexplained outsized balance drops and rises.
  const transferResult = inferBalanceTransfers(
    securityResult.entries,
    accountBalances,
    displayName,
    securityResult.explainedDeltas,
  );
  // Holdings Step 2: exact equity vesting & retirement contributions (deduping Roth IRA against inferred/raw transfers).
  const holdingsResult = emitHoldingIncome(transferResult.entries, securityResult.prepared, {
    balances: accountBalances,
    displayName,
    alreadyExplained: transferResult.explainedDeltas,
  });
  // Rule 6: estimate employer stock vesting income on stock-plan spans not covered by daily holdings.
  const equityResult = estimateEquityIncome(
    holdingsResult.entries,
    accountBalances,
    displayName,
    holdingsResult.explainedDeltas,
    { originalRawEntries: rawEntries, coveredByHoldings: holdingsResult.coveredSpans },
  );
  // Rule 7: estimate 401(k) and Roth IRA contributions on spans not covered by daily holdings.
  const retirementResult = estimateRetirementContributions(
    equityResult.entries,
    accountBalances,
    rawKinds,
    displayName,
    { alreadyExplained: equityResult.explainedDeltas, coveredByHoldings: holdingsResult.coveredSpans },
  );
  // Rule 9: estimate monthly Treasury / bond account interest (`balance_growth - net_transfers_in_out`).
  const afterTreasury = estimateTreasuryInterest(
    retirementResult.entries,
    accountBalances,
    accountHoldings,
    displayName,
  );
  // Rule 8: isolate large unrecognized transactions and unexplained single-day balance jumps as 待查.
  const finalResult = flagUnrecognized(afterTreasury, accountBalances, displayName, retirementResult.explainedDeltas);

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
    balanceTransfers: [...securityResult.matches, ...transferResult.matches],
  };
}
