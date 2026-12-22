import { describe, expect, it } from 'vitest';
import {
  localStart,
  MAX_ZONE_SEGMENTS,
  offsetModifier,
  segmentAt,
  TimeZoneError,
  zoneFormat,
  zoneModifier,
  zoneSegments,
} from '../ts/time-zone.ts';

const DAY = 86_400_000;
const at = (text: string) => Date.parse(text);
const iso = (ms: number) => new Date(ms).toISOString();
/** A formatter that names one offset, or a different one on odd days. */
const naming = (value: (ms: number) => string) =>
  ({
    formatToParts: (ms: number) => [{ type: 'timeZoneName', value: value(ms) }],
  }) as Pick<Intl.DateTimeFormat, 'formatToParts'>;

describe('a zone over a range', () => {
  const spring = '2026-03-08T10:00:00.000Z';
  const fall = '2026-11-01T09:00:00.000Z';

  it('is one segment per offset, each change found to the minute', () => {
    for (const sample of [undefined, DAY]) {
      const zone = zoneSegments(
        zoneFormat('America/Los_Angeles'),
        at('2026-03-01T00:00:00Z'),
        at('2026-11-30T00:00:00Z'),
        sample,
      );
      expect(zone.starts.slice(1).map(iso)).toEqual([spring, fall]);
      expect(zone.offsets).toEqual([-28800, -25200, -28800]);
      expect(segmentAt(zone, at(spring) - 1)).toBe(0);
      expect(segmentAt(zone, at(spring))).toBe(1);
      expect(segmentAt(zone, at('2027-01-01T00:00:00Z'))).toBe(2);
    }
  });

  it('reads every form of an offset', () => {
    const offset = (value: string) =>
      zoneSegments(
        naming(() => value),
        0,
        DAY,
      ).offsets;
    expect(['GMT', 'GMT+00:00', 'GMT+05:45', 'GMT-07:52:58', 'GMT−07:00'].map(offset)).toEqual([
      [0],
      [0],
      [20700],
      [-28378],
      [-25200],
    ]);
    expect(() => offset('Pacific')).toThrow(TimeZoneError);
  });

  it('refuses a name that is no zone and a zone that changes too often', () => {
    for (const name of ['', 'Mars/Olympus', 'America/Los Angeles', `A${'a'.repeat(64)}`])
      expect(() => zoneFormat(name)).toThrow(TimeZoneError);
    const flipping = naming((ms) => (Math.floor(ms / DAY) % 2 ? 'GMT+01:00' : 'GMT'));
    expect(() => zoneSegments(flipping, 0, MAX_ZONE_SEGMENTS * DAY)).toThrow(TimeZoneError);
  });

  it('starts a day at local midnight, or at the first instant a clock change leaves', () => {
    const zone = zoneSegments(zoneFormat('America/Santiago'), at('2026-09-01T00:00:00Z'), at('2026-09-20T00:00:00Z'));
    expect(iso(localStart(zone, at('2026-09-05T00:00:00Z')))).toBe('2026-09-05T04:00:00.000Z');
    // 2026-09-06 begins at 01:00: midnight does not exist.
    expect(iso(localStart(zone, at('2026-09-06T00:00:00Z')))).toBe('2026-09-06T04:00:00.000Z');
    expect(iso(localStart(zone, at('2026-09-07T00:00:00Z')))).toBe('2026-09-07T03:00:00.000Z');
  });

  it('is a date modifier in SQL: one bind without a change, two more for each change', () => {
    const zone = zoneSegments(
      zoneFormat('America/Los_Angeles'),
      at('2026-03-01T00:00:00Z'),
      at('2026-11-30T00:00:00Z'),
    );
    const modifier = (fromMS: number, toMS: number) => {
      const binds: Array<string | number> = [];
      const sql = zoneModifier(zone, {
        fromMS,
        toMS,
        column: 't',
        instant: (ms) => ms / 1000,
        bind: (value) => `?${binds.push(value)}`,
      });
      return { sql, binds };
    };
    expect(modifier(at('2026-04-01T00:00:00Z'), at('2026-05-01T00:00:00Z'))).toEqual({
      sql: '?1',
      binds: ['-420 minutes'],
    });
    expect(modifier(at('2026-03-01T00:00:00Z'), at('2026-11-30T00:00:00Z'))).toEqual({
      sql: 'CASE WHEN t<?1 THEN ?2 WHEN t<?3 THEN ?4 ELSE ?5 END',
      binds: [at(spring) / 1000, '-480 minutes', at(fall) / 1000, '-420 minutes', '-480 minutes'],
    });
    // A range that ends where a segment starts has none of its rows.
    expect(modifier(at('2026-04-01T00:00:00Z'), at(fall)).sql).toBe('?1');
    expect([20700, -28378, 0].map(offsetModifier)).toEqual(['+345 minutes', '-28378 seconds', '+0 minutes']);
  });
});
