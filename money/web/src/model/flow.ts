/**
 * The flow chart's stops and ribbons: income on the left, what came in, where it was spent or saved, and the parts of
 * that. Both sides are equal by construction: what no transfer explains stayed in the everyday account, or came out of
 * it. What the owner takes out of one account and puts into another never was income: it runs past what came in, straight
 * to the savings, and only what was spent beyond the income comes in with it.
 */
import type { FlowLink, FlowStop } from '@ziyixi/ui-charts';
import {
  colourOf,
  EQUITY_INCOME_NAME,
  EXACT_EQUITY_INCOME_NAME,
  EXACT_RETIREMENT_INCOME_NAME,
  income,
  inRange,
  PLAIN,
  ranked,
  RETIREMENT_INCOME_NAME,
  SAVED,
  spending,
  sumBy,
  total,
  type Book,
  type Row,
} from './book.ts';
import type { MonthRange } from './months.ts';
import { estimatedPlaces, placed, type Move } from './savings.ts';

/** What a stop opens. */
export type Target =
  | { readonly view: 'all' }
  /** One source of income, or the small ones under one name: `of` are the sources that it is about. */
  | { readonly view: 'source'; readonly name: string; readonly of: readonly string[] }
  | { readonly view: 'group'; readonly name: string }
  | { readonly view: 'category'; readonly group: string; readonly name: string }
  | { readonly view: 'account'; readonly name: string }
  | { readonly view: 'saved' }
  | { readonly view: 'place'; readonly name: string };

export interface Graph {
  readonly stops: readonly FlowStop[];
  readonly links: readonly FlowLink[];
  readonly targets: ReadonlyMap<string, Target>;
  readonly estimatedStops: ReadonlySet<string>;
  readonly income: number;
  readonly spending: number;
}

export type Grouping = 'category' | 'account';

export const REST = '其余类别';
const SHOWN_GROUPS = 6;
const SHOWN_SOURCES = 5;
const SHOWN_ACCOUNTS = 6;
const SHOWN_PLACES = 5;
/** So many parts have a name of their own, whatever group they are in: more would not fit one below the other. */
const SHOWN_PARTS = 14;
const SHOWN_OF_ONE = 5;
/** A part smaller than this share of the whole is counted in its group's remainder. */
const SMALLEST_PART = 0.012;
export const OTHER_ACCOUNTS = '其他账户';

/** How many top categories go by their own name: a remainder of only one would hide it for nothing. */
const ownNames = ({ groups }: Book) => (groups.length === SHOWN_GROUPS + 1 ? groups.length : SHOWN_GROUPS);

/** The name a top category is drawn under: its own, or the shared remainder. */
export function shownGroup(book: Book, group: string): string {
  const index = book.groups.findIndex((each) => each.name === group);
  return index >= 0 && index < ownNames(book) ? group : REST;
}

/** The names a range's charts draw, in the book's order, the remainder last. */
export function shownGroups(book: Book): string[] {
  const names = book.groups.slice(0, ownNames(book)).map((group) => group.name);
  return names.length < book.groups.length ? [...names, REST] : names;
}

class Sketch {
  readonly stops: FlowStop[] = [];
  readonly links: FlowLink[] = [];
  readonly targets = new Map<string, Target>();
  readonly estimatedStops = new Set<string>();

  stop(stop: FlowStop, target: Target, estimated = false): void {
    if (this.targets.has(stop.id)) return;
    this.stops.push(stop);
    this.targets.set(stop.id, target);
    if (estimated) this.estimatedStops.add(stop.id);
  }

  link(from: string, to: string, value: number, colour: FlowStop['colour']): void {
    if (value > 0) this.links.push({ from, to, value, colour: colour ?? PLAIN });
  }
}

/** The largest `most` of `sums`, and what the others add up to. */
function largest(sums: readonly [string, number][], most: number, smallest = 0): [[string, number][], number] {
  const shown = sums.filter(([, cents], index) => cents > 0 && index < most && cents >= smallest);
  const rest = sums.filter(([, cents]) => cents > 0).reduce((sum, [, cents]) => sum + cents, 0);
  return [shown, rest - shown.reduce((sum, [, cents]) => sum + cents, 0)];
}

/** So much room the first column has on a narrow page, in letters; a Chinese character takes two. */
const NARROW_LETTERS = 9;

/** The start of a name that is too long for a narrow page, whole words where it has any. */
export function brief(name: string): string {
  const letters = (text: string) => [...text].reduce((sum, letter) => sum + (letter > '\u2e7f' ? 2 : 1), 0);
  if (letters(name) <= NARROW_LETTERS + 1) return name;
  const startOf = (parts: readonly string[], joint: string) => {
    let start = '';
    for (const part of parts) {
      const longer = start === '' ? part : `${start}${joint}${part}`;
      if (letters(longer) > NARROW_LETTERS) break;
      start = longer;
    }
    return start;
  };
  return `${startOf(name.split(' '), ' ') || startOf([...name], '')}…`;
}

function sources(sketch: Sketch, rows: readonly Row[], short: boolean): void {
  const incomeRows = rows.filter((row) => row.kind === 'income');
  const estimatedGroups = new Set(incomeRows.filter((row) => row.estimated === true).map((row) => row.group));
  const equityGroups = new Set(incomeRows.filter((row) => row.sourceKind === 'equity').map((row) => row.group));
  equityGroups.add(EQUITY_INCOME_NAME);
  equityGroups.add(EXACT_EQUITY_INCOME_NAME);
  const earned = ranked(sumBy(incomeRows, (row) => row.group))
    .map(([name, cents]): [string, number] => [name, -cents])
    .reverse();
  const equity = earned.filter(([name, cents]) => equityGroups.has(name) && cents > 0);
  const nonEquity = earned.filter(([name]) => !equityGroups.has(name));
  const [otherShown, rest] = largest(nonEquity, Math.max(1, SHOWN_SOURCES - equity.length));
  // Keep employer stock vesting as its own dedicated left-side branch (never buried in 其他收入), ordered largest first.
  const shown = [...otherShown, ...equity].sort((a, b) => b[1] - a[1]);
  for (const [name, cents] of shown) {
    const id = `source:${name}`;
    const shortName =
      name === EQUITY_INCOME_NAME
        ? '股票(估)'
        : name === EXACT_EQUITY_INCOME_NAME
          ? '股票归属'
          : name === RETIREMENT_INCOME_NAME
            ? '退休(估)'
            : name === EXACT_RETIREMENT_INCOME_NAME
              ? '退休存入'
              : brief(name);
    const label = short ? shortName : name;
    sketch.stop(
      { id, name: label, column: 0, colour: PLAIN },
      { view: 'source', name, of: [name] },
      estimatedGroups.has(name),
    );
    sketch.link(id, 'in', cents, PLAIN);
  }
  if (rest <= 0) return;
  const of = nonEquity.slice(otherShown.length).flatMap(([name, cents]) => (cents > 0 ? [name] : []));
  const name = '其他收入';
  const restEstimated = of.some((group) => estimatedGroups.has(group));
  sketch.stop({ id: 'source:', name, column: 0, colour: PLAIN }, { view: 'source', name, of }, restEstimated);
  sketch.link('source:', 'in', rest, PLAIN);
}

interface Spent {
  readonly name: string;
  readonly rows: readonly Row[];
  readonly cents: number;
}

/** What a category is made of, the largest first; nothing when it is one thing. */
function insideOf({ name, rows }: Spent): [string, number][] {
  const inside = ranked(sumBy(rows, (row) => (name === REST ? row.group : row.category)));
  return inside.length < 2 ? [] : inside;
}

/** From which amount on a part goes by its own name, so that the last column stays readable. */
function smallestPart(spent: readonly Spent[], whole: number): number {
  const sizes = spent.flatMap((group) => insideOf(group).slice(0, SHOWN_OF_ONE)).map(([, cents]) => cents);
  return Math.max(whole * SMALLEST_PART, sizes.sort((a, b) => b - a)[SHOWN_PARTS - 1] ?? 0);
}

/** The ribbons from a category to its parts. */
function parts(sketch: Sketch, group: Spent, colour: FlowStop['colour'], smallest: number): void {
  const [shown, rest] = largest(insideOf(group), SHOWN_OF_ONE, smallest);
  if (shown.length === 0) return;
  const id = `group:${group.name}`;
  for (const [name, cents] of shown) {
    const to = `part:${group.name}/${name}`;
    const target: Target =
      group.name === REST ? { view: 'group', name } : { view: 'category', group: group.name, name };
    sketch.stop({ id: to, name: name === group.name ? `${name}（没细分）` : name, column: 3, colour }, target);
    sketch.link(id, to, cents, colour);
  }
  if (rest > 0) {
    const to = `part:${group.name}/`;
    sketch.stop({ id: to, name: '零碎的', column: 3, colour }, { view: 'group', name: group.name });
    sketch.link(id, to, rest, colour);
  }
}

interface Taken {
  readonly stop: FlowStop;
  readonly target: Target;
  readonly cents: number;
}

/** What came out of the owner's own accounts, the everyday one first. */
function takenBack(places: readonly [string, number][], stayed: number): Taken[] {
  const taken = places.map(([name, cents]): [string, number] => [name, -cents]).reverse();
  const [back, further] = largest(taken, SHOWN_PLACES);
  const stop = (id: string, name: string): FlowStop => ({ id, name, column: 0, colour: SAVED });
  const all: Taken[] = [
    { stop: stop('drawn', '动用活期存款'), target: { view: 'saved' }, cents: -stayed },
    ...back.map(([name, cents]) => ({
      stop: stop(`back:${name}`, `从${name}取回`),
      target: { view: 'place', name } as const,
      cents,
    })),
    { stop: stop('back:', '从别处取回'), target: { view: 'saved' }, cents: further },
  ];
  return all.filter(({ cents }) => cents > 0);
}

function saved(sketch: Sketch, left: number, all: readonly Move[], column: number, detailed: boolean): void {
  const places = placed(all);
  const estimated = estimatedPlaces(all);
  const stayed = left - places.reduce((sum, [, cents]) => sum + cents, 0);
  const [into, others] = largest(places, SHOWN_PLACES);
  const kept = into.reduce((sum, [, cents]) => sum + cents, others) + Math.max(0, stayed);
  // What was spent beyond the income is paid first; the rest only changed its account.
  let short = Math.max(0, -left);
  const taken = takenBack(places, stayed).map((each) => {
    const spent = Math.min(short, each.cents);
    short -= spent;
    return { ...each, spent };
  });
  for (const { stop, target, spent } of taken) {
    sketch.stop(stop, target);
    sketch.link(stop.id, 'in', spent, SAVED);
  }
  if (kept <= 0) return;
  const moved = kept > Math.max(0, left);
  sketch.stop(
    { id: 'saved', name: moved ? '存进账户' : '存下来', column, colour: SAVED },
    { view: 'saved' },
    estimated.size > 0,
  );
  sketch.link('in', 'saved', left, SAVED);
  for (const { stop, cents, spent } of taken) sketch.link(stop.id, 'saved', cents - spent, SAVED);
  if (!detailed) return;
  for (const [name, cents] of into) {
    const isEst = estimated.has(name);
    const label = isEst && !name.includes('估算') ? `${name}（估算）` : name;
    sketch.stop(
      { id: `place:${name}`, name: label, column: column + 1, colour: SAVED },
      { view: 'place', name },
      isEst,
    );
    sketch.link('saved', `place:${name}`, cents, SAVED);
  }
  if (others > 0) {
    const otherNames = places.slice(into.length).map(([name]) => name);
    sketch.stop(
      { id: 'place:', name: '别的去处', column: column + 1, colour: SAVED },
      { view: 'saved' },
      otherNames.some((name) => estimated.has(name)),
    );
    sketch.link('saved', 'place:', others, SAVED);
  }
  if (stayed > 0) {
    sketch.stop({ id: 'stayed', name: '留在活期', column: column + 1, colour: SAVED }, { view: 'saved' });
    sketch.link('saved', 'stayed', stayed, SAVED);
  }
}

/** What each drawn category cost, its rows with it. */
function spentBy(book: Book, rows: readonly Row[]): Spent[] {
  return shownGroups(book).map((name) => {
    const own = rows.filter((row) => shownGroup(book, row.group) === name);
    return { name, rows: own, cents: total(own) };
  });
}

/** Under which name an account is drawn: its own when it is among those that paid most, the shared one otherwise. */
function accountNames(spent: readonly Row[]): (row: Row) => string {
  const names = ranked(sumBy(spent, (row) => row.account)).map(([name]) => name);
  // A remainder of only one would hide it for nothing.
  const own = new Set(names.slice(0, names.length === SHOWN_ACCOUNTS + 1 ? names.length : SHOWN_ACCOUNTS));
  return ({ account }) => (own.has(account) ? account : OTHER_ACCOUNTS);
}

/** What each account paid of a category. A refund that came to another account is taken off the one that paid most. */
function paidOf(group: Spent, nameOf: (row: Row) => string): [string, number][] {
  const sums = ranked(sumBy(group.rows, nameOf));
  let refund = sums.reduce((sum, [, cents]) => sum + Math.max(0, -cents), 0);
  return sums.flatMap(([name, cents]): [string, number][] => {
    const off = Math.min(refund, Math.max(0, cents));
    refund -= off;
    return cents > off ? [[name, cents - off]] : [];
  });
}

/** The accounts between what came in and the categories on the right: each takes in what its own ribbons give out. */
function accounts(sketch: Sketch, book: Book, groups: readonly Spent[]): void {
  const drawn = groups.filter(({ cents }) => cents > 0);
  const nameOf = accountNames(drawn.flatMap(({ rows }) => rows));
  const paid = drawn.map((group) => ({ group, by: paidOf(group, nameOf) }));
  const sums = new Map<string, number>();
  for (const [name, cents] of paid.flatMap(({ by }) => by)) sums.set(name, (sums.get(name) ?? 0) + cents);
  for (const [name, cents] of ranked(sums)) {
    const id = `account:${name}`;
    const target: Target = name === OTHER_ACCOUNTS ? { view: 'all' } : { view: 'account', name };
    sketch.stop({ id, name, column: 2, colour: PLAIN }, target);
    sketch.link('in', id, cents, PLAIN);
  }
  for (const { group, by } of paid)
    for (const [name, cents] of by)
      sketch.link(`account:${name}`, `group:${group.name}`, cents, colourOf(book, group.name));
}

export interface GraphOptions {
  readonly range: MonthRange;
  readonly moves: readonly Move[];
  readonly by: Grouping;
  /** Leaves out the parts, for a narrow page. */
  readonly short?: boolean;
}

export function flowGraph(book: Book, { range, moves, by, short = false }: GraphOptions): Graph {
  const rows = inRange(book.rows, range);
  const spent = rows.filter((row) => row.kind === 'spending');
  const [earned, cost] = [income(rows), spending(rows)];
  const sketch = new Sketch();
  sources(sketch, rows, short);
  sketch.stop({ id: 'in', name: '到手的钱', column: 1, colour: PLAIN }, { view: 'all' });
  const byAccount = by === 'account';
  const column = byAccount ? 3 : 2;
  const groups = spentBy(book, spent);
  const smallest = smallestPart(groups, cost);
  if (byAccount) accounts(sketch, book, groups);
  for (const group of groups) {
    const colour = colourOf(book, group.name);
    const id = `group:${group.name}`;
    if (group.cents < 0) {
      sketch.stop({ id, name: `${group.name}的退款`, column: 0, colour }, { view: 'group', name: group.name });
      sketch.link(id, 'in', -group.cents, colour);
    }
    if (group.cents <= 0) continue;
    sketch.stop({ id, name: group.name, column, colour }, { view: 'group', name: group.name });
    if (byAccount) continue;
    sketch.link('in', id, group.cents, colour);
    if (!short) parts(sketch, group, colour, smallest);
  }
  const inside = moves.filter(({ row }) => row.month >= range.from && row.month <= range.to);
  saved(sketch, earned - cost, inside, byAccount ? 2 : column, !byAccount && !short);
  return { ...sketch, income: earned, spending: cost };
}
