/**
 * GetSystemOverview (docs/design.md "The overview"): how every entry stood at each half hour of the last two weeks, and
 * how much went through each stop of the system map, from what the ticks stored. Pure functions; no call, no write.
 */
import type {
  Episode,
  EntryHistory,
  HourAmount,
  MapLink,
  MapStop,
  ModelSpend,
  SystemOverview,
  Throughput,
} from '@ziyixi/proto/dashboard/ui/v1/system_overview_wire';
import { LEVEL_OF_LOSS } from './api-types.ts';
import type { StatusDoc } from './docs.ts';
import type { Loss } from './signal-cards.ts';
import { LEVEL_LETTERS, NO_SLOT, SLOT_MS, SLOTS_PER_DAY, type EntryDay, type StatusDay } from './status-days.ts';
import type { MapReading, MapStopDef, SystemMap } from './system-map.ts';
import { DAY_MS, HOUR_MS, iso, startOfUtcDay, utcDay } from './time.ts';

/** The days shown, today included: fourteen of the owner's always lie within them. */
export const OVERVIEW_DAYS = 15;
/** The days a stop's amounts go back (Throughput.days max_items less one). */
export const AMOUNT_DAYS = 30;
/** The items read for it, the newest first. */
export const OVERVIEW_ITEMS_MAX = 300;
/** An entry's episodes listed. */
export const EPISODES_MAX = 12;
const WEEK_DAYS = 7;
const NO_DAY = NO_SLOT.repeat(SLOTS_PER_DAY);
const RECORDED = new RegExp(`[^${NO_SLOT}]`);
const SPEND = /^([a-z][a-z0-9_]{0,31})_estimated_cycle_usd$/;

/** An inbox item as the overview reads it. */
export interface ItemRow {
  readonly app: string;
  readonly code: string;
  /** What the owner missed by it, as its card says today. */
  readonly loss: Loss;
  readonly active: number;
  readonly opened_at: number;
  readonly last_seen: number;
}

export interface OverviewInput {
  readonly now: number;
  /** The entries with a level of their own, in the registry's order. */
  readonly watched: readonly string[];
  readonly map: SystemMap;
  /** The stored days from `overviewFirstDay` on, oldest first. */
  readonly days: readonly StatusDay[];
  readonly statuses: Readonly<Record<string, StatusDoc>>;
  /** The items last seen since `overviewStart`, the newest first. */
  readonly items: readonly ItemRow[];
}

/** The start of the first half hour shown. */
export const overviewStart = (now: number): number => startOfUtcDay(now) - (OVERVIEW_DAYS - 1) * DAY_MS;
/** The first stored day the overview reads. */
export const overviewFirstDay = (now: number): string => utcDay(startOfUtcDay(now) - (AMOUNT_DAYS - 1) * DAY_MS);

const slotOf = (now: number): number => Math.floor((now - startOfUtcDay(now)) / SLOT_MS);
/** The half hours shown, the running one included. */
const slotsShown = (now: number): number => (OVERVIEW_DAYS - 1) * SLOTS_PER_DAY + slotOf(now) + 1;

// ---- how the entries stood ----------------------------------------------------------------------------------

/** An entry's stored letters from `overviewStart` to now. */
function stored(id: string, days: ReadonlyMap<string, StatusDay['entries']>, now: number): string {
  const start = overviewStart(now);
  let letters = '';
  for (let day = 0; day < OVERVIEW_DAYS; day++)
    letters += days.get(utcDay(start + day * DAY_MS))?.[id]?.slots ?? NO_DAY;
  return letters.slice(0, slotsShown(now));
}

/**
 * `letters` with the half hours before the ticks recorded anything (this went live on 2026-12-22; two weeks later there
 * are none): the inbox says when an error stood that the owner missed something by, and every other half hour was ok.
 */
function filled(letters: string, items: readonly ItemRow[], begun: number, start: number): string {
  let before = LEVEL_LETTERS.ok.repeat(begun);
  // What was missed at once last, over the rest.
  for (const loss of ['later', 'now'] as const) {
    for (const item of items) {
      if (item.loss !== loss) continue;
      const from = Math.max(0, Math.floor((item.opened_at - start) / SLOT_MS));
      const to = Math.min(begun, Math.floor((item.last_seen - start) / SLOT_MS) + 1);
      if (from < to)
        before = before.slice(0, from) + LEVEL_LETTERS[LEVEL_OF_LOSS[loss]].repeat(to - from) + before.slice(to);
    }
  }
  return before + letters.slice(begun);
}

const episode = (item: ItemRow): Episode => ({
  code: item.code,
  critical: item.loss === 'now',
  opened_at: iso(item.opened_at),
  last_at: item.active === 1 ? null : iso(item.last_seen),
});

/** The watched entries' two weeks. Home's own conditions are the inbox's app `dashboard`. */
function histories(input: OverviewInput): EntryHistory[] {
  const days = new Map(input.days.map((day) => [day.day, day.entries]));
  const rows = input.watched.map((id) => ({
    id,
    letters: stored(id, days, input.now),
    items: input.items.filter((item) => (item.app === 'dashboard' ? 'home' : item.app) === id),
  }));
  const firsts = rows.map(({ letters }) => letters.search(RECORDED));
  const begun = Math.min(slotsShown(input.now), ...firsts.filter((first) => first !== -1));
  return rows.map(({ id, letters, items }) => ({
    id,
    levels: filled(letters, items, begun, overviewStart(input.now)),
    episodes: items
      .filter((item) => item.loss !== 'nothing')
      .slice(0, EPISODES_MAX)
      .map(episode),
  }));
}

// ---- how much went through ----------------------------------------------------------------------------------

/** The last value a counter had at or before `slot` of a day; null when none was kept. */
function valueAt(ticks: readonly (number | null)[] | undefined, slot: number): number | null {
  return ticks?.slice(0, slot + 1).findLast((value) => value !== null) ?? null;
}

/** How much a counter grew in each half hour of a day; an hour without a tick is counted at the next one. */
function growth(ticks: readonly (number | null)[] | undefined): number[] {
  let last = 0;
  return (ticks ?? []).map((value) => {
    if (value === null) return 0;
    const grown = Math.max(0, value - last);
    last = Math.max(last, value);
    return grown;
  });
}

/**
 * The amounts of the last 24 clock hours, the running one included; none before a whole day was traced. A tick stands in
 * the slot it starts but reads what came in the half hour before it, so its growth belongs one slot earlier. The count
 * begins again at midnight, so what the tick then reads is already the new day's.
 */
function hours(yesterday: EntryDay | undefined, today: EntryDay | undefined, counter: string, now: number) {
  const ticks = [yesterday?.ticks?.[counter], today?.ticks?.[counter]];
  if (ticks[0] === undefined && ticks[1] === undefined) return [];
  const midnight = startOfUtcDay(now);
  const slots = new Map<number, number>();
  ticks.forEach((values, day) => {
    growth(values).forEach((value, slot) => {
      const start = midnight + (day - 1) * DAY_MS + Math.max(slot - 1, 0) * SLOT_MS;
      slots.set(start, (slots.get(start) ?? 0) + value);
    });
  });
  const running = Math.floor(now / HOUR_MS) * HOUR_MS;
  return Array.from({ length: 24 }, (_, index): HourAmount => {
    const start = running - (23 - index) * HOUR_MS;
    return { starts_at: iso(start), value: (slots.get(start) ?? 0) + (slots.get(start + SLOT_MS) ?? 0) };
  });
}

/** A UTC day's amount: the most a daily counter reached, or what a rolling one read at the day's last tick. */
function dayAmount(day: EntryDay | undefined, { counter, kind }: MapReading): number | null {
  const last = kind === 'rolling' ? valueAt(day?.ticks?.[counter], SLOTS_PER_DAY) : null;
  return last ?? day?.counts?.[counter] ?? null;
}

/**
 * The last 24 hours of a daily counter: today so far, and what yesterday still added after this time of day. Before
 * yesterday was traced, its total spread over the day stands in for that part.
 */
function lastDay(
  today: EntryDay | undefined,
  yesterday: EntryDay | undefined,
  counter: string,
  now: number,
): number | null {
  const soFar = today?.counts?.[counter] ?? null;
  const total = yesterday?.counts?.[counter] ?? null;
  if (total === null) return soFar;
  const then = valueAt(yesterday?.ticks?.[counter], slotOf(now));
  const share = (now - startOfUtcDay(now)) / DAY_MS;
  return (soFar ?? 0) + (then === null ? Math.round(total * (1 - share)) : Math.max(0, total - then));
}

type Amounts = (reading: MapReading) => Throughput | null;

/** Reads the map's amounts from the stored days and the latest statuses. */
export function amounts(input: Pick<OverviewInput, 'days' | 'statuses' | 'now'>): Amounts {
  const { days, statuses, now } = input;
  const byDay = new Map(days.map((day) => [day.day, day.entries]));
  const names = Array.from({ length: AMOUNT_DAYS }, (_, index) =>
    utcDay(startOfUtcDay(now) - (AMOUNT_DAYS - 1 - index) * DAY_MS),
  );
  // A stop and the link into it name the same counter.
  const known = new Map<string, Throughput | null>();
  const read = (reading: MapReading): Throughput | null => {
    const { entry, counter, kind, unit } = reading;
    const current = statuses[entry]?.status?.counters[counter] ?? null;
    if (kind === 'gauge') {
      return current === null ? null : { unit, last_day: current, last_week: current, days: [], hours: [] };
    }
    const entries = names.map((day) => byDay.get(day)?.[entry]);
    // The current rolling window includes yesterday. Only completed days have a daily amount.
    const amount = (kind === 'rolling' ? names.slice(0, -1) : names).flatMap((day, index) => {
      const value = dayAmount(entries[index], reading);
      return value === null ? [] : [{ day, value }];
    });
    const [yesterday, today] = entries.slice(-2);
    const recent = kind === 'rolling' ? current : lastDay(today, yesterday, counter, now);
    if (recent === null) return null;
    const week = new Set(names.slice(-WEEK_DAYS));
    // Sample the same UTC slot on each earlier day instead of summing overlapping peaks.
    const total =
      kind === 'rolling'
        ? entries
            .slice(-WEEK_DAYS, -1)
            .reduce(
              (sum, day) => sum + (valueAt(day?.ticks?.[counter], slotOf(now)) ?? day?.counts?.[counter] ?? 0),
              recent,
            )
        : amount.reduce((sum, each) => sum + (week.has(each.day) ? each.value : 0), 0);
    return {
      unit,
      last_day: recent,
      last_week: Math.max(recent, total),
      days: amount,
      hours: kind === 'rolling' ? [] : hours(yesterday, today, counter, now),
    };
  };
  return (reading) => {
    const key = `${reading.entry}:${reading.counter}`;
    if (!known.has(key)) known.set(key, read(reading));
    return known.get(key) ?? null;
  };
}

function stop(def: MapStopDef, read: Amounts, input: OverviewInput): MapStop {
  const signal = def.last_signal;
  const since =
    signal && input.statuses[signal.entry]?.status?.signals.find((each) => each.code === signal.code)?.since;
  return {
    id: def.id,
    title: def.title,
    entry: def.entry,
    column: def.column,
    row: def.row,
    throughput: def.reading === undefined ? null : read(def.reading),
    last_at: since ?? null,
  };
}

/** The links with their amounts: their own reading's, else what the stop they reach counts. */
function links(map: SystemMap, read: Amounts): MapLink[] {
  const reached = new Map(map.stops.map((each) => [each.id, each.reading]));
  return map.links.map((link) => {
    const reading = link.reading === undefined ? reached.get(link.target) : link.reading;
    const amount = reading == null || reading.kind === 'gauge' ? null : read(reading);
    return {
      source: link.source,
      target: link.target,
      via: link.via ?? null,
      last_day: amount?.last_day ?? null,
      last_week: amount?.last_week ?? null,
    };
  });
}

/** Model Router's own estimate of its budget cycle per provider (its status counters `<provider>_estimated_cycle_usd`). */
function spend(doc: StatusDoc | undefined): ModelSpend | null {
  if (doc?.status == null || doc.status_at === null) return null;
  const providers = Object.entries(doc.status.counters)
    .flatMap(([name, usd]) => {
      const provider = SPEND.exec(name)?.[1];
      return provider === undefined ? [] : [{ provider, usd }];
    })
    .sort((a, b) => b.usd - a.usd)
    .slice(0, 8);
  if (providers.length === 0) return null;
  return { usd: providers.reduce((sum, each) => sum + each.usd, 0), providers, read_at: iso(doc.status_at) };
}

export function systemOverview(input: OverviewInput): SystemOverview {
  const read = amounts(input);
  return {
    name: 'systemOverview',
    generated_at: iso(input.now),
    starts_at: iso(overviewStart(input.now)),
    entries: histories(input),
    stops: input.map.stops.map((def) => stop(def, read, input)),
    links: links(input.map, read),
    base: input.map.base.map((def) => stop(def, read, input)),
    spend: spend(input.statuses['model-router']),
  };
}
