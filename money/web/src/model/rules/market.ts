/**
 * What an account's balance would have done without any deposit. A balance moves with prices, so a deposit only shows
 * as a change that prices do not explain. The yardstick is the security of the ledger's holdings whose price follows the
 * account best (a row with 0 units carries a price alone), else no movement at all. How far the yardstick misses on an
 * ordinary day says how small a deposit may be and still be seen.
 */
import { daysBetween, median, type BalancePoint, type HoldingPoint } from './types.ts';

/** A price or an index by day; only ratios between its days mean anything. */
export type PriceSeries = ReadonlyMap<string, number>;

export interface Yardstick {
  readonly prices: PriceSeries;
  /** The account's typical daily move, as a share of its balance, that the prices leave unexplained. */
  readonly miss: number;
  /** Whether a security's prices are behind it; without one the drift of the market is in the step too. */
  readonly follows: boolean;
}

/** A price stands for the days after it until the next one, a long weekend at most. */
const PRICE_REACH_DAYS = 5;
const MIN_COMMON_DAYS = 20;
/** A price that moved less than this says nothing about whether the account follows it. */
const MIN_PRICE_MOVE = 0.001;
/** A security further off than this is not what the account holds. */
const MAX_SECURITY_MISS = 0.003;
const FLAT_PRICE = 1_000_000;
/** An account that changes on fewer days than this is not moved by a market. */
const MIN_MOVING_SHARE = 0.3;

/** The prices a balance of `day` may have been worked out with: that day's close, or the one before. */
export class PriceLookup {
  private readonly prices: PriceSeries;
  private readonly days: readonly string[];
  constructor(prices: PriceSeries) {
    this.prices = prices;
    this.days = [...prices.keys()].sort();
  }

  /** `back` = 0 for the newest price up to `day`, 1 for the one before it that differs in day. */
  at(day: string, back: 0 | 1): number | null {
    let low = 0;
    let high = this.days.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((this.days[middle] ?? '') <= day) low = middle + 1;
      else high = middle;
    }
    const found = this.days[low - 1 - back];
    if (found === undefined || daysBetween(found, day) > PRICE_REACH_DAYS + back) return null;
    const price = this.prices.get(found);
    return price === undefined || price <= 0 ? null : price;
  }
}

/** Every security's price by day, whoever holds it and whether or not any units are held. */
export function securityPrices(holdings: readonly HoldingPoint[]): Map<string, Map<string, number>> {
  const all = new Map<string, Map<string, number>>();
  for (const { security, day, priceMicros } of holdings) {
    if (priceMicros <= 0) continue;
    const name = security.trim().toUpperCase();
    const prices = all.get(name) ?? new Map<string, number>();
    prices.set(day, priceMicros);
    all.set(name, prices);
  }
  return all;
}

/** The typical share of the balance by which one day's change differs from what the prices say; null when unknown. */
function missOf(points: readonly BalancePoint[], prices: PriceSeries): number | null {
  const lookup = new PriceLookup(prices);
  const misses: number[] = [];
  for (let index = 1; index < points.length; index++) {
    const [prev, curr] = [points[index - 1], points[index]];
    if (prev === undefined || curr === undefined || prev.balanceCents <= 0 || curr.balanceCents <= 0) continue;
    if (daysBetween(prev.day, curr.day) > 3) continue;
    const moved = curr.balanceCents / prev.balanceCents - 1;
    const byLag = ([0, 1] as const).flatMap((back) => {
      const [from, to] = [lookup.at(prev.day, back), lookup.at(curr.day, back)];
      return from === null || to === null ? [] : [to / from - 1];
    });
    if (byLag.length < 2 || byLag.every((move) => Math.abs(move) < MIN_PRICE_MOVE)) continue;
    misses.push(Math.min(...byLag.map((move) => Math.abs(moved - move))));
  }
  return misses.length < MIN_COMMON_DAYS ? null : median(misses);
}

function flatYardstick(points: readonly BalancePoint[]): Yardstick {
  const moves: number[] = [];
  for (let index = 1; index < points.length; index++) {
    const [prev, curr] = [points[index - 1], points[index]];
    if (prev === undefined || curr === undefined || prev.balanceCents <= 0) continue;
    const gap = daysBetween(prev.day, curr.day);
    if (gap <= 3) moves.push(Math.abs(curr.balanceCents / prev.balanceCents - 1) / Math.sqrt(gap));
  }
  // Weekends stand still in every account; one that mostly stands still moves only when money arrives.
  const moving = moves.filter((move) => move > 0);
  const miss = median(moving.length < moves.length * MIN_MOVING_SHARE ? moves : moving);
  return { prices: new Map(points.map(({ day }) => [day, FLAT_PRICE])), miss, follows: false };
}

/**
 * The yardsticks that `points` follow, the best first. The best may know the prices of a few weeks only, such as the
 * account's own fund since its first daily holdings: an earlier day takes the next one that has them.
 */
export function yardsticksFor(
  points: readonly BalancePoint[],
  securities: ReadonlyMap<string, PriceSeries>,
): Yardstick[] {
  const flat = flatYardstick(points);
  const following = [...securities.values()].flatMap((prices) => {
    const miss = missOf(points, prices);
    return miss !== null && miss <= MAX_SECURITY_MISS && miss < flat.miss ? [{ prices, miss, follows: true }] : [];
  });
  return [...following.sort((a, b) => a.miss - b.miss), flat];
}

export interface DayWindow {
  readonly from: string;
  readonly to: string;
}

interface Level {
  /** Balance divided by price. */
  readonly units: number;
  readonly spread: number;
}

function levelIn(
  points: readonly BalancePoint[],
  { from, to }: DayWindow,
  lookup: PriceLookup,
  back: 0 | 1,
): Level | null {
  const units = points.flatMap(({ day, balanceCents }) => {
    if (day < from || day > to) return [];
    const price = lookup.at(day, back);
    return price === null ? [] : [balanceCents / price];
  });
  if (units.length === 0) return null;
  const middle = median(units);
  return { units: middle, spread: median(units.map((each) => Math.abs(each - middle))) };
}

/**
 * How much more the account holds after a day than before it, in cents of `day`, with the price moves taken off: the
 * difference between the middle levels of two windows. The balance may lag the prices by a day, not the same on both
 * sides, so each side is read in the way that leaves it steadiest.
 */
export function lastingStep(
  points: readonly BalancePoint[],
  prices: PriceSeries,
  before: DayWindow,
  after: DayWindow,
): number | null {
  const lookup = new PriceLookup(prices);
  const steadiest = (window: DayWindow): Level | null => {
    const levels = ([0, 1] as const).flatMap((back) => levelIn(points, window, lookup, back) ?? []);
    return levels.sort((a, b) => a.spread - b.spread)[0] ?? null;
  };
  const [from, to] = [steadiest(before), steadiest(after)];
  const price = lookup.at(after.from, 0);
  return from === null || to === null || price === null ? null : Math.round((to.units - from.units) * price);
}
