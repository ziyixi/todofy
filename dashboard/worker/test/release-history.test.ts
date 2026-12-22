/**
 * The two weeks' releases (src/release-history.ts): what is kept of history.json, by which day, and what
 * GetReleaseHistory answers from it. Synthetic values.
 */
import { ReleaseHistorySchema } from '@ziyixi/proto/dashboard/ui/v1/release_history_pb';
import { describe, expect, it } from 'vitest';
import { parseHistory, releaseHistoryView } from '../src/release-history.ts';
import { expectWire } from './wire-conformance.ts';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const sha = (index: number) => index.toString(16).padStart(40, '0');
const OPAQUE = '0123456789abcdef';
const OTHER = 'fedcba9876543210';

const FILE = {
  format: 'release-history-v1',
  commits: [
    {
      source: sha(2),
      merged_at: '2026-12-15T23:00:00Z',
      checked_at: '2026-12-15T23:20:00Z',
      units: { links: '2026-12-15T23:40:00Z', tasks: '2026-12-16T00:05:00Z', [OPAQUE]: '2026-12-16T00:10:00Z' },
      attempts: { tasks: 2 },
      run: 'https://example.test/runs/1',
    },
    { source: sha(1), merged_at: null, checked_at: null, units: { [OTHER]: '2026-12-14T08:00:00Z' } },
    { source: 'not a commit', units: { links: '2026-12-14T08:00:00Z' } },
    { source: sha(3), units: { 'Not A Unit': '2026-12-14T08:00:00Z', links: 'yesterday' } },
  ],
};

describe('history.json', () => {
  it('is kept by the UTC day of each commit’s newest release, without what Home does not show', () => {
    const days = parseHistory(FILE);
    expect(Object.keys(days ?? {}).sort()).toEqual(['2026-12-14', '2026-12-16']);
    expect(days?.['2026-12-16']?.[0]?.attempts).toEqual({ tasks: 2 });
    expect(JSON.stringify(days)).not.toMatch(/https?:|Not A Unit/);
  });

  it('is refused in another format', () => {
    expect(parseHistory({ format: 'release-history-v2', commits: [] })).toBeNull();
    expect(parseHistory(null)).toBeNull();
  });
});

describe('GetReleaseHistory', () => {
  it('lists the newest release first, a private unit by its entry or by its opaque name', () => {
    const view = releaseHistoryView(parseHistory(FILE) ?? {}, [{ id: OPAQUE, entry: 'sample' }], NOW);
    expectWire(ReleaseHistorySchema, view);
    expect(view).toEqual({
      name: 'releaseHistory',
      generated_at: '2026-12-16T12:00:00.000Z',
      commits: [
        {
          source: sha(2),
          merged_at: '2026-12-15T23:00:00.000Z',
          checked_at: '2026-12-15T23:20:00.000Z',
          units: [
            { unit: 'links', live_at: '2026-12-15T23:40:00.000Z', attempt: 1 },
            { unit: 'tasks', live_at: '2026-12-16T00:05:00.000Z', attempt: 2 },
            { unit: 'sample', live_at: '2026-12-16T00:10:00.000Z', attempt: 1 },
          ],
        },
        {
          source: sha(1),
          merged_at: null,
          checked_at: null,
          units: [{ unit: 'private-fedcba98', live_at: '2026-12-14T08:00:00.000Z', attempt: 1 }],
        },
      ],
    });
  });
});
