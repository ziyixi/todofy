/**
 * Rule 5: which of the owner's accounts a transfer went to or came from, when the ledger has only one side of it.
 * - A row whose other side is in the ledger too needs nothing: savings.ts pairs the two.
 * - A row with one side is matched with the balance change it made in an account that has no row for it. Only bank
 *   accounts send transfers: never a card or a loan, a categorised purchase or the payment of a bill. A 401(k) is paid
 *   by the employer and a stock plan by its vests, so no transfer of the owner's arrives there.
 * - A brokerage account moves with the market every day, so there the change must be far beyond what prices do. A
 *   transfer that names an institution goes to an account there, and one whose name nearly always goes with one account
 *   goes there too.
 * - Accounts without rows may send each other money: a drop and a rise of one amount become a transfer.
 */
import { BILL_PAYMENT, namesSomeone, pairSides, transferName } from '../sides.ts';
import { explainsStep, flowsByAccount, recurringIncomeMerchants } from './row-match.ts';
import {
  accountKey,
  daysBetween,
  deltaId,
  deltasOf,
  groupBalances,
  INCOME,
  LIABILITY_KINDS,
  MARKET_PRICED_KINDS,
  median,
  normalizeMerchant,
  SPENDING,
  steadyBalances,
  TRANSFER,
  type BalanceDelta,
  type BalanceKind,
  type BalancePoint,
  type ClassifiedEntry,
} from './types.ts';

const MAX_BALANCE_GAP_DAYS = 7;
const MIN_TRANSFER_CENTS = 10_000;
/** An uncategorised payment or deposit that may be a transfer is at least this large. */
const MIN_UNNAMED_CENTS = 50_000;
/** The balance may show a transfer some days before the bank dates it, and up to a week later. */
const MIN_MATCH_DAYS = -4;
const MAX_MATCH_DAYS = 8;
const AMOUNT_TOLERANCE_RATIO = 0.02;
const AMOUNT_TOLERANCE_FLOOR = 500;
const MIN_NOISE_SAMPLES = 5;
const ACTIVE_DAY_RATIO = 0.4;
const NOISE_MULTIPLIER = 3;
/** The market's part of a change on the day a transfer arrives, */
const NOISE_IN_AMOUNT = 4;
/** and the most it may be of the balance when the transfer names the account's institution, */
const NAMED_MOVE = 0.05;
/** but never more than this share of the amount: a small transfer would fit any day. */
const MAX_AMOUNT_SHARE = 0.25;
/** In an account that moves with the market a smaller transfer than this many usual moves cannot be told apart. */
const CLEAR_NOISE_MULTIPLIER = 5;
const LASTING_DAYS = 7;
/** Transfers of one name on neighbouring days may arrive as one. */
const MAX_BATCH = 3;
/** A change this many times what stays of it was shown twice at first. */
const TWICE_LEAST = 1.5;
/** An account that has at most this share left was moved whole. */
const MOST_LEFT = 0.05;
/** A name stands for one account when this many of its transfers, and this share of them, went there. */
const DOMINANT_ROWS = 3;
const DOMINANT_SHARE = 0.8;

const RETIREMENT_KINDS = new Set<BalanceKind>(['retirement_401k', 'roth_ira']);
const SAVINGS_KINDS = new Set<BalanceKind>([
  'savings',
  'cd',
  'investment',
  'hsa',
  'stock_plan',
  'retirement_401k',
  'roth_ira',
]);
const KNOWN_INCOME_WORDS =
  /\b(?:payroll|salary|paycheck|direct\s*dep(?:osit)?|bonus|tax|irs|dividend|interest|reimburs\w*|employer|refund)\b|工资|薪资|奖金|退税|分红|利息|报销/i;
/** Words of account names that say what an account is, not whose. */
const GENERIC_WORDS = new Set(
  'account accounts individual brokerage investment investments savings checking credit managed traditional health plan example total cash high yield rewards'.split(
    ' ',
  ),
);

interface AccountNoise {
  readonly absPerDay: number;
  readonly pctPerDay: number;
}

interface Series {
  readonly key: string;
  readonly name: string;
  readonly account: string;
  readonly kind: BalanceKind;
  readonly points: readonly BalancePoint[];
  readonly noise: AccountNoise;
}

interface Step extends BalanceDelta {
  readonly series: Series;
  /** The move of an ordinary day over as many days as this one took. */
  readonly noiseCents: number;
  /** How much of the change is still there some days later. */
  readonly lastingCents: number;
}

function percentile(values: readonly number[], ratio: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * ratio));
  return sorted[index] ?? 0;
}

/** Measures an account's typical daily balance fluctuation from short consecutive intervals (1-3 days). */
function accountNoise(clean: readonly BalancePoint[]): AccountNoise {
  const moves: { readonly abs: number; readonly pct: number }[] = [];
  for (let index = 1; index < clean.length; index++) {
    const prev = clean[index - 1];
    const curr = clean[index];
    if (prev === undefined || curr === undefined) continue;
    const gap = daysBetween(prev.day, curr.day);
    if (gap <= 0 || gap > 3) continue;
    const abs = Math.abs(curr.balanceCents - prev.balanceCents) / Math.sqrt(gap);
    moves.push({ abs, pct: prev.balanceCents > 0 ? abs / prev.balanceCents : 0 });
  }
  if (moves.length < MIN_NOISE_SAMPLES) return { absPerDay: 0, pctPerDay: 0 };
  const active = moves.filter(({ abs }) => abs > 0);
  if (active.length / moves.length >= ACTIVE_DAY_RATIO)
    return { absPerDay: median(active.map(({ abs }) => abs)), pctPerDay: median(active.map(({ pct }) => pct)) };
  return {
    absPerDay: percentile(
      moves.map(({ abs }) => abs),
      0.75,
    ),
    pctPerDay: percentile(
      moves.map(({ pct }) => pct),
      0.75,
    ),
  };
}

function savingsKindOf(kind: BalanceKind): 'investment' | 'retirement' | 'savings' | undefined {
  if (RETIREMENT_KINDS.has(kind)) return 'retirement';
  if (kind === 'investment' || kind === 'stock_plan' || kind === 'hsa') return 'investment';
  if (kind === 'savings' || kind === 'cd') return 'savings';
  return undefined;
}

function seriesOf(
  balances: readonly BalancePoint[],
  displayName: (account: string, ending: string) => string,
): Series[] {
  return [...groupBalances(balances).values()].flatMap((raw) => {
    const points = steadyBalances(raw);
    const latest = points.at(-1);
    if (latest === undefined || LIABILITY_KINDS.has(latest.kind)) return [];
    return [
      {
        key: accountKey(latest.account, latest.accountEnding),
        name: displayName(latest.account, latest.accountEnding),
        account: latest.account,
        kind: latest.kind,
        points,
        noise: accountNoise(points),
      },
    ];
  });
}

/** The changes of an account beyond its ordinary ones. */
function stepsOf(series: Series): Step[] {
  const { points, name, noise, kind } = series;
  return deltasOf(points, name, MAX_BALANCE_GAP_DAYS).flatMap((delta) => {
    const byPrice = MARKET_PRICED_KINDS.has(kind) && delta.prevCents > 0;
    const perDay = byPrice ? delta.prevCents * noise.pctPerDay : noise.absPerDay;
    const noiseCents = perDay * Math.sqrt(delta.gapDays);
    const least = Math.max(MIN_TRANSFER_CENTS, noiseCents * NOISE_MULTIPLIER);
    if (Math.abs(delta.deltaCents) < least) return [];
    const later = points.findLast(({ day }) => day >= delta.toDay && daysBetween(delta.toDay, day) <= LASTING_DAYS);
    return [{ ...delta, series, noiseCents, lastingCents: (later?.balanceCents ?? delta.currCents) - delta.prevCents }];
  });
}

/** How far two amounts that are the same money may be apart. */
function roundingOf(cents: number): number {
  return Math.max(AMOUNT_TOLERANCE_FLOOR, Math.abs(cents) * AMOUNT_TOLERANCE_RATIO);
}

/** How far a change may be from the amount that caused it. */
function toleranceOf(step: Step, cents: number, named = false): number {
  const amount = Math.abs(cents);
  const rounding = roundingOf(cents);
  if (!MARKET_PRICED_KINDS.has(step.kind)) return rounding;
  const market = Math.max(step.noiseCents * NOISE_IN_AMOUNT, named ? step.prevCents * NAMED_MOVE : 0);
  return Math.max(rounding, Math.min(market, amount * MAX_AMOUNT_SHARE));
}

function pairEntries(entries: readonly ClassifiedEntry[]): [ClassifiedEntry, ClassifiedEntry][] {
  return pairSides(entries, ({ day, merchant, amountCents, account, accountEnding }) => ({
    day,
    merchant,
    cents: amountCents,
    account: accountKey(account, accountEnding),
  }));
}

/** The transfers both sides of which the ledger has. */
function twoSided(entries: readonly ClassifiedEntry[]): [ClassifiedEntry, ClassifiedEntry][] {
  return pairEntries(entries.filter((entry) => !entry.excluded && entry.skipMove !== true && entry.kind === TRANSFER));
}

/** Whether a row may be one side of a transfer between the owner's accounts. */
function mayBeSide(entry: ClassifiedEntry, kinds: ReadonlyMap<string, BalanceKind>): boolean {
  if (entry.excluded || entry.synthetic === true || entry.sourceKind !== undefined) return false;
  const kind = kinds.get(accountKey(entry.account, entry.accountEnding));
  if (kind !== undefined && LIABILITY_KINDS.has(kind)) return false;
  if (BILL_PAYMENT.test(entry.merchant)) return false;
  if (entry.kind === TRANSFER) return Math.abs(entry.amountCents) >= MIN_TRANSFER_CENTS;
  if (entry.category !== '' || Math.abs(entry.amountCents) < MIN_UNNAMED_CENTS) return false;
  if (entry.kind === SPENDING) return entry.amountCents > 0;
  return entry.kind === INCOME && entry.amountCents < 0 && !KNOWN_INCOME_WORDS.test(entry.merchant);
}

/** Calls both sides of an own transfer one, where the source calls a side income or spending without a category. */
function relabelSides(
  entries: readonly ClassifiedEntry[],
  kinds: ReadonlyMap<string, BalanceKind>,
  recurring: ReadonlySet<string>,
): ClassifiedEntry[] {
  const paired = new Set(twoSided(entries).flat());
  const open = entries.filter(
    (entry) =>
      !paired.has(entry) &&
      mayBeSide(entry, kinds) &&
      Math.abs(entry.amountCents) >= MIN_UNNAMED_CENTS &&
      !(entry.kind === INCOME && recurring.has(normalizeMerchant(entry.merchant))),
  );
  const sides = new Set(pairEntries(open).flat());
  return entries.map((entry) =>
    sides.has(entry) && entry.kind !== TRANSFER ? { ...entry, kind: TRANSFER, rule: 'balance-transfers' } : entry,
  );
}

function namesInstitution(merchant: string, account: string): boolean {
  const words = normalizeMerchant(merchant).split(' ');
  return normalizeMerchant(account)
    .split(' ')
    .some((word) => word.length >= 4 && !GENERIC_WORDS.has(word) && words.includes(word));
}

/** Whether money of the owner's may arrive in (or leave) an account of this kind by a transfer. */
function takesTransfer(kind: BalanceKind, arriving: boolean): boolean {
  if (kind === 'retirement_401k') return false;
  return kind !== 'stock_plan' || !arriving;
}

/** One transfer, or two or three of one name that the other account shows as one change. */
interface Batch {
  readonly indexes: readonly number[];
  readonly from: string;
  readonly name: string;
  readonly merchant: string;
  readonly firstDay: string;
  readonly lastDay: string;
  readonly cents: number;
  /** Whether the source calls it a transfer. */
  readonly named: boolean;
}

interface Fit {
  readonly batch: Batch;
  readonly step: Step;
  readonly score: number;
}

type Rows = ReadonlyMap<number, ClassifiedEntry>;

function batchesOf(rows: Rows): Batch[] {
  const batches: Batch[] = [];
  let open: Batch[] = [];
  for (const [index, entry] of [...rows].sort(([, a], [, b]) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))) {
    const single: Batch = {
      indexes: [index],
      from: accountKey(entry.account, entry.accountEnding),
      name: transferName(entry.merchant),
      merchant: entry.merchant,
      firstDay: entry.day,
      lastDay: entry.day,
      cents: entry.amountCents,
      named: entry.kind === TRANSFER,
    };
    open = open.filter(({ lastDay }) => daysBetween(lastDay, entry.day) <= 1);
    const joined = open
      .filter((batch) => batch.indexes.length < MAX_BATCH && batch.from === single.from && batch.name === single.name)
      .filter((batch) => batch.named === single.named)
      .filter((batch) => Math.sign(batch.cents) === Math.sign(single.cents))
      .map((batch) => ({
        ...batch,
        indexes: [...batch.indexes, index],
        lastDay: entry.day,
        cents: batch.cents + entry.amountCents,
      }));
    open.push(single, ...joined);
    batches.push(single, ...joined);
  }
  return batches;
}

/** How well a balance change fits a transfer: the smaller the better, null for not at all. */
function scoreOf(batch: Batch, step: Step): number | null {
  const amount = Math.abs(batch.cents);
  if (step.key === batch.from || !takesTransfer(step.kind, batch.cents > 0)) return null;
  if (daysBetween(batch.lastDay, step.toDay) < MIN_MATCH_DAYS || amount < step.noiseCents * CLEAR_NOISE_MULTIPLIER)
    return null;
  const offset = daysBetween(batch.firstDay, step.toDay);
  if (offset > MAX_MATCH_DAYS || step.lastingCents / batch.cents < 0.5) return null;
  const named = namesInstitution(batch.merchant, step.account);
  // The market makes any amount some day: only a transfer, or the name of the place, speaks for one that is not exact.
  const tolerance = batch.named || named ? toleranceOf(step, batch.cents, named) : roundingOf(batch.cents);
  const score = Math.abs(offset) / 20 + batch.indexes.length / 4;
  const diff = Math.abs(step.deltaCents - batch.cents);
  if (diff <= tolerance) return score + diff / tolerance;
  // Some accounts show an arrival twice for a few days: then only what stays is the transfer.
  const settled = Math.abs(step.lastingCents - batch.cents);
  const twice = Math.abs(step.deltaCents) >= Math.abs(step.lastingCents) * TWICE_LEAST;
  return twice && settled <= tolerance ? score + 1 + settled / tolerance : null;
}

/** For each name, how many of its transfers went to which account. */
type Votes = Map<string, Map<string, number>>;

function vote(votes: Votes, name: string, key: string): void {
  const own = votes.get(name) ?? new Map<string, number>();
  own.set(key, (own.get(key) ?? 0) + 1);
  votes.set(name, own);
}

/** The account that nearly all transfers of one name go to; `others` more of that name went somewhere unknown. */
function dominantKey(votes: Votes, name: string, others = 0): string | undefined {
  const own = [...(votes.get(name) ?? [])].sort((a, b) => b[1] - a[1]);
  const sum = own.reduce((total, [, count]) => total + count, others);
  const [first] = own;
  return first !== undefined && first[1] >= DOMINANT_ROWS && first[1] / sum >= DOMINANT_SHARE ? first[0] : undefined;
}

/** Every balance change that a transfer may have made. */
function fitsOf(rows: Rows, steps: readonly Step[], pairedVotes: Votes): Fit[] {
  const lonely = new Map<string, number>();
  for (const { merchant } of rows.values())
    lonely.set(transferName(merchant), (lonely.get(transferName(merchant)) ?? 0) + 1);
  const fits = batchesOf(rows).flatMap((batch) => {
    const known = dominantKey(pairedVotes, batch.name, lonely.get(batch.name));
    const own = steps.flatMap((step): Fit[] => {
      const score = scoreOf(batch, step);
      return score === null ? [] : [{ batch, step, score }];
    });
    const usual = own.filter(({ step }) => step.key === known);
    if (known === undefined) return own;
    if (usual.length > 0 || namesSomeone(batch.merchant)) return usual;
    // A name like "Online Transfer" stands for no account for good: an exact amount says where this one went.
    return own.filter(({ step }) => Math.abs(step.deltaCents - batch.cents) <= roundingOf(batch.cents));
  });
  // A transfer that names an institution goes to an account there.
  const accounts = [...new Set(steps.map(({ account }) => account))];
  return fits.filter(
    ({ batch, step }) =>
      !MARKET_PRICED_KINDS.has(step.kind) ||
      namesInstitution(batch.merchant, step.account) ||
      !accounts.some((account) => namesInstitution(batch.merchant, account)),
  );
}

interface Placement {
  readonly name: string;
  readonly kind: BalanceKind;
}

function placeRow(entry: ClassifiedEntry, other: Placement, ownKind: BalanceKind | undefined): ClassifiedEntry {
  const leaves = entry.amountCents > 0;
  const keeps = SAVINGS_KINDS.has(other.kind);
  const between = !keeps && (ownKind === undefined || !SAVINGS_KINDS.has(ownKind));
  const savingsKind = leaves ? savingsKindOf(other.kind) : undefined;
  return {
    ...entry,
    kind: TRANSFER,
    ...(keeps ? { place: other.name } : {}),
    ...(savingsKind === undefined ? {} : { savingsKind }),
    ...(between ? { skipMove: true } : {}),
    rule: 'balance-transfers',
  };
}

function isOpenOn({ points }: Series, day: string): boolean {
  return points.some((point) => Math.abs(daysBetween(day, point.day)) <= MAX_MATCH_DAYS);
}

/** The accounts that the two-sided transfers of each name go between. */
function votesOf(pairs: readonly (readonly [ClassifiedEntry, ClassifiedEntry])[]): Votes {
  const votes: Votes = new Map();
  for (const [out, into] of pairs) {
    vote(votes, transferName(out.merchant), accountKey(into.account, into.accountEnding));
    vote(votes, transferName(into.merchant), accountKey(out.account, out.accountEnding));
  }
  return votes;
}

interface OneSided {
  readonly steps: readonly Step[];
  readonly kinds: ReadonlyMap<string, BalanceKind>;
  readonly recurring: ReadonlySet<string>;
}

/** Gives every one-sided row the account it can be matched with, and marks that account's change as explained. */
function placeOneSided(
  entries: readonly ClassifiedEntry[],
  { steps, kinds, recurring }: OneSided,
  explained: Set<string>,
): ClassifiedEntry[] {
  const pairs = twoSided(entries);
  const paired = new Set(pairs.flat());
  // What comes in month after month under one name is pay, whatever an account did on the same day.
  const isPay = ({ kind, merchant }: ClassifiedEntry): boolean =>
    kind === INCOME && recurring.has(normalizeMerchant(merchant));
  const rows = new Map(
    [...entries.entries()].filter(([, entry]) => !paired.has(entry) && !isPay(entry) && mayBeSide(entry, kinds)),
  );
  const placed = new Map<number, Series>();
  const votes: Votes = new Map();
  const open = steps.filter((step) => !explained.has(deltaId(step)));
  for (const { batch, step } of fitsOf(rows, open, votesOf(pairs)).sort((a, b) => a.score - b.score)) {
    if (explained.has(deltaId(step)) || batch.indexes.some((index) => placed.has(index))) continue;
    explained.add(deltaId(step));
    vote(votes, batch.name, step.key);
    for (const index of batch.indexes) placed.set(index, step.series);
  }
  const byKey = new Map(steps.map(({ key, series }) => [key, series]));
  const accounts = [...new Set([...byKey.values()].map(({ account }) => account))];
  const namesOther = (merchant: string, own: string): boolean =>
    !namesInstitution(merchant, own) && accounts.some((account) => namesInstitution(merchant, account));
  for (const [index, entry] of rows) {
    const series = byKey.get(dominantKey(votes, transferName(entry.merchant)) ?? '');
    if (placed.has(index) || series === undefined || entry.kind !== TRANSFER || !isOpenOn(series, entry.day)) continue;
    if (namesOther(entry.merchant, series.account)) continue;
    placed.set(index, series);
  }
  return entries.map((entry, index) => {
    const series = placed.get(index);
    const ownKind = kinds.get(accountKey(entry.account, entry.accountEnding));
    return series === undefined ? entry : placeRow(entry, series, ownKind);
  });
}

function wasEmptied({ prevCents, currCents }: Step): boolean {
  return currCents <= prevCents * MOST_LEFT;
}

/** Whether a drop and a rise may be one transfer between accounts without rows. */
function mayPair(drop: Step, rise: Step): boolean {
  if (drop.key === rise.key || rise.kind === 'stock_plan') return false;
  // A 401(k) moves only to and from other retirement money, and whole: a change of employers, or a rollover.
  if (rise.kind === 'retirement_401k')
    return wasEmptied(drop) && (RETIREMENT_KINDS.has(drop.kind) || drop.kind === 'investment');
  if (drop.kind === 'retirement_401k') return RETIREMENT_KINDS.has(rise.kind) || rise.kind === 'investment';
  return true;
}

function pairSteps(drops: readonly Step[], rises: readonly Step[]): [Step, Step][] {
  const candidates = drops.flatMap((drop) =>
    rises.flatMap((rise) => {
      const offset = daysBetween(drop.toDay, rise.toDay);
      if (!mayPair(drop, rise) || offset < MIN_MATCH_DAYS || offset > MAX_MATCH_DAYS) return [];
      const [out, into] = [-drop.deltaCents, rise.deltaCents];
      const diff = Math.abs(out - into);
      // Between two accounts that the market moves, one falls and the other rises every day.
      const byMarket = MARKET_PRICED_KINDS.has(drop.kind) && MARKET_PRICED_KINDS.has(rise.kind);
      if (diff > (byMarket && !wasEmptied(drop) ? AMOUNT_TOLERANCE_FLOOR : roundingOf(Math.max(out, into)))) return [];
      return [{ drop, rise, score: diff * 10 + Math.abs(offset) }];
    }),
  );
  candidates.sort((a, b) => a.score - b.score);
  const used = new Set<string>();
  const pairs: [Step, Step][] = [];
  for (const { drop, rise } of candidates) {
    if (used.has(deltaId(drop)) || used.has(deltaId(rise))) continue;
    used.add(deltaId(drop));
    used.add(deltaId(rise));
    pairs.push([drop, rise]);
  }
  return pairs;
}

/** The rows of a transfer that only the two balances show. */
function transferRows(drop: Step, rise: Step): ClassifiedEntry[] {
  const [fromSavings, intoSavings] = [SAVINGS_KINDS.has(drop.kind), SAVINGS_KINDS.has(rise.kind)];
  if (!fromSavings && !intoSavings) return [];
  const amount = Math.round((-drop.deltaCents + rise.deltaCents) / 2);
  const savingsKind = savingsKindOf(rise.kind);
  const common = {
    day: drop.toDay,
    kind: TRANSFER,
    category: '',
    parentCategory: '',
    excluded: false,
    estimated: true,
    synthetic: true,
    rule: 'balance-transfers',
  } as const;
  const out: ClassifiedEntry = {
    ...common,
    merchant: `转到${rise.displayName}`,
    amountCents: amount,
    account: drop.account,
    accountEnding: drop.accountEnding,
    ...(fromSavings ? {} : { place: rise.displayName }),
    ...(savingsKind === undefined ? {} : { savingsKind }),
  };
  const into: ClassifiedEntry = {
    ...common,
    merchant: `转自${drop.displayName}`,
    amountCents: -amount,
    account: rise.account,
    accountEnding: rise.accountEnding,
    ...(intoSavings ? {} : { place: drop.displayName }),
    ...(savingsKind === undefined ? {} : { savingsKind }),
  };
  if (fromSavings && intoSavings) return [out, into];
  return intoSavings ? [out] : [into];
}

export interface BalanceTransferResult {
  readonly entries: readonly ClassifiedEntry[];
  readonly explainedDeltas: ReadonlySet<string>;
}

/** Finds the other account of transfers that the ledger has one side of, or none. */
export function inferBalanceTransfers(
  source: readonly ClassifiedEntry[],
  balances: readonly BalancePoint[],
  displayName: (account: string, ending: string) => string,
  alreadyExplained: ReadonlySet<string> = new Set(),
): BalanceTransferResult {
  const all = seriesOf(balances, displayName);
  const kinds = new Map(balances.map((point) => [accountKey(point.account, point.accountEnding), point.kind]));
  const recurring = recurringIncomeMerchants(source);
  const entries = relabelSides(source, kinds, recurring);
  const explained = new Set<string>(alreadyExplained);
  const flows = flowsByAccount(entries);
  const steps = all.flatMap(stepsOf).filter((step) => !explained.has(deltaId(step)));
  for (const step of steps) {
    const own = flows.get(step.key);
    if (own !== undefined && explainsStep(own, step, step.deltaCents, toleranceOf(step, step.deltaCents)))
      explained.add(deltaId(step));
  }

  const placed = placeOneSided(entries, { steps, kinds, recurring }, explained);
  const open = steps.filter((step) => !explained.has(deltaId(step)));
  const added: ClassifiedEntry[] = [];
  for (const [drop, rise] of pairSteps(
    open.filter(({ deltaCents }) => deltaCents < 0),
    open.filter(({ deltaCents }) => deltaCents > 0),
  )) {
    explained.add(deltaId(drop));
    explained.add(deltaId(rise));
    added.push(...transferRows(drop, rise));
  }
  return { entries: [...placed, ...added], explainedDeltas: explained };
}
