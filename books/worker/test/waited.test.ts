/** How long the converter's queue has waited for nothing, which Home hears as `conversion_stuck`. */
import { describe, expect, it } from 'vitest';
import { waited } from '../src/convert.ts';
import { LEASE_MS } from '../src/limits.ts';
import type { JobRow } from '../src/store.ts';

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const job = (over: Partial<JobRow> = {}): JobRow => ({
  book: 'b-1',
  queued_at: NOW - 200 * MINUTE,
  tries: 0,
  revision: 0,
  lease: '',
  lease_until: 0,
  progress: 0,
  away_since: 0,
  ...over,
});
/** A book the converter has, `ago` minutes after it last said so. */
const held = (ago: number): JobRow => job({ lease: 'l', lease_until: NOW - ago * MINUTE + LEASE_MS });
/** The minutes that `waited` gives, the converter having ended a book `seen` minutes ago. */
const minutes = (jobs: readonly JobRow[], seen = 1000): number => waited(jobs, NOW - seen * MINUTE, NOW) / MINUTE;

describe('a queue has waited', () => {
  it('for nothing when it is empty, or while the converter holds a book of it', () => {
    expect(minutes([])).toBe(0);
    expect(minutes([held(1), job()])).toBe(0);
  });

  it('since the converter was last seen: at the end of a book, or when it last renewed its hold', () => {
    expect(minutes([job()])).toBe(200);
    expect(minutes([job()], 30)).toBe(30);
    expect(minutes([held(90), job()])).toBe(90);
    expect(minutes([held(90), job()], 30)).toBe(30);
  });

  it('since nobody could read its pages, whatever the converter does meanwhile', () => {
    const away = job({ away_since: NOW - 150 * MINUTE });
    expect(minutes([away], 1)).toBe(150);
    expect(minutes([held(1), away], 1)).toBe(150);
  });
});
