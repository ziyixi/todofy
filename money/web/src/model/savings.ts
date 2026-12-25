/**
 * Where the savings went. The bank data mostly shows one side of a transfer, without its other account, so a transfer's
 * destination is recognised: by its other side when the ledger has it, by its name otherwise. A card payment is no
 * saving: the card's purchases already count as spending. What moves between the owner's everyday accounts and cards is
 * none either, and a savings account counts by its net change, its interest and its fees included.
 */
import type { BalanceKind, Row } from './book.ts';
import { addDays } from './months.ts';

/** A row that changed what an account keeps: positive into `place`, negative back out of it. */
export interface Move {
  readonly row: Row;
  readonly place: string;
  readonly cents: number;
  readonly estimated?: boolean;
  readonly savingsKind?: 'investment' | 'retirement' | 'savings';
}

/** An account that pays for fewer things than this keeps money, it does not spend it, */
const EVERYDAY_PAYMENTS = 3;
/** nor does one with less than this share of payments among its rows: a savings account has a fee now and then. */
const EVERYDAY_SHARE = 0.25;
/** The two sides of a transfer are dated at most this many days apart. */
const SIDES_APART = 5;

const CARD_PAYMENT =
  /\b(?:auto-?pay|payment|pymt|epay|e-payment|crd|credit card|card(?:member)? (?:serv|pay)|thank you|american express ach)\b|信用卡|还款/i;
const CARD_NAME = /\bcard\b|信用卡/i;

/** The words around the name of the other account: how it moved, its reference, the account's last digits. */
const TRANSFER_WORDS =
  /\b(?:online|internet|mobile|web|ach|wire|instant|scheduled|recurring|automatic|auto|transfers?|xfer|trnsfr|tfr|deposits?|withdrawals?|contributions?|buy|purchases?|sent|to|from|id|ref|ppd|ccd|des|indn|co|llc|inc|svc|moneyline)\b|转账|转到|转入|转出|转回|存入|存到|取回|取出|从/gi;
const REFERENCE = /[#*:]|\b[a-z]*\d[\w-]*\b/gi;

export const UNNAMED = '其他账户';

/** An account of the ledger: what the page calls it, and what its bank does. */
export type Account = Pick<Row, 'account' | 'bank'>;

/** The account of `accounts` a transfer names: by its last digits, which are one account's, or by its name. */
function knownPlace(merchant: string, accounts: readonly Account[]): string | null {
  const numbers: readonly string[] = merchant.match(/\d+/g) ?? [];
  const [ended, ...others] = accounts.filter(({ bank }) => bank.ending !== '' && numbers.includes(bank.ending));
  if (ended !== undefined && others.length === 0) return ended.account;
  const text = merchant.toLowerCase();
  const named = accounts.filter(({ bank }) => bank.name !== '' && text.includes(bank.name.toLowerCase()));
  const longest = named.sort((a, b) => b.bank.name.length - a.bank.name.length)[0];
  if (longest === undefined) return null;
  // Several accounts have this name and nothing says which one it is: the name alone.
  const shared = named.filter(({ bank }) => bank.name === longest.bank.name).length > 1;
  return shared ? longest.bank.name : longest.account;
}

/** The other account's name as a transfer writes it, or the account of `accounts` it names. */
export function placeName(merchant: string, accounts: readonly Account[] = []): string {
  const known = knownPlace(merchant, accounts);
  if (known !== null) return known;
  const name = merchant.replace(REFERENCE, ' ').replace(TRANSFER_WORDS, ' ').replace(/\s+/g, ' ').trim();
  return name.replace(/^[-–/.,\s]+|[-–/.,\s]+$/g, '') || UNNAMED;
}

type Use = 'daily' | 'card' | 'loan' | 'savings';

/** What the ledger shows of one account, in numbers of rows. */
interface Habits {
  readonly name: string;
  rows: number;
  spending: number;
  income: number;
  /** Transfers that arrived, but for the card payments among them. */
  arrived: number;
  /** Card payments it got, as the card, and made, as the account that pays it. */
  cardPaid: number;
  paysCard: number;
}

function habitsOf(rows: readonly Row[], sides: ReadonlyMap<Row, Row>): Map<string, Habits> {
  const all = new Map<string, Habits>();
  const from = new Map([...sides].map(([out, into]) => [into, out]));
  for (const row of rows) {
    const none = { name: row.bank.name, rows: 0, spending: 0, income: 0, arrived: 0, cardPaid: 0, paysCard: 0 };
    const own = all.get(row.account) ?? none;
    all.set(row.account, own);
    own.rows++;
    if (row.kind !== 'transfer') {
      own[row.kind]++;
      continue;
    }
    const other = sides.get(row) ?? from.get(row);
    const pays = CARD_PAYMENT.test(row.merchant) || (other !== undefined && CARD_PAYMENT.test(other.merchant));
    if (row.cents < 0) own[pays ? 'cardPaid' : 'arrived']++;
    else if (pays) own.paysCard++;
  }
  return all;
}

function useOf({ name, rows, spending, income, arrived, cardPaid, paysCard }: Habits): Use {
  if (CARD_NAME.test(name)) return 'card';
  // A card is paid off more often than it pays another one or is paid into: any transfer may have "payment" in its name.
  if (cardPaid > paysCard && (income === 0 || (spending > 0 && cardPaid >= income))) return 'card';
  if (paysCard > 0) return 'daily';
  if (income === 0 && spending > arrived) return 'card';
  return spending >= EVERYDAY_PAYMENTS && spending >= rows * EVERYDAY_SHARE ? 'daily' : 'savings';
}

function useFromKind(kind: BalanceKind): Use | null {
  switch (kind) {
    case 'checking':
      return 'daily';
    case 'credit':
      return 'card';
    case 'loan':
      return 'loan';
    case 'other':
      return null;
    case 'savings':
    case 'cd':
    case 'investment':
    case 'hsa':
    case 'stock_plan':
    case 'retirement_401k':
    case 'roth_ira':
      return 'savings';
  }
}

/** What each account is for, by declared balance kind first, then by its name and ledger habits. */
export function accountUses(
  rows: readonly Row[],
  sides = otherSides(rows),
  accountKinds?: ReadonlyMap<string, BalanceKind>,
): Map<string, Use> {
  return new Map(
    [...habitsOf(rows, sides)].map(([account, habits]) => {
      const declared = accountKinds?.get(account);
      const fromKind = declared === undefined ? null : useFromKind(declared);
      return [account, fromKind ?? useOf(habits)];
    }),
  );
}

/** The arriving side of each transfer that has one in the ledger, by the leaving side. */
function otherSides(rows: readonly Row[]): Map<Row, Row> {
  const transfers = rows.filter((row) => row.kind === 'transfer');
  const arriving = new Map<number, Row[]>();
  for (const row of transfers) {
    if (row.cents < 0) arriving.set(-row.cents, [...(arriving.get(-row.cents) ?? []), row]);
  }
  const sides = new Map<Row, Row>();
  for (const row of transfers.filter((each) => each.cents > 0)) {
    const waiting = arriving.get(row.cents) ?? [];
    const near = waiting.findIndex(
      (other) =>
        other.account !== row.account &&
        other.day >= addDays(row.day, -SIDES_APART) &&
        other.day <= addDays(row.day, SIDES_APART),
    );
    const other = near < 0 ? undefined : waiting.splice(near, 1)[0];
    if (other !== undefined) sides.set(row, other);
  }
  return sides;
}

function move(row: Row, place: string, cents: number): Move[] {
  return [
    {
      row,
      place,
      cents,
      ...(row.estimated === true ? { estimated: true } : {}),
      ...(row.savingsKind === undefined ? {} : { savingsKind: row.savingsKind }),
    },
  ];
}

/** A transfer only one side of which the ledger has. */
function lonely(row: Row, use: Use | undefined, accounts: readonly Account[]): Move[] {
  // The side of the savings account itself: it says where the money is.
  if (use === 'savings') return move(row, row.place ?? row.account, -row.cents);
  if (use === 'card' || use === 'loan' || CARD_PAYMENT.test(row.merchant)) return [];
  return move(row, row.place ?? placeName(row.merchant, accounts), row.cents);
}

/** Every row that put savings somewhere or took them back, in the ledger's order. */
export function moves(rows: readonly Row[], accountKinds?: ReadonlyMap<string, BalanceKind>): Move[] {
  const sides = otherSides(rows);
  const uses = accountUses(rows, sides, accountKinds);
  const keeps = [...new Map(rows.map((row) => [row.account, row])).values()].filter(
    ({ account }) => uses.get(account) === 'savings',
  );
  const arrived = new Set(sides.values());
  return rows.flatMap((row) => {
    if (arrived.has(row) || row.skipMove === true) return [];
    // Interest, equity vesting and direct 401(k) deposits stay in their savings/investment/retirement account.
    if (row.kind !== 'transfer')
      return uses.get(row.account) === 'savings' ? move(row, row.place ?? row.account, -row.cents) : [];
    const other = sides.get(row);
    if (other === undefined) return lonely(row, uses.get(row.account), keeps);
    const [out, into] = [uses.get(row.account), uses.get(other.account)];
    // From one savings account to another: both change, the savings do not.
    if (out === 'savings' && into === 'savings')
      return [...move(row, row.account, -row.cents), ...move(row, other.account, row.cents)];
    if (into === 'savings') return move(row, other.account, row.cents);
    if (out === 'savings') return move(row, row.account, -row.cents);
    return [];
  });
}

/** Places whose net moves include at least one balance-estimated deposit. */
export function estimatedPlaces(all: readonly Move[]): Set<string> {
  return new Set(all.filter((item) => item.estimated === true).map((item) => item.place));
}

/** What each place took in over the moves of a range, less what was taken back, the largest first. */
export function placed(all: readonly Move[]): [string, number][] {
  const sums = new Map<string, number>();
  for (const { place, cents } of all) sums.set(place, (sums.get(place) ?? 0) + cents);
  return [...sums].filter(([, cents]) => cents !== 0).sort((a, b) => b[1] - a[1]);
}
