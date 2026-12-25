/**
 * Owner-only UTF-8 JSON daily account balances file parser, full upfront validator, and chunk planner.
 * Runs entirely in the browser before any network write so invalid files are rejected whole with exact 1-based row
 * indices and safe messages (never echoing amounts or account names).
 */
import { AccountKind } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import type { BalanceImportEntrySchema } from '@ziyixi/proto/money/ui/v1/ledger_pb';
import type { MessageInitShape } from '@ziyixi/proto/protobuf';
import { ApiError, errorMessage } from '@ziyixi/owner-client';

/** Why a balances JSON file is refused, with exact 1-based row number and zero private data. */
export class BalanceImportError extends Error {}

export type BalanceEntryInit = MessageInitShape<typeof BalanceImportEntrySchema>;

export interface ParsedBalanceFile {
  readonly startDay: string;
  readonly endDay: string;
  readonly entries: readonly BalanceEntryInit[];
}

export interface BalanceChunk {
  readonly rowOffset: number;
  readonly entries: readonly BalanceEntryInit[];
}

export const BALANCE_IMPORT_MAX_ROWS = 100_000;
export const BALANCE_IMPORT_MAX_DAYS = 3661;
export const BALANCE_IMPORT_CHUNK_ROWS = 2000;
const CHUNK_MAX_BYTES = 700_000;
const LABEL_MAX = 80;
const INT32_MAX = 0x7fffffff;
const DAY_MS = 86_400_000;
const ENDING = /^[A-Za-z0-9]{0,8}$/;
/** Matches money/worker/src/ledger.ts NAME_ENDING so client and server normalize identical account keys. */
const NAME_ENDING = /[\s([（·•.…*#-]+x*(\d{4})[)\]）]*$/i;

const WIRE_KINDS: Readonly<Record<string, AccountKind>> = {
  checking: AccountKind.CHECKING,
  savings: AccountKind.SAVINGS,
  credit: AccountKind.CREDIT,
  cd: AccountKind.CD,
  investment: AccountKind.INVESTMENT,
  hsa: AccountKind.HSA,
  stock_plan: AccountKind.STOCK_PLAN,
  retirement_401k: AccountKind.RETIREMENT_401K,
  roth_ira: AccountKind.ROTH_IRA,
  loan: AccountKind.LOAN,
  other: AccountKind.OTHER,
};

export const ACCOUNT_KIND_LABELS: Readonly<Partial<Record<AccountKind, string>>> = {
  [AccountKind.CHECKING]: '活期',
  [AccountKind.SAVINGS]: '储蓄',
  [AccountKind.CREDIT]: '信用卡（负债）',
  [AccountKind.CD]: '定存 CD',
  [AccountKind.INVESTMENT]: '投资',
  [AccountKind.HSA]: 'HSA',
  [AccountKind.STOCK_PLAN]: '股票计划',
  [AccountKind.RETIREMENT_401K]: '401(k)',
  [AccountKind.ROTH_IRA]: 'Roth IRA',
  [AccountKind.LOAN]: '贷款（负债）',
  [AccountKind.OTHER]: '其他',
};

export function accountKindLabel(kind: AccountKind): string {
  return ACCOUNT_KIND_LABELS[kind] ?? '其他';
}

export function isLiabilityKind(kind: AccountKind): boolean {
  return kind === AccountKind.CREDIT || kind === AccountKind.LOAN;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDay(day: string): boolean {
  if (!/^20\d\d-\d\d-\d\d$/.test(day)) return false;
  const ms = Date.parse(`${day}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}

function daySpan(startDay: string, endDay: string): number {
  return Math.round((Date.parse(`${endDay}T00:00:00Z`) - Date.parse(`${startDay}T00:00:00Z`)) / DAY_MS) + 1;
}

function normalizeAccount(
  rawAccount: string,
  rawEnding: string,
): { readonly account: string; readonly ending: string } {
  const cleaned = rawAccount.replace(/[\s\uFFFD]+/gu, ' ').trim();
  const match = NAME_ENDING.exec(cleaned);
  const trailing = match?.[1] ?? '';
  const stripped = cleaned.slice(0, match?.index).trim();
  if (trailing === '' || stripped === '' || (rawEnding !== '' && rawEnding !== trailing)) {
    return { account: cleaned, ending: rawEnding };
  }
  return { account: stripped, ending: trailing };
}

function parseBalanceCents(value: unknown, rowNumber: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new BalanceImportError(`第 ${String(rowNumber)} 条：balance 必须是有限数字`);
  }
  const scaled = value * 100;
  const rounded = Math.round(scaled);
  if (Math.abs(scaled - rounded) >= 1e-5) {
    throw new BalanceImportError(`第 ${String(rowNumber)} 条：balance 最多保留两位小数`);
  }
  if (Math.abs(rounded) > INT32_MAX) {
    throw new BalanceImportError(`第 ${String(rowNumber)} 条：balance 超出可存储范围`);
  }
  return rounded === 0 ? 0 : rounded;
}

function parseRow(raw: unknown, rowNumber: number, startDay: string, endDay: string): BalanceEntryInit {
  if (!isRecord(raw)) throw new BalanceImportError(`第 ${String(rowNumber)} 条：必须是 JSON 对象`);
  const day = raw['date'];
  if (typeof day !== 'string' || !isDay(day)) {
    throw new BalanceImportError(`第 ${String(rowNumber)} 条：date 必须是合法日期（YYYY-MM-DD）`);
  }
  if (day < startDay || day > endDay) {
    throw new BalanceImportError(`第 ${String(rowNumber)} 条：date 不在 start_day 到 end_day 范围内`);
  }
  const rawAccount = raw['account'];
  if (typeof rawAccount !== 'string') {
    throw new BalanceImportError(`第 ${String(rowNumber)} 条：account 必须是字符串（允许空字符串）`);
  }
  const rawMask = raw['account_mask'];
  if (rawMask !== undefined && (typeof rawMask !== 'string' || !ENDING.test(rawMask))) {
    throw new BalanceImportError(`第 ${String(rowNumber)} 条：account_mask 必须是至多 8 位字母或数字，或省略`);
  }
  const normalized = normalizeAccount(rawAccount, rawMask ?? '');
  if (normalized.account.length > LABEL_MAX) {
    throw new BalanceImportError(`第 ${String(rowNumber)} 条：account 长度超过 ${String(LABEL_MAX)} 个字符`);
  }
  const rawKind = raw['kind'];
  const kind = typeof rawKind === 'string' && Object.hasOwn(WIRE_KINDS, rawKind) ? WIRE_KINDS[rawKind] : undefined;
  if (kind === undefined) {
    throw new BalanceImportError(`第 ${String(rowNumber)} 条：不支持的账户类型（kind）`);
  }
  const balanceCents = parseBalanceCents(raw['balance'], rowNumber);
  return {
    day,
    account: normalized.account,
    accountEnding: normalized.ending,
    kind,
    balanceCents,
  };
}

function validateHeader(parsed: unknown): {
  readonly startDay: string;
  readonly endDay: string;
  readonly rows: readonly unknown[];
} {
  if (!isRecord(parsed)) throw new BalanceImportError('文件内容必须是 JSON 对象');
  if (parsed['format'] !== 'ledger-balances') {
    throw new BalanceImportError('format 必须为 "ledger-balances"');
  }
  if (parsed['version'] !== 1) throw new BalanceImportError('version 必须为整数 1');
  const startDay = parsed['start_day'];
  const endDay = parsed['end_day'];
  if (typeof startDay !== 'string' || typeof endDay !== 'string' || !isDay(startDay) || !isDay(endDay)) {
    throw new BalanceImportError('start_day 和 end_day 必须是合法日期（YYYY-MM-DD）');
  }
  if (startDay > endDay) throw new BalanceImportError('start_day 不能晚于 end_day');
  if (daySpan(startDay, endDay) > BALANCE_IMPORT_MAX_DAYS) {
    throw new BalanceImportError(`日期跨度不能超过 ${String(BALANCE_IMPORT_MAX_DAYS)} 天`);
  }
  const rows = parsed['balances'];
  if (!Array.isArray(rows)) throw new BalanceImportError('balances 必须是数组');
  if (rows.length === 0) throw new BalanceImportError('balances 里没有任何余额记录');
  if (rows.length > BALANCE_IMPORT_MAX_ROWS) {
    throw new BalanceImportError(`一次最多导入 ${BALANCE_IMPORT_MAX_ROWS.toLocaleString('en-US')} 条记录`);
  }
  return { startDay, endDay, rows };
}

/** Parses and validates the entire UTF-8 JSON file upfront; throws BalanceImportError on the first invalid row. */
export function parseBalanceImportJson(text: string): ParsedBalanceFile {
  const clean = text.replace(/^\uFEFF/, '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(clean);
  } catch {
    throw new BalanceImportError('文件不是合法的 UTF-8 JSON');
  }
  const { startDay, endDay, rows } = validateHeader(parsed);
  const entries: BalanceEntryInit[] = [];
  const seen = new Map<string, number>();
  for (let index = 0; index < rows.length; index++) {
    const rowNumber = index + 1;
    const entry = parseRow(rows[index], rowNumber, startDay, endDay);
    const key = `${entry.day ?? ''}\0${entry.account ?? ''}\0${entry.accountEnding ?? ''}\0${String(entry.kind ?? 0)}`;
    const first = seen.get(key);
    if (first !== undefined) {
      throw new BalanceImportError(
        `第 ${String(rowNumber)} 条：与第 ${String(first)} 条重复（同一天、账户、尾号与类型）`,
      );
    }
    seen.set(key, rowNumber);
    entries.push(entry);
  }
  return { startDay, endDay, entries };
}

/** Splits validated rows into bounded chunks keeping each RPC well within both row and 1 MiB body limits. */
export function chunkBalanceEntries(
  entries: readonly BalanceEntryInit[],
  maxRows = BALANCE_IMPORT_CHUNK_ROWS,
): BalanceChunk[] {
  const chunks: BalanceChunk[] = [];
  let offset = 0;
  while (offset < entries.length) {
    let end = offset;
    let bytes = 256;
    while (end < entries.length && end - offset < maxRows) {
      const entry = entries[end];
      // Conservative UTF-8 wire size estimate per entry (3 bytes per UTF-16 code unit + JSON keys/punctuation).
      const estimate = 120 + (entry?.account?.length ?? 0) * 3 + (entry?.accountEnding?.length ?? 0);
      if (end > offset && bytes + estimate > CHUNK_MAX_BYTES) break;
      bytes += estimate;
      end += 1;
    }
    chunks.push({ rowOffset: offset, entries: entries.slice(offset, end) });
    offset = end;
  }
  return chunks;
}

function metadataOf(error: ApiError): Readonly<Record<string, string>> | null {
  if (!isRecord(error.detail)) return null;
  const entries = Object.entries(error.detail).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  );
  return Object.fromEntries(entries);
}

/** Formats a server staging/preview/commit error safely with 1-based row number when reported (never private data). */
export function balanceImportErrorMessage(error: unknown): string {
  if (error instanceof BalanceImportError) return error.message;
  if (error instanceof ApiError) {
    const metadata = metadataOf(error);
    const row = metadata?.['row'];
    const problem = metadata?.['problem'];
    if (error.reason === 'INVALID_BALANCE_ROW' && row !== undefined) {
      const detail = problem === 'day_outside_range' ? '日期不在导入范围内' : '日期、账户、尾号、类型或金额不合法';
      return `第 ${row} 条：${detail}`;
    }
    if (error.reason === 'DUPLICATE_BALANCE_KEY' && row !== undefined) {
      return `第 ${row} 条：存在重复记录（同一天、账户、尾号与类型）`;
    }
  }
  return errorMessage(error);
}
