/**
 * 总览's numbers as its charts draw them (docs/design.md "The overview"), from GetSystemOverview: the owner's last
 * fourteen days of every app, a stop's amount in words, a budget cycle's model cost at its end. Pure functions.
 */
import type { CellState, State, TimelineRun } from '@ziyixi/ui-charts';
import { clock, count, monthDay } from '@ziyixi/ui-charts';
import type { EntryHistory, MapLink, MapStop } from '@ziyixi/proto/dashboard/ui/v1/system_overview_wire';
import type { Level } from '../../../worker/src/api-types.ts';
import { formatBytesDecimal, formatClock, formatDayTime } from './format';

export const DAYS_SHOWN = 14;
const HALF_HOUR = 30 * 60_000;

/** An entry's level as the charts' and the lists' marks show it. */
export const LEVEL_STATE: Readonly<Record<Level, State>> = {
  ok: 'ok',
  held: 'idle',
  warning: 'warn',
  critical: 'danger',
  unknown: 'unknown',
  link: 'unknown',
  unmonitored: 'unknown',
};

/** What a letter of EntryHistory.levels means for the page; an entry on hold or unread says nothing against it. */
type Trouble = 'ok' | 'warn' | 'danger' | 'unknown';
const TROUBLE: Readonly<Record<string, Trouble>> = { o: 'ok', h: 'ok', w: 'warn', c: 'danger', u: 'unknown' };
export const TROUBLE_WORD: Readonly<Record<Trouble, string>> = {
  ok: '正常',
  warn: '小问题',
  danger: '中断',
  unknown: '读不到',
};

/** A stretch of half hours that stood the same. */
export interface Stretch {
  readonly state: Trouble;
  readonly from: number;
  readonly to: number;
}

/** The owner's day, back from today. */
export interface Day {
  readonly from: number;
  readonly to: number;
  readonly label: string;
}

/** The last `count` days of the browser's calendar, oldest first; today ends now. */
export function lastDays(now: Date, days = DAYS_SHOWN): Day[] {
  return Array.from({ length: days }, (_, index) => {
    const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1 - index)).getTime();
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 2 - index)).getTime();
    return { from, to: Math.min(next, now.getTime()), label: monthDay(from) };
  });
}

/** An entry's levels as stretches; the half hours nothing recorded are left out. */
export function stretches(history: Pick<EntryHistory, 'levels'>, startsAt: string): Stretch[] {
  const start = Date.parse(startsAt);
  const found: Stretch[] = [];
  for (const [index, letter] of [...history.levels].entries()) {
    const state = TROUBLE[letter];
    if (state === undefined) continue;
    const from = start + index * HALF_HOUR;
    const last = found.at(-1);
    if (last?.state === state && last.to === from) found[found.length - 1] = { ...last, to: from + HALF_HOUR };
    else found.push({ state, from, to: from + HALF_HOUR });
  }
  return found;
}

/** The parts of `all` inside a day. */
export function within(all: readonly Stretch[], day: Pick<Day, 'from' | 'to'>): Stretch[] {
  return all
    .filter((stretch) => stretch.to > day.from && stretch.from < day.to)
    .map((stretch) => ({ ...stretch, from: Math.max(stretch.from, day.from), to: Math.min(stretch.to, day.to) }));
}

const hours = (ms: number): string => {
  const value = Math.max(0.5, Math.round((ms / 3_600_000) * 2) / 2);
  if (value >= 48) return `${count(Math.round(value / 24))} 天`;
  return value < 1 ? '半小时' : `${count(value)} 小时`;
};
const lasting = (parts: readonly Stretch[], state: Trouble): number =>
  parts.filter((part) => part.state === state).reduce((sum, part) => sum + part.to - part.from, 0);

/**
 * One day of an entry (or any span) as a cell: its worst state, and for how long. A day that was mostly not read is not
 * fine: nobody knows how it was.
 */
export function dayCell(
  all: readonly Stretch[],
  day: Pick<Day, 'from' | 'to'>,
): { readonly state: CellState; readonly text: string } {
  const parts = within(all, day);
  if (parts.length === 0) return { state: 'unknown', text: '没有记录' };
  const [danger, warn] = [lasting(parts, 'danger'), lasting(parts, 'warn')];
  const [ok, unread] = [lasting(parts, 'ok'), lasting(parts, 'unknown')];
  const read = danger + warn + ok;
  if (read === 0) return { state: 'unknown', text: '状态读不到' };
  // The running half hour may have no letter yet: only a whole one missing counts.
  const gap = day.to - day.from - read - unread;
  const missing = gap < HALF_HOUR ? 0 : gap;
  const seen: CellState = danger > 0 ? 'danger' : warn > 0 ? 'warn' : ok < unread + missing ? 'unknown' : 'ok';
  const words = [
    ...(seen === 'ok' ? ['正常'] : []),
    ...(danger > 0 ? [`中断约 ${hours(danger)}`] : []),
    ...(warn > 0 ? [`小问题约 ${hours(warn)}`] : []),
    ...(unread > 0 ? [`读不到约 ${hours(unread)}`] : []),
    ...(missing > 0 ? [`约 ${hours(missing)}没有记录`] : []),
  ];
  return { state: seen, text: words.join('，') };
}

const STATE_COLOUR = { ok: 'ok-soft', warn: 'warn', danger: 'danger', unknown: 'neutral' } as const;

/** Stretches as runs on a time axis; `pick` opens one that was not well. */
export function stateRuns(parts: readonly Stretch[], pick?: (stretch: Stretch) => void): TimelineRun[] {
  return parts.map((stretch) => {
    const { state, from, to } = stretch;
    return {
      from,
      to,
      colour: STATE_COLOUR[state],
      tip: { title: TROUBLE_WORD[state], note: `${monthDay(from)} ${clock(from)} 到 ${monthDay(to)} ${clock(to)}` },
      ...(pick === undefined || state === 'ok' ? {} : { pick: () => pick(stretch) }),
    };
  });
}

/** The names that go on the first line, interruptions first in the page's order. */
export function affectedApps(entries: readonly { id: string }[], levels: readonly Level[] | undefined): string[] {
  return ['critical', 'warning'].flatMap((level) =>
    entries.filter((_, index) => levels?.[index] === level).map(({ id }) => id),
  );
}

/** How several apps stand now, in one phrase: 15 个，都正常. `levels` undefined: not read yet. */
export function standing(apps: number, levels: readonly Level[] | undefined): string {
  if (levels === undefined) return `${String(apps)} 个`;
  const broken = levels.filter((level) => level === 'critical').length;
  const small = levels.filter((level) => level === 'warning').length;
  const unknown = levels.filter((level) => level === 'unknown').length;
  const words = [
    ...(broken > 0 ? [`${String(broken)} 个中断`] : []),
    ...(small > 0 ? [`${String(small)} 个有小问题`] : []),
    ...(unknown > 0 ? [`${String(unknown)} 个未知`] : []),
  ];
  return `${String(apps)} 个，${words.length === 0 ? '都正常' : words.join('，')}`;
}

export type Period = 'day' | 'week';
type Amounts = Pick<MapStop, 'throughput' | 'last_at' | 'entry'>;

/** An amount with its unit; bytes in their own words. */
export function amount(value: number, unit: string): string {
  return unit === '字节' ? formatBytesDecimal(value) : `${count(value)}${/^[%]/.test(unit) ? '' : ' '}${unit}`;
}

/** A stop's second line: how much went through it, when it last worked, or nothing known. */
export function stopText({ throughput, last_at }: Amounts, period: Period, now: Date): string {
  if (throughput !== null)
    return amount(period === 'day' ? throughput.last_day : throughput.last_week, throughput.unit);
  if (last_at === null) return '';
  const at = new Date(last_at);
  return at.toDateString() === now.toDateString() ? `今天 ${formatClock(last_at)}` : formatDayTime(last_at, now);
}

/** A link's width: the logarithm of what went along it, so that 5 letters and 2,000 pages both show. */
export function linkWidth(link: Pick<MapLink, 'last_day' | 'last_week'>, period: Period): number {
  const value = period === 'day' ? link.last_day : link.last_week;
  return value === null ? 2 : 2 + Math.log10(value + 1) * 2.6;
}

/** How busy a link is, 0 to 1, by the logarithm of a day's amount; 0 when nothing went along it or nothing counts it. */
export function linkBusy(link: Pick<MapLink, 'last_day' | 'last_week'>, period: Period): number {
  const value = period === 'day' ? link.last_day : link.last_week === null ? null : link.last_week / 7;
  return value === null ? 0 : Math.min(1, Math.log10(value + 1) / 3.5);
}

/** What Model Router's counters say of its budget cycle: its length and what is left of it, in days. */
export function cycleDays(counters: Readonly<Record<string, number>>): { days: number; left: number } | null {
  const { budget_cycle_days: days, budget_cycle_days_left: left } = counters;
  return days === undefined || left === undefined ? null : { days, left };
}

/** What the cycle's cost comes to at the pace so far; null in its first two days, when the pace says little. */
export function cycleEnd(usd: number, { days, left }: { days: number; left: number }): number | null {
  const spent = days - left;
  return spent < 2 ? null : (usd * days) / spent;
}

const PROVIDERS: Readonly<Record<string, string>> = {
  anthropic: 'Claude',
  google: 'Gemini',
  gemini: 'Gemini',
  openai: 'OpenAI',
  workers_ai: 'Workers AI',
  cloudflare: 'Workers AI',
  codex: 'Codex',
};
export const providerName = (id: string): string => (Object.hasOwn(PROVIDERS, id) ? (PROVIDERS[id] as string) : id);
