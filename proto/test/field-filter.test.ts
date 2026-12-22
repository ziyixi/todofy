/** The AIP-160 subset with field restrictions (ts/field-filter.ts): what parses, and that all else is refused. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { FilterError, instantOf, parseFilter, restrictionsBy } from '../ts/field-filter.ts';
import { quoteLiteral } from '../ts/filter.ts';

const parse = (text: string) => parseFilter(text, 400);

test('literals and restrictions, with or without AND and spaces around the comparator', () => {
  expect(parse('')).toEqual({ literals: [], restrictions: [] });
  expect(parse('   ')).toEqual({ literals: [], restrictions: [] });
  expect(parse('"独立 服务"')).toEqual({ literals: ['独立 服务'], restrictions: [] });
  expect(parse("'a \\' b'")).toEqual({ literals: ["a ' b"], restrictions: [] });
  expect(parse('word self-supervised')).toEqual({ literals: ['word', 'self-supervised'], restrictions: [] });
  expect(parse('state=FAILED')).toEqual({
    literals: [],
    restrictions: [{ field: 'state', comparator: '=', value: 'FAILED', quoted: false }],
  });
  expect(parse('"x" AND delivery_state = RETRY_WAIT has_attachments=true')).toEqual({
    literals: ['x'],
    restrictions: [
      { field: 'delivery_state', comparator: '=', value: 'RETRY_WAIT', quoted: false },
      { field: 'has_attachments', comparator: '=', value: 'true', quoted: false },
    ],
  });
  expect(
    parse(
      'attempt_finish_time >= "2026-09-25T00:00:00Z" AND attempt_finish_time<"2026-09-26T00:00:00Z"',
    ).restrictions.map((item) => [item.comparator, item.value, item.quoted]),
  ).toEqual([
    ['>=', '2026-09-25T00:00:00Z', true],
    ['<', '2026-09-26T00:00:00Z', true],
  ]);
  expect(parse('receive_time <= "t" receive_time > "u"').restrictions.map((item) => item.comparator)).toEqual([
    '<=',
    '>',
  ]);
});

test.each([
  'a OR b',
  'NOT a',
  '-a',
  'a AND',
  'AND a',
  'a AND AND b',
  'state != FAILED',
  'state : FAILED',
  'a.b = c',
  'State = FAILED',
  'state =',
  '= FAILED',
  'state = = FAILED',
  'state = OR',
  'f(x)',
  '(a)',
  'a*',
  '"unterminated',
  '"a"b',
  '"\\n"',
  '""',
  '"   "',
  'state = "a"b',
  '"x" = y',
  'state = FAILED = x',
])('%s is refused', (text) => {
  expect(() => parse(text)).toThrow(FilterError);
});

test('a filter longer than its limit is refused', () => {
  expect(() => parseFilter('x'.repeat(11), 10)).toThrow(FilterError);
  expect(parseFilter('x'.repeat(10), 10).literals).toHaveLength(1);
});

describe('what a list takes', () => {
  const allowed = { state: ['='], receive_time: ['>=', '<'] } as const;
  const by = (text: string) => restrictionsBy(parse(text).restrictions, allowed);

  test('its own fields and comparators, each pair once', () => {
    const found = by('state = FAILED receive_time >= "a" receive_time < "b"');
    expect([...found.keys()]).toEqual(['state =', 'receive_time >=', 'receive_time <']);
    expect(found.get('receive_time <')?.value).toBe('b');
    for (const text of ['kind = X', 'state >= X', 'receive_time <= "a"', 'state = A state = B', 'constructor = X'])
      expect(() => by(text), text).toThrow(FilterError);
  });

  const instant = (value: string) => {
    const restriction = parse(`receive_time >= ${value}`).restrictions[0];
    if (restriction === undefined) throw new Error('no restriction');
    return new Date(instantOf(restriction)).toISOString();
  };

  test('a time is a quoted RFC 3339 instant with its zone', () => {
    expect(instant('"2026-09-25T00:00:00Z"')).toBe('2026-09-25T00:00:00.000Z');
    expect(instant('"2024-02-29T23:59:59.250-08:00"')).toBe('2024-03-01T07:59:59.250Z');
    for (const value of [
      '2026',
      '"yesterday"',
      '"2026-09-25"',
      '"2026-09-25T00:00:00"',
      '"2026-02-29T00:00:00Z"',
      '"2026-13-01T00:00:00Z"',
      '"2026-00-10T00:00:00Z"',
      '"2026-09-25T24:00:00Z"',
      '"2026-09-25T00:00:00+99:00"',
    ])
      expect(() => instant(value), value).toThrow(FilterError);
  });
});

interface Cases {
  readonly max_literals: number;
  readonly parse: readonly {
    readonly name: string;
    readonly filter: string;
    readonly literals?: readonly string[];
    readonly error?: true;
  }[];
  readonly quote: readonly { readonly name: string; readonly text: string; readonly filter: string }[];
}

// The corpus every implementation of the AIP-160 subset runs. This parser reads the same literals as ts/filter.ts and
// refuses what it refuses, but for comparisons, which it reads as restrictions on purpose: there a refusal must be a
// restriction and no literal. The literal cap is each list's, so the corpus's max_literals is applied here.
test('the shared corpus: the same literals and refusals but for restrictions, and quoted searches round-trip', () => {
  const corpus = JSON.parse(
    readFileSync(join(import.meta.dirname, '..', 'testdata', 'filter-cases.json'), 'utf8'),
  ) as Cases;
  expect(corpus.parse.length).toBeGreaterThanOrEqual(29);
  const restrictionsOnly: string[] = [];
  for (const item of corpus.parse) {
    if (item.error !== true) {
      expect(parse(item.filter), item.name).toEqual({ literals: item.literals, restrictions: [] });
      continue;
    }
    let parsed;
    try {
      parsed = parse(item.filter);
    } catch (error) {
      expect(error, item.name).toBeInstanceOf(FilterError);
      continue;
    }
    if (parsed.literals.length > corpus.max_literals) continue;
    expect(parsed.literals, item.name).toEqual([]);
    restrictionsOnly.push(item.filter);
  }
  // A new difference is a decision, not drift.
  expect(restrictionsOnly).toEqual(['year>2020']);
  for (const item of corpus.quote) {
    expect(quoteLiteral(item.text), item.name).toBe(item.filter);
    const text = item.text.trim();
    expect(parse(item.filter), item.name).toEqual({ literals: text === '' ? [] : [text], restrictions: [] });
  }
});
