/**
 * Rule 1: Investment/brokerage transfers, HSA fund purchases, and same-day reversals.
 * - Equal-and-opposite rows on the same account and day cancel out as reversals.
 * - Transfers into investment/brokerage accounts and HSA fund purchases are never spending; they are reclassified
 *   as transfers/investments (and internal fund buys inside an HSA/investment account do not create fake withdrawals).
 * - "Employee contribution" and "Employer contribution" rows are pay that went straight into the account: income.
 */
import {
  accountKey,
  EXACT_RETIREMENT_INCOME_NAME,
  HEALTH_INCOME_NAME,
  INCOME,
  LIABILITY_KINDS,
  normalizeMerchant,
  SPENDING,
  TRANSFER,
  type BalanceKind,
  type ClassifiedEntry,
} from './types.ts';

const INVESTMENT_ACCOUNT_KINDS = new Set<BalanceKind>([
  'investment',
  'hsa',
  'stock_plan',
  'retirement_401k',
  'roth_ira',
]);
const HSA_ACCOUNT_NAME = /\bhsa\b|健康账户|健康储蓄/i;
const INVESTMENT_ACCOUNT_NAME =
  /\b(?:brokerage|invest(?:ment|ing)?|securities|401k|roth\s*ira|ira|stock\s*plan)\b|券商|投资账户|股票账户|退休|养老/i;
const INVESTMENT_CATEGORY =
  /\b(?:investments?|brokerage|securities|retirement|401k|roth\s*ira|wealth)\b|投资|券商|基金|理财/i;
const INVESTMENT_MERCHANT =
  /\b(?:brokerage|invest(?:ment|ing)?|mutual\s+fund|index\s+fund|etf|securities|treasury\s*direct|hsa\s+(?:invest|fund|buy|purchase|contrib)|fund\s+(?:buy|purchase)|buy\s+shares)\b|券商|投资账户|买基金|基金申购|基金买入|健康账户买基金/i;
const FUND_PURCHASE =
  /\b(?:fund|etf|index|stock|share|mutual|invest|buy|purchase|reinvest|dividend|sweep)\b|基金|买入|申购|投资|定投/i;
const FUND_TRADE = /^(?:investment|fund|buy|sell|purchase|sale)\b|基金/i;
const PAYROLL_CONTRIBUTION = /^(?:employee|employer)(?:\s+\w+)?\s+contributions?\b/i;
const MEDICAL_EXPENSE =
  /\b(?:pharmacy|medical|doctor|dental|vision|clinic|hospital|rx|health\s*care|copay)\b|看病|医疗|药房|医院|牙科|眼科/i;
const FEE_EXPENSE = /\b(?:fee|commission|charge)\b|手续费|管理费/i;
const REVERSAL_WORDS = /\b(?:reversal|reversed|cancel|cancelled|canceled|void|refund|return)\b|冲正|取消|撤回|退回/i;

function shouldCancelPair(a: ClassifiedEntry, b: ClassifiedEntry, kind: BalanceKind | undefined): boolean {
  if (a.excluded || b.excluded || a.amountCents === 0 || a.amountCents !== -b.amountCents) return false;
  if (a.day !== b.day || accountKey(a.account, a.accountEnding) !== accountKey(b.account, b.accountEnding))
    return false;
  // What payroll put in and the fund bought with it on the same day are two things.
  if (PAYROLL_CONTRIBUTION.test(a.merchant) !== PAYROLL_CONTRIBUTION.test(b.merchant)) return false;
  const merchantA = normalizeMerchant(a.merchant);
  const merchantB = normalizeMerchant(b.merchant);
  if (merchantA !== '' && merchantA === merchantB) return true;
  if (REVERSAL_WORDS.test(a.merchant) || REVERSAL_WORDS.test(b.merchant)) return true;
  if (kind !== undefined && INVESTMENT_ACCOUNT_KINDS.has(kind)) return true;
  if (a.kind === TRANSFER && b.kind === TRANSFER) return true;
  return a.kind === SPENDING && b.kind === SPENDING && a.category === b.category;
}

/** Cancels equal-and-opposite reversal rows on the same account and calendar day. */
function cancelReversals(
  entries: readonly ClassifiedEntry[],
  accountKinds: ReadonlyMap<string, BalanceKind>,
): ClassifiedEntry[] {
  const cancelled = new Set<number>();
  for (let left = 0; left < entries.length; left++) {
    if (cancelled.has(left)) continue;
    const rowA = entries[left];
    if (rowA === undefined || rowA.excluded || rowA.amountCents === 0) continue;
    const kind = accountKinds.get(accountKey(rowA.account, rowA.accountEnding));
    for (let right = left + 1; right < entries.length; right++) {
      if (cancelled.has(right)) continue;
      const rowB = entries[right];
      if (rowB !== undefined && shouldCancelPair(rowA, rowB, kind)) {
        cancelled.add(left);
        cancelled.add(right);
        break;
      }
    }
  }
  return entries.filter((_, index) => !cancelled.has(index));
}

interface KnownInvestmentAccount {
  readonly name: string;
  readonly ending: string;
  readonly displayName: string;
  readonly kind: BalanceKind;
}

function matchInvestmentDestination(
  merchant: string,
  accounts: readonly KnownInvestmentAccount[],
): KnownInvestmentAccount | null {
  const text = merchant.toLowerCase();
  const numbers: readonly string[] = merchant.match(/\d+/g) ?? [];
  const byEnding = accounts.filter((item) => item.ending !== '' && numbers.includes(item.ending));
  if (byEnding.length === 1 && byEnding[0] !== undefined) return byEnding[0];
  const byName = accounts
    .filter((item) => item.name.length >= 3 && text.includes(item.name.toLowerCase()))
    .sort((a, b) => b.name.length - a.name.length);
  return byName[0] ?? null;
}

function isInternalFundBuy(entry: ClassifiedEntry, kind: BalanceKind | undefined): boolean {
  if (kind !== undefined && LIABILITY_KINDS.has(kind)) return false;
  const isHsa = kind === 'hsa' || HSA_ACCOUNT_NAME.test(entry.account);
  const isInvestmentAccount =
    kind === 'investment' || kind === 'stock_plan' || INVESTMENT_ACCOUNT_NAME.test(entry.account);
  if (!isHsa && !isInvestmentAccount) return false;
  if (FEE_EXPENSE.test(entry.merchant) || FEE_EXPENSE.test(entry.category)) return false;
  if (isHsa) {
    if (
      MEDICAL_EXPENSE.test(entry.merchant) ||
      MEDICAL_EXPENSE.test(entry.category) ||
      MEDICAL_EXPENSE.test(entry.parentCategory)
    )
      return false;
    return FUND_PURCHASE.test(entry.merchant) || FUND_PURCHASE.test(entry.category) || entry.category === '';
  }
  return true;
}

/** What the salary, or the employer beside it, paid into a health or retirement account: earned, and never in the bank. */
function payrollContribution(entry: ClassifiedEntry, kind: BalanceKind | undefined): ClassifiedEntry {
  const retires = kind === 'retirement_401k';
  const name = retires ? EXACT_RETIREMENT_INCOME_NAME : HEALTH_INCOME_NAME;
  return {
    ...entry,
    kind: INCOME,
    category: name,
    parentCategory: name,
    ...(retires ? { sourceKind: 'retirement', savingsKind: 'retirement' } : { savingsKind: 'investment' }),
    rule: 'investments',
  };
}

function reclassifyEntry(
  entry: ClassifiedEntry,
  accountKinds: ReadonlyMap<string, BalanceKind>,
  knownInvestments: readonly KnownInvestmentAccount[],
): ClassifiedEntry {
  if (entry.excluded) return entry;
  const ownKind = accountKinds.get(accountKey(entry.account, entry.accountEnding));
  if (entry.amountCents < 0 && PAYROLL_CONTRIBUTION.test(entry.merchant)) return payrollContribution(entry, ownKind);
  // Buying or selling a fund inside a health account leaves the money where it is.
  if (entry.kind === TRANSFER && ownKind === 'hsa' && FUND_TRADE.test(entry.merchant))
    return { ...entry, rule: 'investments', skipMove: true };
  if (entry.kind !== SPENDING) return entry;
  if (isInternalFundBuy(entry, ownKind)) {
    return {
      ...entry,
      kind: TRANSFER,
      rule: 'investments',
      savingsKind: ownKind === 'retirement_401k' || ownKind === 'roth_ira' ? 'retirement' : 'investment',
      skipMove: true,
    };
  }
  if (MEDICAL_EXPENSE.test(entry.category) || MEDICAL_EXPENSE.test(entry.parentCategory)) return entry;
  const matched = matchInvestmentDestination(entry.merchant, knownInvestments);
  if (matched !== null) {
    return {
      ...entry,
      kind: TRANSFER,
      rule: 'investments',
      place: matched.displayName,
      savingsKind: matched.kind === 'retirement_401k' || matched.kind === 'roth_ira' ? 'retirement' : 'investment',
    };
  }
  const byText =
    INVESTMENT_CATEGORY.test(entry.category) ||
    INVESTMENT_CATEGORY.test(entry.parentCategory) ||
    INVESTMENT_MERCHANT.test(entry.merchant);
  if (byText) {
    return {
      ...entry,
      kind: TRANSFER,
      rule: 'investments',
      savingsKind: 'investment',
    };
  }
  return entry;
}

export interface InvestmentContext {
  readonly accountKinds: ReadonlyMap<string, BalanceKind>;
  readonly displayName: (account: string, ending: string) => string;
}

/** Cancels same-day opposite reversals and reclassifies investment/HSA purchases out of spending. */
export function applyInvestmentRules(
  entries: readonly ClassifiedEntry[],
  { accountKinds, displayName }: InvestmentContext,
): ClassifiedEntry[] {
  const knownInvestments: KnownInvestmentAccount[] = [];
  for (const [key, kind] of accountKinds) {
    if (!INVESTMENT_ACCOUNT_KINDS.has(kind)) continue;
    const [name = '', ending = ''] = key.split('\0');
    knownInvestments.push({ name, ending, displayName: displayName(name, ending), kind });
  }
  return cancelReversals(entries, accountKinds).map((entry) => reclassifyEntry(entry, accountKinds, knownInvestments));
}
