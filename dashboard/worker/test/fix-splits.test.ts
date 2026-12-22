/** The pushed splits of the private apps' directories (src/fix-splits.ts), on synthetic directories. */
import { describe, expect, it } from 'vitest';
import { FIX_SPLITS_MAX_BYTES, parseFixSplits } from '../src/fix-splits.ts';

const text = (splits: unknown, version: unknown = 1): string => JSON.stringify({ splits, version });

describe('the pushed splits', () => {
  it('are every path of each directory, however many', () => {
    const many = Array.from({ length: 900 }, (_, index) => `src/m${String(index)}.py`);
    expect(parseFixSplits(text({ 'private/demo': ['README.md', 'web'], 'private/nested/two': many }))).toEqual({
      'private/demo': ['private/demo/README.md', 'private/demo/web'],
      'private/nested/two': many.map((path) => `private/nested/two/${path}`),
    });
    expect(parseFixSplits(text({}))).toEqual({});
  });

  it('are refused whole for anything but distinct paths in a private directory', () => {
    for (const body of [
      '',
      '[]',
      text([]),
      text({}, 2),
      JSON.stringify({ splits: {} }),
      JSON.stringify({ splits: {}, version: 1, extra: true }),
      text({ 'private/demo': 'web' }),
      text({ 'private/demo': [7] }),
      text({ 'private/demo': ['web', 'web'] }),
      text({ 'private/demo': ['../tasks/a.ts'] }),
      text({ 'private/demo': [''] }),
      text({ 'private/demo': ['a b.ts'] }),
      text({ 'private/..': ['tasks'] }),
      text({ tasks: ['web'] }),
      text({ 'private/demo': ['web'], tasks: ['web'] }),
    ])
      expect(() => parseFixSplits(body), body).toThrow();
  });

  it('are refused over their bound, never cut to fit', () => {
    const body = text({ 'private/demo': ['web'] });
    expect(parseFixSplits(body.padEnd(FIX_SPLITS_MAX_BYTES))).toEqual({ 'private/demo': ['private/demo/web'] });
    expect(() => parseFixSplits(body.padEnd(FIX_SPLITS_MAX_BYTES + 1))).toThrow('limit_exceeded');
  });
});
