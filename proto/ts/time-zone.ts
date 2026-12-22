/**
 * An API's `time_zone` field (an IANA name) for a Worker that groups rows by local day or hour in SQLite (D1 or a
 * Durable Object).
 *
 *   const zone = zoneSegments(zoneFormat(request.timeZone || 'UTC'), fromMS, toMS); // TimeZoneError: INVALID_ARGUMENT
 *   const modifier = zoneModifier(zone, { fromMS, toMS, column: 'm.received_at', instant: isoOf, bind });
 *   `SELECT strftime('%Y-%m-%d', m.received_at, ${modifier}) day, count(*) ...`
 *
 * A zone over a bounded range is a few segments of one offset each. The SQL and the callers' own lists of days both
 * read local time from these, never from an Intl call per row.
 */

const MINUTE = 60_000;
const SAMPLE = 6 * 3_600_000;
/** The most segments a range may have: a zone with more offset changes within it is refused. */
export const MAX_ZONE_SEGMENTS = 8;

/** Not a zone this runtime's Intl knows, or one whose offset changes too often within the range. */
export class TimeZoneError extends Error {}

/** Segment i covers [starts[i], starts[i + 1]) in epoch ms; offsets are seconds east of UTC. */
export interface ZoneSegments {
  readonly starts: number[];
  readonly offsets: number[];
}
type OffsetFormat = Pick<Intl.DateTimeFormat, 'formatToParts'>;

/** The formatter zoneSegments reads `timeZone`'s offsets from. */
export function zoneFormat(timeZone: string): Intl.DateTimeFormat {
  if (timeZone.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(timeZone)) throw new TimeZoneError('not a time zone');
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' });
  } catch {
    throw new TimeZoneError('not a time zone');
  }
}

function offsetAt(format: OffsetFormat, ms: number): number {
  const name = format.formatToParts(ms).find((part) => part.type === 'timeZoneName')?.value ?? '';
  const parts = name.match(/^(?:GMT|UTC)(?:([+\-\u2212])(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?)?$/);
  if (!parts) throw new TimeZoneError('not an offset');
  const seconds = Number(parts[2] ?? 0) * 3600 + Number(parts[3] ?? 0) * 60 + Number(parts[4] ?? 0);
  return parts[1] && parts[1] !== '+' ? -seconds : seconds;
}

/**
 * The segments of [fromMS, toMS]. Samples every `sampleMS` (6 hours; a range of years can take a day) and searches each
 * change to the minute: O(range / sampleMS + changes x 11) Intl calls. A change that is undone between two samples is
 * not seen.
 */
export function zoneSegments(format: OffsetFormat, fromMS: number, toMS: number, sampleMS = SAMPLE): ZoneSegments {
  const first = Math.floor(fromMS / MINUTE) * MINUTE,
    last = Math.ceil(toMS / MINUTE) * MINUTE;
  const starts = [-Infinity],
    offsets = [offsetAt(format, first)];
  let known = first,
    sample = first;
  while (sample < last) {
    sample = Math.min(sample + sampleMS, last);
    const sampled = offsetAt(format, sample);
    while (sampled !== offsets.at(-1)) {
      let low = known,
        high = sample,
        highOffset = sampled;
      while (high - low > MINUTE) {
        const middle = low + Math.floor((high - low) / MINUTE / 2) * MINUTE,
          offset = offsetAt(format, middle);
        if (offset === offsets.at(-1)) low = middle;
        else {
          high = middle;
          highOffset = offset;
        }
      }
      if (starts.length >= MAX_ZONE_SEGMENTS) throw new TimeZoneError('too many offset changes');
      starts.push(high);
      offsets.push(highOffset);
      known = high;
    }
    known = sample;
  }
  return { starts, offsets };
}

/** Where segment `index` starts (ms); past the last segment, never. */
export function segmentStart(zone: ZoneSegments, index: number): number {
  return zone.starts[index] ?? Infinity;
}

/** Segment `index`'s offset in seconds east of UTC (every index segmentAt answers has one). */
export function segmentOffset(zone: ZoneSegments, index: number): number {
  return zone.offsets[index] ?? 0;
}

/** The segment an instant (ms) is in. */
export function segmentAt(zone: ZoneSegments, ms: number): number {
  let index = 0;
  while (index + 1 < zone.starts.length && segmentStart(zone, index + 1) <= ms) index++;
  return index;
}

/**
 * The first instant whose local wall clock is at or after `wall` (a local time written as if it were UTC, in ms): the
 * local midnight itself, or the first valid instant when a clock change skips it.
 */
export function localStart(zone: ZoneSegments, wall: number): number {
  for (let index = 0; ; index++) {
    const at = Math.max(segmentStart(zone, index), wall - segmentOffset(zone, index) * 1000);
    if (index + 1 === zone.starts.length || at < segmentStart(zone, index + 1)) return at;
  }
}

/** SQLite's date modifier for an offset; an offset of the time before standard zones can carry seconds. */
export function offsetModifier(offset: number): string {
  const sign = offset < 0 ? '-' : '+',
    size = Math.abs(offset);
  return size % 60 === 0 ? `${sign}${size / 60} minutes` : `${sign}${size} seconds`;
}

/** What zoneModifier writes its SQL for. */
export interface ZonedColumn {
  /** The rows' range: every row the statement reads is within [fromMS, toMS). */
  readonly fromMS: number;
  readonly toMS: number;
  /** The column that holds the rows' instants. */
  readonly column: string;
  /** An instant (ms) as that column holds it, so that `column < value` compares times. */
  readonly instant: (ms: number) => string | number;
  /** Binds a value to the statement; answers its placeholder. */
  readonly bind: (value: string | number) => string;
}

/** The SQL expression of the date modifier that turns a row's `column` into local time (strftime's last argument). */
export function zoneModifier(zone: ZoneSegments, { fromMS, toMS, column, instant, bind }: ZonedColumn): string {
  const last = segmentAt(zone, toMS - 1);
  let cases = '';
  for (let index = segmentAt(zone, fromMS); index < last; index++) {
    const until = bind(instant(segmentStart(zone, index + 1)));
    cases += ` WHEN ${column}<${until} THEN ${bind(offsetModifier(segmentOffset(zone, index)))}`;
  }
  const rest = bind(offsetModifier(segmentOffset(zone, last)));
  return cases === '' ? rest : `CASE${cases} ELSE ${rest} END`;
}
