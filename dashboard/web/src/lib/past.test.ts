import { describe, expect, it, vi } from 'vitest';
import { healthy, NOW, registry } from '../test/fixtures';
import { appRecord, itemSummary } from '../test/ops-fixtures';
import { releaseHistory } from '../test/overview-fixtures';
import {
  backupRuns,
  dayIndex,
  handled,
  itemRun,
  operationRuns,
  releaseRun,
  releasesByEntry,
  troubledHours,
} from './past';
import { lastDays } from './overview';

// The tests' zone is Asia/Shanghai: NOW is 01:00 on 9-30 there.
const at = (iso: string): number => Date.parse(iso);
const HOUR = 3_600_000;
const REG = registry();

describe('an app’s two weeks', () => {
  it('draw an item from its start to its end, quiet once it is over, else by what it costs the owner', () => {
    const pick = vi.fn();
    const open = itemRun(REG, itemSummary({ opened_at: '2026-09-28T00:00:00Z' }), NOW, pick);
    expect([open.from, open.to, open.colour]).toEqual([at('2026-09-28T00:00:00Z'), NOW.getTime(), 'danger']);
    const later = itemRun(REG, itemSummary({ app: 'links', code: 'backup_stale' }), NOW, pick);
    expect(later.colour).toBe('warn');
    const over = itemRun(
      REG,
      itemSummary({ state: 'closed', opened_at: '2026-09-28T00:00:00Z', state_at: '2026-09-28T06:00:00Z' }),
      NOW,
      pick,
    );
    expect([over.to, over.colour]).toEqual([at('2026-09-28T06:00:00Z'), 'quiet']);
    expect(over.tip.rows?.map(({ name }) => name)).toEqual(['结果', '影响', '开始', '结束']);
  });

  it('make a release that took more than one try stand out', () => {
    const release = { unit: 'watch', at: NOW.getTime(), attempt: 1, commit: { source: '0123456789abcdef' } };
    const first = releaseRun('网页监视', release as Parameters<typeof releaseRun>[1], NOW);
    expect([first.shape, first.colour, first.tip.note]).toEqual(['dot', 1, '上线']);
    const third = releaseRun('网页监视', { ...release, attempt: 3 } as Parameters<typeof releaseRun>[1], NOW);
    expect([third.shape, third.colour, third.tip.note]).toEqual(['diamond', 'warn', '上线，第 3 次才成功']);
  });

  it('count the releases of the days shown only, though the history goes back a day further', () => {
    const history = releaseHistory();
    const [today, , last] = history.commits;
    // 9/17 is the first day shown; the history still holds 9/16.
    const before = { ...last!, units: [{ unit: 'mail-hero', live_at: '2026-09-16T15:59:00.000Z', attempt: 1 }] };
    const found = releasesByEntry(healthy().registry, { ...history, commits: [today!, last!, before] }, lastDays(NOW));
    expect(found.get('mail-hero')?.map((release) => release.commit.source)).toEqual([last!.source, today!.source]);
  });

  it('draw every run of its operations, one that was refused as trouble', () => {
    const [operation] = appRecord('mail-hero').operations;
    const run = {
      run_id: 'op-synthetic-1',
      via: 'home' as const,
      item: null,
      code: null,
      at: '2026-09-28T09:00:00Z',
      finished_at: null,
    };
    const runs = operationRuns(
      [
        {
          ...operation!,
          runs: [
            { ...run, state: 'refused' },
            { ...run, state: 'succeeded' },
          ],
        },
      ],
      NOW,
    );
    expect(runs.map(({ shape, colour }) => [shape, colour])).toEqual([
      ['diamond', 'danger'],
      ['dot', 5],
    ]);
  });

  it('know a backup by what is told of it, and mark one that could not be read back', () => {
    const time = '2026-09-29T03:10:00Z';
    expect(backupRuns(null, undefined, NOW)).toEqual([]);
    expect(backupRuns(time, undefined, NOW).map(({ tip }) => tip.title)).toEqual(['完整备份']);
    const told = (result: 'passed' | 'failed') =>
      backupRuns(
        time,
        {
          entry: 'mail-hero',
          status_at: null,
          backup: {
            name: 'backupStatus',
            second_copy: { copy_time: time, backup_time: time },
            verification: { result, end_time: time, backup_time: time },
          },
        },
        NOW,
      ).map(({ tip, colour }) => [tip.title, colour]);
    expect(told('passed')).toEqual([
      ['读回校验通过', 'ok'],
      ['第二副本', 4],
      ['完整备份', 1],
    ]);
    expect(told('failed')[0]).toEqual(['读回校验没有通过', 'danger']);
  });

  it('leave today out of the amounts of whole days, and say nothing of an app nothing counts', () => {
    const days = [
      { day: '2026-09-27', value: 3 },
      { day: '2026-09-28', value: 0 },
      { day: '2026-09-29', value: 1 },
    ];
    const throughput = { unit: '封', last_day: 1, last_week: 4, days, hours: [] };
    expect(handled({ ...throughput, days: days.slice(0, 2) }, 0, NOW)?.values).toEqual([3, 0]);
    expect(handled(throughput, 0, NOW)).toEqual({
      unit: '封',
      at: [at('2026-09-27T12:00:00Z'), at('2026-09-28T12:00:00Z')],
      values: [3, 0],
    });
    expect(handled(throughput, at('2026-09-28T00:00:00Z'), NOW)).toBeNull();
    expect(handled(null, 0, NOW)).toBeNull();
  });
});

describe('the days', () => {
  it('find the one a moment is on, and add up the hours that were not well', () => {
    const days = lastDays(NOW);
    expect(dayIndex(days, NOW.getTime() - 1)).toBe(13);
    expect(dayIndex(days, NOW.getTime() - 2 * HOUR)).toBe(12);
    expect(dayIndex(days, 0)).toBeNull();
    expect(
      troubledHours([
        { from: 0, to: 5 * HOUR, state: 'ok' },
        { from: 5 * HOUR, to: 7 * HOUR, state: 'warn' },
        { from: 7 * HOUR, to: 8 * HOUR, state: 'danger' },
      ]),
    ).toBe(3);
  });
});
