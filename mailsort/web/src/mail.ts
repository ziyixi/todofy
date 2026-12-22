/**
 * What the overview draws, from SummarizeMail's and InspectMail's hourly counts: the hours added up into days, weeks
 * and paths of the browser's own zone. No DOM.
 */
import { MailPlace, type MailSeries } from '@ziyixi/proto/mailsort/ui/v2/overview_pb';
import { ClassificationProvider } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { timestampMs, type Timestamp } from '@ziyixi/proto/protobuf/wkt';
import type { Colour, ColumnSeries, FlowLink, FlowStop } from '@ziyixi/ui-charts';
import { PRIORITIES } from './priorities.ts';

const HOUR = 3_600_000;

/** The mails of one hour with the same tier, decider and place. An hour of a half-hour zone counts where it began. */
export interface HourOfMail {
  readonly at: number;
  /** `p1` to `p4`, or '' without a tier. */
  readonly tier: string;
  readonly decider: ClassificationProvider;
  readonly place: MailPlace;
  readonly n: number;
}

export interface Tier {
  /** `p1` to `p4`, or '' without a tier. */
  readonly id: string;
  readonly name: string;
  readonly colour: Colour;
}

const COLOURS = [1, 2, 3, 4] as const;

/** The tiers in their order, each with its colour in every chart; mail without one comes last. */
export const TIERS: readonly Tier[] = [
  ...PRIORITIES.map(({ id, title, when }, index) => ({
    id,
    name: `${title} ${when}`,
    colour: COLOURS[index] ?? ('neutral' as const),
  })),
  { id: '', name: '没有分级', colour: 'neutral' },
];

const KNOWN: ReadonlySet<string> = new Set(PRIORITIES.map(({ id }) => id));

export const tierName = (id: string): string => TIERS.find((tier) => tier.id === id)?.name ?? '';

const PLACES = [
  { place: MailPlace.INBOX, id: 'inbox', name: '留在收件箱' },
  { place: MailPlace.ARCHIVED, id: 'archived', name: '归档' },
  { place: MailPlace.SPAM, id: 'spam', name: '留在垃圾箱' },
] as const;
export type PlaceId = (typeof PLACES)[number]['id'];

export const placeName = (id: string): string => PLACES.find((place) => place.id === id)?.name ?? '';
export const placeOf = (id: string): MailPlace =>
  PLACES.find((place) => place.id === id)?.place ?? MailPlace.UNSPECIFIED;
export const placeId = (value: MailPlace): string => PLACES.find(({ place }) => place === value)?.id ?? '';

/** The id of `labels/p2`; a retired label counts as mail without a tier. */
export function tierOf(label: string): string {
  const id = label.replace(/^labels\//, '');
  return KNOWN.has(id) ? id : '';
}

export function hoursOf(start: Timestamp | undefined, series: readonly MailSeries[]): HourOfMail[] {
  const first = start === undefined ? 0 : timestampMs(start);
  return series.flatMap(({ label, decider, place, hourOffsets, mailCounts }) =>
    hourOffsets.map((offset, index) => ({
      at: first + offset * HOUR,
      tier: tierOf(label),
      decider,
      place,
      n: mailCounts[index] ?? 0,
    })),
  );
}

export const total = (hours: readonly HourOfMail[]): number => hours.reduce((sum, { n }) => sum + n, 0);

/** Local midnight `ago` days before the day of `now`; a date begins at its first valid instant. */
export function midnight(now: number, ago = 0): number {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - ago).getTime();
}

/** The last `count` local days' midnights, today's last. */
export const lastDays = (now: number, count: number): number[] =>
  Array.from({ length: count }, (_, index) => midnight(now, count - 1 - index));

export const between = (hours: readonly HourOfMail[], from: number, to: number): HourOfMail[] =>
  hours.filter(({ at }) => at >= from && at < to);

const dayAfter = (day: number): number => midnight(day, -1);

/** Mails per day of `days`, stacked by tier; a tier nobody got is left out. */
export function perDay(hours: readonly HourOfMail[], days: readonly number[]): ColumnSeries[] {
  return TIERS.map(({ id, name, colour }) => {
    const mine = hours.filter(({ tier }) => tier === id);
    return { name, colour, values: days.map((day) => total(between(mine, day, dayAfter(day)))) };
  }).filter(({ values }) => values.some((value) => value > 0));
}

/** Mails per hour of the day, all days of `hours` together. */
export function perHour(hours: readonly HourOfMail[]): number[] {
  const counts = Array.from({ length: 24 }, () => 0);
  for (const { at, n } of hours) {
    const hour = new Date(at).getHours();
    counts[hour] = (counts[hour] ?? 0) + n;
  }
  return counts;
}

/** One row per day of `days`, one cell per hour; null for an hour still to come. */
export function perDayAndHour(hours: readonly HourOfMail[], days: readonly number[], now: number): (number | null)[][] {
  return days.map((day) => {
    const counts = perHour(between(hours, day, dayAfter(day)));
    return counts.map((n, hour) => (new Date(day).setHours(hour) > now ? null : n));
  });
}

/** Who decided, in this order. */
const DECIDERS: readonly (readonly [ClassificationProvider, string])[] = [
  [ClassificationProvider.CLAUDE, 'Claude 判断'],
  [ClassificationProvider.CODEX, 'Codex 判断'],
  [ClassificationProvider.OPENAI, 'GPT 判断'],
  [ClassificationProvider.GOOGLE, 'Gemini 判断'],
  [ClassificationProvider.UNSPECIFIED, '没判断成'],
];

/** The mails between two stops, added up over their hours. */
function link(from: string, to: string, hours: readonly HourOfMail[], colour?: FlowLink['colour']): FlowLink[] {
  const value = total(hours);
  return value === 0 ? [] : [{ from, to, value, ...(colour === undefined ? {} : { colour }) }];
}

/** Where the mail went: who decided it, the tier it got, the place it is in; `waiting` is still undecided. */
export function pathsOf(
  hours: readonly HourOfMail[],
  waiting: number,
): { stops: FlowStop[]; links: FlowLink[]; total: number } {
  const deciders = DECIDERS.map(([decider]) => decider);
  const links = [
    ...deciders.flatMap((decider) =>
      link(
        'in',
        `by-${String(decider)}`,
        hours.filter((hour) => hour.decider === decider),
      ),
    ),
    ...(waiting > 0 ? [{ from: 'in', to: 'waiting', value: waiting }] : []),
    ...TIERS.flatMap(({ id, colour }) => {
      const mine = hours.filter(({ tier }) => tier === id);
      return [
        ...deciders.flatMap((decider) =>
          link(
            `by-${String(decider)}`,
            `tier-${id}`,
            mine.filter((hour) => hour.decider === decider),
            colour,
          ),
        ),
        ...PLACES.flatMap(({ place, id: to }) =>
          link(
            `tier-${id}`,
            to,
            mine.filter((hour) => hour.place === place),
            colour,
          ),
        ),
      ];
    }),
  ];
  const used = new Set(links.flatMap(({ from, to }) => [from, to]));
  const stops: FlowStop[] = [
    { id: 'in', name: '到信', column: 0 },
    ...DECIDERS.map(([decider, name]) => ({ id: `by-${String(decider)}`, name, column: 1 })),
    { id: 'waiting', name: '等下一批', column: 1, colour: 'quiet' },
    ...TIERS.map(({ id, name, colour }) => ({ id: `tier-${id}`, name, column: 2, colour })),
    ...PLACES.map(({ id, name }) => ({ id, name, column: 3 })),
  ];
  return { stops: stops.filter(({ id }) => used.has(id)), links, total: total(hours) + waiting };
}

/** What the detail window shows: the mails of a tier, a place, a sender, a day and an hour of it, each optional. */
export interface Selection {
  readonly tier?: string;
  readonly place?: PlaceId;
  /** MailSender.key. */
  readonly sender?: string;
  /** Only the last seven days; a day narrows it further. */
  readonly week?: boolean;
  /** The day's midnight. */
  readonly day?: number;
  /** An hour of `day`, 0 to 23. */
  readonly hour?: number;
}

const two = (value: number) => String(value).padStart(2, '0');

function dateText(ms: number): string {
  const date = new Date(ms);
  return `${String(date.getFullYear())}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/** The selection as the page's query, '' for none: a window's address can be opened again. */
export function selectionQuery({ tier, place, sender, week, day, hour }: Selection): string {
  const query = new URLSearchParams();
  if (tier !== undefined) query.set('tier', tier === '' ? 'none' : tier);
  if (place !== undefined) query.set('place', place);
  if (sender !== undefined) query.set('sender', sender);
  if (day !== undefined) query.set('day', dateText(day));
  else if (week === true) query.set('days', '7');
  if (day !== undefined && hour !== undefined) query.set('hour', String(hour));
  const text = query.toString();
  return text === '' ? '' : `?${text}`;
}

function dayOf(text: string, days: readonly number[]): number | undefined {
  return days.find((day) => dateText(day) === text);
}

/** The query's selection, or null when it names nothing; a part that is not valid is left out. */
export function readSelection(search: string, days: readonly number[]): Selection | null {
  const query = new URLSearchParams(search);
  const tier = query.get('tier');
  const place = PLACES.find(({ id }) => id === query.get('place'))?.id;
  const sender = /^[0-9a-f]{16}$/.exec(query.get('sender') ?? '')?.[0];
  const day = dayOf(query.get('day') ?? '', days);
  const hour = /^(?:1?\d|2[0-3])$/.exec(query.get('hour') ?? '')?.[0];
  const read: Selection = {
    ...(tier === 'none' ? { tier: '' } : tier !== null && KNOWN.has(tier) ? { tier } : {}),
    ...(place === undefined ? {} : { place }),
    ...(sender === undefined ? {} : { sender }),
    ...(day === undefined
      ? query.get('days') === '7'
        ? { week: true }
        : {}
      : { day, ...(hour === undefined ? {} : { hour: Number(hour) }) }),
  };
  return Object.keys(read).length === 0 ? null : read;
}

/** The span of a selection: its hour, its day, its week, or every day the page counts. */
export function spanOf(
  { week, day, hour }: Selection,
  days: readonly number[],
  now: number,
): readonly [number, number] {
  if (day === undefined) return [days.at(week === true ? -7 : 0) ?? midnight(now), now + 1];
  if (hour === undefined) return [day, dayAfter(day)];
  const start = new Date(day).setHours(hour);
  return [start, start + HOUR];
}
