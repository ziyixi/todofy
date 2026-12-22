/**
 * The finance app's export file (CSV), read in the browser: the owner picks it once to fill the years before the daily
 * hand-over. Its amounts have the ledger's sign (positive leaves the account). Columns are found by their names, in any
 * order; ones the ledger has no use for (notes) are not read. Of an account's number the file has only the last digits,
 * which tell accounts of the same name apart.
 */
import { LedgerTransaction_Kind as Kind } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import { csvParseRows } from 'd3-dsv';
import type { Entry } from './book.ts';
import { addDays, type DayRange } from './months.ts';

export type FileEntry = Entry & { readonly pending: boolean };

/** Why a file is refused, in the page's words. */
export class ExportFileError extends Error {}

const COLUMNS = {
  day: 'date',
  merchant: 'name',
  amount: 'amount',
  status: 'status',
  category: 'category',
  parentCategory: 'parent category',
  excluded: 'excluded',
  type: 'type',
  account: 'account',
  accountEnding: 'account mask',
} as const;
type Column = keyof typeof COLUMNS;
const NEEDED: readonly Column[] = ['day', 'merchant', 'amount', 'type', 'account'];

const KINDS: Readonly<Record<string, Kind>> = {
  regular: Kind.SPENDING,
  income: Kind.INCOME,
  'internal transfer': Kind.TRANSFER,
};

const MERCHANT_MAX = 200;
const LABEL_MAX = 80;
const ENDING_MAX = 4;

/** 1234.5 dollars as text in whole cents; null when it is no amount. */
export function centsOf(text: string): number | null {
  const match = /^([-+]?)\$?(\d+)(?:\.(\d{1,2})0*)?$/.exec(text.replaceAll(',', '').trim());
  if (match === null) return null;
  const cents = Number(match[2]) * 100 + Number((match[3] ?? '').padEnd(2, '0'));
  return match[1] === '-' ? 0 - cents : cents;
}

function columnsOf(header: readonly string[]): (column: Column, cells: readonly string[]) => string {
  const names = header.map((name) =>
    name
      .replace(/^\uFEFF/, '')
      .trim()
      .toLowerCase()
      .replaceAll('_', ' '),
  );
  const at = (column: Column) => names.indexOf(COLUMNS[column]);
  const missing = NEEDED.filter((column) => at(column) < 0).map((column) => COLUMNS[column]);
  if (missing.length > 0) throw new ExportFileError(`这个文件里没有这些列：${missing.join('、')}`);
  return (column, cells) => (cells[at(column)] ?? '').trim();
}

export function readExport(text: string): FileEntry[] {
  const [header, ...lines] = csvParseRows(text);
  if (header === undefined) throw new ExportFileError('这个文件是空的');
  const read = columnsOf(header);
  return lines
    .filter((cells) => cells.some((cell) => cell.trim() !== ''))
    .map((cells, index) => {
      const day = read('day', cells).slice(0, 10);
      const amountCents = centsOf(read('amount', cells));
      const kind = KINDS[read('type', cells).toLowerCase().replaceAll('_', ' ')];
      if (!/^20\d\d-\d\d-\d\d$/.test(day) || amountCents === null || kind === undefined)
        throw new ExportFileError(`第 ${index + 2} 行读不懂：日期、金额或类型不对`);
      return {
        day,
        amountCents,
        kind,
        merchant: read('merchant', cells).slice(0, MERCHANT_MAX) || '没有名字',
        category: read('category', cells).slice(0, LABEL_MAX),
        parentCategory: read('parentCategory', cells).slice(0, LABEL_MAX),
        account: read('account', cells).slice(0, LABEL_MAX) || '没有名字的账户',
        accountEnding: read('accountEnding', cells)
          .replaceAll(/[^A-Za-z0-9]/g, '')
          .slice(-ENDING_MAX),
        pending: read('status', cells).toLowerCase() === 'pending',
        excluded: read('excluded', cells).toLowerCase() === 'true',
      };
    })
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
}

/** The part of `days` that `limit` leaves, or null. */
export function overlap(days: DayRange, limit: DayRange): DayRange | null {
  const start = days.start > limit.start ? days.start : limit.start;
  const end = days.end < limit.end ? days.end : limit.end;
  return start <= end ? { start, end } : null;
}

/** The days the ledger never got, inside `file`: before its first day, between its days, after its last. */
export function openDays(
  file: DayRange,
  ledger: { readonly start: string; readonly end: string; readonly missing: readonly DayRange[] },
): DayRange[] {
  if (ledger.start === '') return [file];
  const open = [
    { start: file.start, end: addDays(ledger.start, -1) },
    ...ledger.missing,
    { start: addDays(ledger.end, 1), end: file.end },
  ];
  return open.map((days) => overlap(days, file)).filter((days) => days !== null);
}

/** One ImportLedger call: every transaction of its days. */
export interface Part extends DayRange {
  readonly entries: readonly FileEntry[];
}

const PART_DAYS = 366;
const PART_ROWS = 2000;

/** Splits days into calls the API takes: a day is never split. `entries` are sorted by day. */
export function partsOf(entries: readonly FileEntry[], days: DayRange): Part[] {
  const parts: Part[] = [];
  let start = days.start;
  while (start <= days.end) {
    const reach = addDays(start, PART_DAYS - 1);
    let end = reach < days.end ? reach : days.end;
    const held = entries.filter((entry) => entry.day >= start && entry.day <= end);
    const over = held[PART_ROWS]?.day;
    if (over !== undefined) {
      if (over === start) throw new ExportFileError(`${start} 这一天超过 ${PART_ROWS} 笔，不像是一份个人账`);
      end = addDays(over, -1);
    }
    parts.push({ start, end, entries: held.filter((entry) => entry.day <= end) });
    start = addDays(end, 1);
  }
  return parts;
}
