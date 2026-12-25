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
  income,
  inRange,
  RETIREMENT_INCOME_NAME,
  type BalanceTransferMatch,
  type Book,
  type Row,
} from './book.ts';
import { addDays, monthOf, within, type MonthRange } from './months.ts';
import { daysBetween } from './rules/types.ts';
import { placeName, UNNAMED, type Move } from './savings.ts';
import { worthSum, type WorthMonth } from './worth.ts';

const SALARY_WORDS = /\b(?:payroll|salary|paycheck|direct\s*dep(?:osit)?|employer|wages?)\b|工资|薪资|薪水|发薪/i;
const INTEREST_WORDS =
  /\b(?:interest|dividend|yield|coupon|distribution|treasury|cd\s*matur)\b|利息|分红|派息|国债|定存/i;
const RETIREMENT_NAMES = new Set<string>([RETIREMENT_INCOME_NAME, EXACT_RETIREMENT_INCOME_NAME]);
const EQUITY_NAMES = new Set<string>([EQUITY_INCOME_NAME, EXACT_EQUITY_INCOME_NAME]);
const TRANSFER_DEDUP_DAYS = 5;
const TRANSFER_DEDUP_RATIO = 0.03;
const TRANSFER_DEDUP_FLOOR_CENTS = 100;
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

function buildBucket(id: IncomeBucket['id'], label: string, rows: readonly Row[]): IncomeBucket {
  return {
    id,
    label,
    cents: income(rows),
    estimated: rows.some((row) => row.estimated === true),
    groups: [...new Set(rows.map((row) => row.group))],
  };
}

/** Finds the paired counterparty account for each two-sided transfer row (same 5-day rule as savings.ts). */
function transferPeers(rows: readonly Row[]): Map<Row, string> {
  const transfers = rows.filter((row) => row.kind === 'transfer');
  const arriving = new Map<number, Row[]>();
  for (const row of transfers) {
    if (row.cents < 0) arriving.set(-row.cents, [...(arriving.get(-row.cents) ?? []), row]);
  }
  const peers = new Map<Row, string>();
  for (const row of transfers) {
    if (row.cents <= 0) continue;
    const waiting = arriving.get(row.cents) ?? [];
    const near = waiting.findIndex(
      (other) =>
        other.account !== row.account &&
        other.day >= addDays(row.day, -TRANSFER_DEDUP_DAYS) &&
        other.day <= addDays(row.day, TRANSFER_DEDUP_DAYS),
    );
    const other = near < 0 ? undefined : waiting.splice(near, 1)[0];
    if (other !== undefined) {
      peers.set(row, other.account);
      peers.set(other, row.account);
    }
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

function matchesBalanceTransfer(move: Move, from: string, to: string, match: BalanceTransferMatch): boolean {
  if (Math.abs(daysBetween(move.row.day, match.day)) > TRANSFER_DEDUP_DAYS) return false;
  const absCents = Math.abs(move.cents);
  const limit = Math.max(
    TRANSFER_DEDUP_FLOOR_CENTS,
    Math.round(Math.max(absCents, match.cents) * TRANSFER_DEDUP_RATIO),
  );
  if (Math.abs(absCents - match.cents) > limit) return false;
  if (sameAccount(from, match.fromDisplay) && sameAccount(to, match.toDisplay)) return true;
  if (move.cents > 0 && sameAccount(move.place, match.toDisplay)) return true;
  if (move.cents < 0 && sameAccount(move.place, match.fromDisplay)) return true;
  return false;
}

function summarizeTransfers(book: Book, allMoves: readonly Move[], chosen: MonthRange): ThreePartSummary['transfers'] {
  const byRoute = new Map<string, { label: string; place: string; cents: number; estimated: boolean }>();
  let totalCents = 0;
  let count = 0;

  const knownPlaces = new Set(allMoves.map((move) => normalizeAccountLabel(move.place)));
  const inRangeMatches = book.balanceTransfers.filter(
    (match) =>
      within(monthOf(match.day), chosen) && match.cents > 0 && !sameAccount(match.fromDisplay, match.toDisplay),
  );
  for (const match of inRangeMatches) {
    const fromLabel = normalizeAccountLabel(match.fromDisplay);
    const toLabel = normalizeAccountLabel(match.toDisplay);
    const label = `${fromLabel} → ${toLabel}`;
    const place = knownPlaces.has(toLabel) ? toLabel : knownPlaces.has(fromLabel) ? fromLabel : toLabel;
    const current = byRoute.get(label) ?? { label, place, cents: 0, estimated: false };
    current.cents += match.cents;
    byRoute.set(label, current);
    totalCents += match.cents;
    count += 1;
  }

  // Two-sided savings->savings transfers produce two Move entries for the same row: (place=from, -X) and (place=to, +X).
  // Skip the outgoing self-move twin so we never double-count or render an `A -> A` route.
  const rowsWithDestination = new Set<Row>(
    allMoves
      .filter((move) => move.row.kind === 'transfer' && !sameAccount(move.place, move.row.account))
      .map((move) => move.row),
  );
  const peers = transferPeers(book.rows);
  const consumedMatches = new Set<number>();

  for (const move of allMoves) {
    if (!within(move.row.month, chosen) || move.row.kind !== 'transfer' || move.cents === 0) continue;
    if (sameAccount(move.place, move.row.account) && rowsWithDestination.has(move.row)) continue;
    const { from, to } = resolveMoveEndpoints(move, peers);
    if (sameAccount(from, to)) continue;
    const matchedIdx = inRangeMatches.findIndex(
      (match, idx) => !consumedMatches.has(idx) && matchesBalanceTransfer(move, from, to, match),
    );
    if (matchedIdx >= 0) {
      consumedMatches.add(matchedIdx);
      continue;
    }
    const absCents = Math.abs(move.cents);
    const label = `${from} → ${to}`;
    const current = byRoute.get(label) ?? {
      label,
      place: normalizeAccountLabel(move.place),
      cents: 0,
      estimated: false,
    };
    current.cents += absCents;
    if (move.estimated === true) current.estimated = true;
    byRoute.set(label, current);
    totalCents += absCents;
    count += 1;
  }

  const routes = [...byRoute.values()].sort((a, b) => b.cents - a.cents).slice(0, 6);
  return { totalCents, count, routes };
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

  const salary = buildBucket('salary', '到手工资', grouped.salary);
  const equity = buildBucket('equity', '归属股票', grouped.equity);
  const interest = buildBucket('interest', '利息与分红', grouped.interest);
  const other = buildBucket('other', '其他收入', grouped.other);
  const retirementPayroll = buildBucket('retirement', '退休存入', grouped.retirement);

  const retirementTransfers = allMoves.filter(
    (move) =>
      within(move.row.month, chosen) &&
      move.row.kind === 'transfer' &&
      move.cents > 0 &&
      (move.savingsKind === 'retirement' ||
        book.accountKinds.get(move.place) === 'roth_ira' ||
        book.accountKinds.get(move.place) === 'retirement_401k'),
  );
  const transferCents = retirementTransfers.reduce((sum, move) => sum + move.cents, 0);
  const retirementEstimated =
    retirementPayroll.estimated || retirementTransfers.some((move) => move.estimated === true);
  const regularTotalCents = salary.cents + equity.cents + interest.cents + other.cents;
  const totalIncomeCents = regularTotalCents + retirementPayroll.cents;
  const hasEstimated =
    salary.estimated || equity.estimated || interest.estimated || other.estimated || retirementEstimated;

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
