/**
 * Three-part summary of money movement over a chosen MonthRange:
 * 1. 挣到的钱 (Earned): take-home salary (到手工资, never pre-tax), equity vesting (归属股票), interest & dividends
 *    (利息与分红), other earned income, and a dedicated separate section for retirement contributions (退休存入单列).
 *    Every balance-derived item carries `estimated: true` so the page tags it 「估算」.
 * 2. 转来转去的钱 (Internal transfers): money moved between the owner's own accounts (neither income nor spending).
 * 3. 账面涨跌 (Paper market gain/loss): placed beside net worth, NEVER counted as income.
 */
import {
  EQUITY_INCOME_NAME,
  EXACT_EQUITY_INCOME_NAME,
  EXACT_RETIREMENT_INCOME_NAME,
  HEALTH_INCOME_NAME,
  income,
  inRange,
  RETIREMENT_INCOME_NAME,
  type BalanceKind,
  type Book,
  type Row,
} from './book.ts';
import { within, type MonthRange } from './months.ts';
import { otherSides, placeName, UNNAMED, type Move } from './savings.ts';
import { worthSum, type WorthMonth } from './worth.ts';

const SALARY_WORDS = /\b(?:payroll|salary|paycheck|direct\s*dep(?:osit)?|employer|wages?)\b|工资|薪资|薪水|发薪/i;
const INTEREST_WORDS =
  /\b(?:interest|dividend|yield|coupon|distribution|treasury|cd\s*matur)\b|利息|分红|派息|国债|定存/i;
const RETIREMENT_NAMES = new Set<string>([RETIREMENT_INCOME_NAME, EXACT_RETIREMENT_INCOME_NAME]);
const EQUITY_NAMES = new Set<string>([EQUITY_INCOME_NAME, EXACT_EQUITY_INCOME_NAME]);
const FALLBACK_COUNTERPARTY = '其他账户';
const ESTIMATED_SUFFIX = /\s*[（(]估算[)）]\s*$/u;

function normalizeAccountLabel(label: string): string {
  return label.replace(ESTIMATED_SUFFIX, '').trim();
}

function sameAccount(a: string, b: string): boolean {
  return normalizeAccountLabel(a) === normalizeAccountLabel(b);
}

export interface IncomeBucket {
  readonly id: 'salary' | 'equity' | 'interest' | 'other' | 'retirement';
  readonly label: string;
  readonly cents: number;
  readonly estimated: boolean;
  /** Whether anything in the ledger could show it: without that, 0 only means that there is no data. */
  readonly known: boolean;
  /** Underlying income `group` names for opening SourceDetail. */
  readonly groups: readonly string[];
}

export interface TransferRoute {
  readonly label: string;
  readonly place: string;
  readonly cents: number;
  readonly estimated: boolean;
}

export interface ThreePartSummary {
  /** Part 1: 挣到的钱 (non-retirement income buckets + standalone retirement deposit block). */
  readonly earned: {
    readonly salary: IncomeBucket;
    readonly equity: IncomeBucket;
    readonly interest: IncomeBucket;
    readonly other: IncomeBucket;
    /** 退休存入单列: payroll 401(k) income + after-tax retirement contributions (e.g. Roth IRA). */
    readonly retirement: {
      readonly payrollCents: number;
      readonly transferCents: number;
      readonly totalCents: number;
      readonly estimated: boolean;
      readonly known: boolean;
      readonly groups: readonly string[];
    };
    /** Non-retirement earned income (到手工资 + 归属股票 + 利息与分红 + 其他). */
    readonly regularTotalCents: number;
    /** Total income matching the Flow chart (`regularTotalCents + retirement.payrollCents`). */
    readonly totalIncomeCents: number;
    readonly hasEstimated: boolean;
  };
  /** Part 2: 转来转去的钱 (internal cross-account moves, neither income nor spending). */
  readonly transfers: {
    readonly totalCents: number;
    readonly count: number;
    readonly routes: readonly TransferRoute[];
  };
  /** Part 3: 账面涨跌 (market appreciation/depreciation beside net worth; NEVER counted as income). */
  readonly market: {
    readonly knownMonths: number;
    readonly totalMonths: number;
    readonly marketCents: number | null;
    readonly savedCents: number | null;
    readonly netWorthChangeCents: number | null;
  };
}

function classifyIncomeRow(row: Row): 'salary' | 'equity' | 'interest' | 'retirement' | 'other' {
  if (row.sourceKind === 'equity' || EQUITY_NAMES.has(row.group)) return 'equity';
  if (row.sourceKind === 'retirement' || RETIREMENT_NAMES.has(row.group)) return 'retirement';
  if (row.group === HEALTH_INCOME_NAME) return 'other';
  if (
    row.sourceKind === 'interest' ||
    INTEREST_WORDS.test(row.group) ||
    INTEREST_WORDS.test(row.category) ||
    INTEREST_WORDS.test(row.merchant)
  )
    return 'interest';
  if (SALARY_WORDS.test(row.group) || SALARY_WORDS.test(row.category) || SALARY_WORDS.test(row.merchant))
    return 'salary';
  return 'other';
}

/** Whether a row of the income is take-home pay. */
export const isSalary = (row: Row): boolean => classifyIncomeRow(row) === 'salary';

function buildBucket(id: IncomeBucket['id'], label: string, rows: readonly Row[], known = true): IncomeBucket {
  return {
    id,
    label,
    cents: income(rows),
    known: known || rows.length > 0,
    estimated: rows.some((row) => row.estimated === true),
    groups: [...new Set(rows.map((row) => row.group))],
  };
}

/** The account on the other side of each transfer that has both in the ledger. */
function transferPeers(rows: readonly Row[]): Map<Row, string> {
  const peers = new Map<Row, string>();
  for (const [out, into] of otherSides(rows)) {
    peers.set(out, into.account);
    peers.set(into, out.account);
  }
  return peers;
}

function resolveMoveEndpoints(
  move: Move,
  peers: ReadonlyMap<Row, string>,
): { readonly from: string; readonly to: string } {
  const acct = normalizeAccountLabel(move.row.account);
  const place = normalizeAccountLabel(move.place);
  if (!sameAccount(place, acct)) {
    return move.cents > 0 ? { from: acct, to: place } : { from: place, to: acct };
  }
  const rawPeer = peers.get(move.row);
  const peer = rawPeer === undefined ? '' : normalizeAccountLabel(rawPeer);
  const derived = normalizeAccountLabel(placeName(move.row.merchant));
  const other =
    peer !== '' && peer !== acct
      ? peer
      : derived !== '' && derived !== acct && derived !== UNNAMED
        ? derived
        : FALLBACK_COUNTERPARTY;
  return move.cents < 0 ? { from: acct, to: other } : { from: other, to: acct };
}

function summarizeTransfers(book: Book, allMoves: readonly Move[], chosen: MonthRange): ThreePartSummary['transfers'] {
  const byRoute = new Map<string, { label: string; place: string; cents: number; estimated: boolean }>();
  let totalCents = 0;
  let count = 0;
  // A transfer from one savings account to another is two moves of one row: the one into the other account says both.
  const rowsWithDestination = new Set<Row>(
    allMoves.filter((move) => !sameAccount(move.place, move.row.account)).map((move) => move.row),
  );
  const peers = transferPeers(book.rows);

  for (const move of allMoves) {
    if (!within(move.row.month, chosen) || move.row.kind !== 'transfer' || move.cents === 0) continue;
    if (sameAccount(move.place, move.row.account) && rowsWithDestination.has(move.row)) continue;
    const { from, to } = resolveMoveEndpoints(move, peers);
    if (sameAccount(from, to)) continue;
    const cents = Math.abs(move.cents);
    const label = `${from} → ${to}`;
    const place = normalizeAccountLabel(move.place);
    const current = byRoute.get(label) ?? { label, place, cents: 0, estimated: false };
    current.cents += cents;
    if (move.estimated === true) current.estimated = true;
    byRoute.set(label, current);
    totalCents += cents;
    count += 1;
  }

  const routes = [...byRoute.values()].sort((a, b) => b.cents - a.cents).slice(0, 6);
  return { totalCents, count, routes };
}

/** Accounts that hold retirement money already: what moves from one of them to another is no new deposit. */
const RETIREMENT_KINDS = new Set<BalanceKind>(['retirement_401k', 'roth_ira']);

/** Whether a move is the owner's own money going into a retirement account, from a bank or through a brokerage. */
function isRetirementDeposit(move: Move, { accountKinds }: Book): boolean {
  if (move.row.kind !== 'transfer' || move.cents <= 0) return false;
  const kind = accountKinds.get(move.place);
  if (move.savingsKind !== 'retirement' && (kind === undefined || !RETIREMENT_KINDS.has(kind))) return false;
  if (sameAccount(move.place, move.row.account)) return true;
  const from = accountKinds.get(move.row.account);
  return from === undefined || !RETIREMENT_KINDS.has(from);
}

/** Builds the three-part breakdown (挣到的钱 / 转来转去的钱 / 账面涨跌) for the chosen month range. */
export function buildThreePartSummary(
  book: Book,
  allMoves: readonly Move[],
  worth: readonly WorthMonth[],
  chosen: MonthRange,
): ThreePartSummary {
  const rows = inRange(book.rows, chosen);
  const incomeRows = rows.filter((row) => row.kind === 'income');
  const grouped: Record<'salary' | 'equity' | 'interest' | 'retirement' | 'other', Row[]> = {
    salary: [],
    equity: [],
    interest: [],
    retirement: [],
    other: [],
  };
  for (const row of incomeRows) grouped[classifyIncomeRow(row)].push(row);

  const hasBalancesOf = (kind: BalanceKind): boolean => (book.kindsSince.get(kind) ?? Infinity) <= chosen.to;
  const salary = buildBucket('salary', '到手工资', grouped.salary);
  const equity = buildBucket('equity', '归属股票', grouped.equity, hasBalancesOf('stock_plan'));
  const interest = buildBucket('interest', '利息与分红', grouped.interest);
  const other = buildBucket('other', '其他收入', grouped.other);
  const retirementPayroll = buildBucket(
    'retirement',
    '退休存入',
    grouped.retirement,
    hasBalancesOf('retirement_401k') || hasBalancesOf('roth_ira'),
  );

  const retirementTransfers = allMoves.filter(
    (move) => within(move.row.month, chosen) && isRetirementDeposit(move, book),
  );
  const transferCents = retirementTransfers.reduce((sum, move) => sum + move.cents, 0);
  const retirementEstimated =
    retirementPayroll.estimated || retirementTransfers.some((move) => move.estimated === true);
  const regularTotalCents = salary.cents + equity.cents + interest.cents + other.cents;
  const totalIncomeCents = regularTotalCents + retirementPayroll.cents;
  // Of the sums it stands beside: the owner's own transfers to a retirement account are in none of them.
  const hasEstimated = [salary, equity, interest, other, retirementPayroll].some((bucket) => bucket.estimated);

  const pickedWorth = worth.filter(({ month }) => within(month, chosen));
  const sumWorth = worthSum(pickedWorth);
  const knownMonths = pickedWorth.filter((each) => each.change !== null).length;

  return {
    earned: {
      salary,
      equity,
      interest,
      other,
      retirement: {
        payrollCents: retirementPayroll.cents,
        transferCents,
        totalCents: retirementPayroll.cents + transferCents,
        estimated: retirementEstimated,
        known: retirementPayroll.known || retirementTransfers.length > 0,
        groups: retirementPayroll.groups,
      },
      regularTotalCents,
      totalIncomeCents,
      hasEstimated,
    },
    transfers: summarizeTransfers(book, allMoves, chosen),
    market: {
      knownMonths,
      totalMonths: pickedWorth.length,
      marketCents: sumWorth?.rest ?? null,
      savedCents: sumWorth?.saved ?? null,
      netWorthChangeCents: sumWorth?.change ?? null,
    },
  };
}
