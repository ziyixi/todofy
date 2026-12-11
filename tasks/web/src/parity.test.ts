import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { pastedTitles, PASTE_MAX } from './pasted-tasks';
import { readRepeat, repeatLabel, writeRepeat, type RepeatOptions } from './recurrence-controls';

// The shared fixtures in tasks/parity/fixtures, which the Mac app's ParityFixtureTests runs too: a behaviour change
// on one side fails here or there until the other side matches.
function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(import.meta.dirname, '../../parity/fixtures', `${name}.json`), 'utf8')) as T;
}

interface Recurrence {
  read: { rule: string; date: string; expect: Omit<Partial<RepeatOptions>, 'preserved'> & { preserved?: boolean } }[];
  write: { rule: string; date: string; interval?: number; expect: string }[];
  label: { rule: string; expect: string }[];
}

it('reads, writes and names repeat rules as the fixtures say', () => {
  const cases = fixture<Recurrence>('recurrence');
  for (const { rule, date, expect: want } of cases.read) {
    const value = readRepeat(rule, date);
    const { preserved, ...fields } = want;
    expect(value, rule).toMatchObject(fields);
    if (preserved !== undefined) expect(Boolean(value.preserved), rule).toBe(preserved);
  }
  for (const { rule, date, interval, expect: want } of cases.write) {
    const value = readRepeat(rule, date);
    expect(writeRepeat(interval === undefined ? value : { ...value, interval }), rule).toBe(want);
  }
  for (const { rule, expect: want } of cases.label) expect(repeatLabel(rule), rule).toBe(want);
});

it('splits pasted lines as the fixtures say', () => {
  const cases = fixture<{ max: number; cases: { text: string; expect: string[] }[] }>('pasted-tasks');
  expect(PASTE_MAX).toBe(cases.max);
  for (const { text, expect: want } of cases.cases) expect(pastedTitles(text)).toEqual(want);
});
