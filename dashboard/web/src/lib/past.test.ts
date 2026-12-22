import { describe, expect, it, vi } from 'vitest';
import { NOW } from '../test/fixtures';
import { appRecord, itemSummary } from '../test/ops-fixtures';
import { backupRuns, byDay, dayIndex, handled, itemRun, operationRuns, releaseRun, troubledHours } from './past';
import { lastDays } from './overview';

// The tests' zone is Asia/Shanghai: NOW is 01:00 on 9-30 there.
const at = (iso: string): number => Date.parse(iso);
const HOUR = 3_600_000;

describe('an app’s two weeks', () => {
  it('draw an item from its start to its end, quiet once it is over, else by how bad it is', () => {
    const pick = vi.fn();
    const open = itemRun(itemSummary({ severity: 'critical', opened_at: '2026-09-28T00:00:00Z' }), NOW, pick);
    expect([open.from, open.to, open.colour]).toEqual([at('2026-09-28T00:00:00Z'), NOW.getTime(), 'danger']);
    const over = itemRun(
      itemSummary({ state: 'closed', opened_at: '2026-09-28T00:00:00Z', state_at: '2026-09-28T06:00:00Z' }),
      NOW,
      pick,
    );
    expect([over.to, over.colour]).toEqual([at('2026-09-28T06:00:00Z'), 'quiet']);
    expect(over.tip.rows?.map(({ name }) => name)).toEqual(['现在', '轻重', '开始', '结束']);
  });

  it('make a release that took more than one try stand out', () => {
    const release = { unit: 'watch', at: NOW.getTime(), attempt: 1, commit: { source: '0123456789abcdef' } };
    const first = releaseRun('网页监视', release as Parameters<typeof releaseRun>[1], NOW);
    expect([first.shape, first.colour, first.tip.note]).toEqual(['dot', 1, '上线']);
    const third = releaseRun('网页监视', { ...release, attempt: 3 } as Parameters<typeof releaseRun>[1], NOW);
    expect([third.shape, third.colour, third.tip.note]).toEqual(['diamond', 'warn', '上线，第 3 次才成功']);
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
    expect(handled(throughput, 0)).toEqual({
      unit: '封',
      at: [at('2026-09-27T12:00:00Z'), at('2026-09-28T12:00:00Z')],
      values: [3, 0],
    });
    expect(handled(throughput, at('2026-09-28T00:00:00Z'))).toBeNull();
    expect(handled(null, 0)).toBeNull();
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

  it('hold their rows in the order given', () => {
    const rows = ['2026-09-29T16:30:00Z', '2026-09-29T15:30:00Z', '2026-09-29T01:00:00Z'];
    expect(byDay(rows, (row) => row).map(([, own]) => own.length)).toEqual([1, 2]);
  });
});
