import { describe, expect, it } from 'vitest';
import { dailyReport, dailyState } from '../src/daily.ts';
import type { RunSummary } from '../src/github.ts';
import type { Receipt } from '../src/receipts.ts';

/** A look an hour after the day's check was due. */
const NOW = Date.parse('2026-10-05T11:17:00Z');
const ran = (id: number, at: string, over: Partial<RunSummary> = {}): RunSummary => ({
  id,
  attempt: 1,
  status: 'completed',
  conclusion: 'success',
  createdAt: at,
  updatedAt: at,
  requestId: null,
  ...over,
});
const receipt = (runId: number, checkedAt: string | null, decision: Receipt['decision'] = 'unchanged'): Receipt => ({
  deploymentId: runId,
  runId,
  attempt: 1,
  checkedAt,
  decision: checkedAt === null ? 'not_checked' : decision,
});
const yesterday = [ran(1, '2026-10-04T10:17:03Z')];
const failed = { conclusion: 'failure' };

describe('the record Home shows', () => {
  it('is each day by what its runs and checks left, the newest first', () => {
    const runs = [
      ran(6, '2026-10-05T11:17:03Z', { status: 'in_progress', conclusion: null }),
      ran(5, '2026-10-05T10:17:03Z', failed),
      ran(4, '2026-10-04T12:17:03Z', failed),
      ran(3, '2026-10-04T11:17:03Z', failed),
      ran(2, '2026-10-04T10:17:03Z', failed),
      ran(1, '2026-10-03T10:17:03Z'),
    ];
    const report = dailyReport(runs, [receipt(1, '2026-10-03T10:18:00Z')], NOW);
    expect(report).toMatchObject({ name: 'jobs/website-sync', next_run_time: '2026-10-06T10:17:00.000Z' });
    // The check due today is under way; yesterday's three tries failed, and only what is due two hours ago can be late.
    expect(
      report.recent_runs?.map((run) => [run.create_time, run.state, run.attempt_count, run.error?.reason]),
    ).toEqual([
      ['2026-10-05T10:17:00.000Z', 'running', 2, undefined],
      ['2026-10-04T10:17:00.000Z', 'failed', 3, 'sync_check_failed'],
    ]);
    expect(report.late).toBe(true);
  });
  it('ends only at the first successful check and counts the earlier failed attempt', () => {
    const runs = [
      ran(4, '2026-10-05T11:05:00Z'),
      ran(3, '2026-10-05T10:35:00Z'),
      ran(2, '2026-10-05T10:17:03Z', failed),
    ];
    const checks = [
      receipt(4, '2026-10-05T11:06:00Z'),
      receipt(2, '2026-10-05T10:18:00Z'),
      receipt(3, '2026-10-05T10:36:00Z'),
      receipt(1, '2026-10-04T10:18:00Z'),
    ];
    expect(dailyReport(runs, checks, NOW).recent_runs?.[0]).toMatchObject({
      state: 'succeeded',
      attempt_count: 2,
      end_time: '2026-10-05T10:36:00.000Z',
    });
  });
  it('goes back as far as the receipts do', () => {
    const checks = [receipt(1, '2026-10-04T10:18:00Z'), receipt(0, '2026-10-02T10:18:00Z')];
    const report = dailyReport(yesterday, checks, NOW);
    expect(report.recent_runs?.map((run) => [run.create_time?.slice(0, 10), run.state])).toEqual([
      ['2026-10-05', 'queued'],
      ['2026-10-04', 'succeeded'],
      ['2026-10-03', 'failed'],
    ]);
    expect(report.recent_runs?.[1]?.end_time).toBe('2026-10-04T10:18:00.000Z');
    expect(dailyReport([], [], NOW).recent_runs).toEqual([]);
  });
  it('leaves out a past day whose runs have left the page, unless its check had nothing to publish', () => {
    const today = ran(30, '2026-10-05T10:17:03Z', { status: 'in_progress', conclusion: null });
    const tries = [2, 3, 4].map((id) => ran(id, `2026-10-04T1${id - 2}:17:03Z`, failed));
    const checks = [
      // The three runs of the 4th read a changed content and could not publish it.
      ...[2, 3, 4].map((id) => receipt(id, `2026-10-04T1${id - 2}:18:00Z`, 'changed')),
      receipt(1, '2026-10-03T10:18:00Z'),
      receipt(0, '2026-10-02T10:18:00Z', 'changed'),
    ];
    const days = (runs: RunSummary[]) =>
      dailyReport(runs, checks, NOW).recent_runs?.map((run) => [run.create_time?.slice(0, 10), run.state]);
    const pushes = Array.from({ length: 9 }, (_, index) => ran(21 + index, `2026-10-05T0${index}:20:00Z`));
    const older = [ran(1, '2026-10-03T10:17:03Z'), ran(0, '2026-10-02T10:17:03Z')];
    expect(days([today, ...tries, ...older])).toEqual([
      ['2026-10-05', 'running'],
      ['2026-10-04', 'failed'],
      ['2026-10-03', 'succeeded'],
    ]);
    expect(days([today, ...pushes])).toEqual([
      ['2026-10-05', 'running'],
      ['2026-10-03', 'succeeded'],
    ]);
  });
  it('counts no run after the day’s check as a try', () => {
    const runs = [ran(3, '2026-10-05T10:40:00Z'), ran(2, '2026-10-05T10:17:03Z'), ...yesterday];
    const checks = [
      receipt(3, '2026-10-05T10:41:00Z'),
      receipt(2, '2026-10-05T10:18:00Z'),
      receipt(1, '2026-10-04T10:18:00Z'),
    ];
    const [today] = dailyReport(runs, checks, NOW).recent_runs ?? [];
    expect(today).toMatchObject({ state: 'succeeded', attempt_count: 1, end_time: '2026-10-05T10:18:00.000Z' });
  });
});

describe('what the day still owes', () => {
  it('is a check while the last one is yesterday’s', () => {
    expect(dailyState(yesterday, [receipt(1, '2026-10-04T10:18:00Z')], NOW)).toBe('owed');
  });
  it('is nothing once a run has checked the content, whoever started it', () => {
    const runs = [ran(2, '2026-10-05T10:40:00Z'), ...yesterday];
    expect(dailyState(runs, [receipt(2, '2026-10-05T10:41:00Z')], NOW)).toBe('done');
    // A check whose run has left the page of runs that is read still counts.
    expect(dailyState(yesterday, [receipt(2, '2026-10-05T10:41:00Z')], NOW)).toBe('done');
  });
  it('keeps the completed daily check while an unrelated push runs later', () => {
    const submitted = ran(2, '2026-10-05T10:17:03Z');
    const push = ran(3, '2026-10-05T19:55:00Z', { status: 'in_progress', conclusion: null });
    const now = Date.parse('2026-10-05T20:12:00Z');
    const checks = [receipt(2, '2026-10-05T10:18:00Z'), receipt(1, '2026-10-04T10:18:00Z')];
    expect(dailyState([push, submitted], checks, now)).toBe('done');
    const report = dailyReport([push, submitted], checks, now);
    const morning = Date.parse('2026-10-06T08:44:00Z');
    expect(dailyReport([push, submitted], checks, morning).recent_runs?.[0]?.state).toBe('succeeded');
    expect(report.late).toBe(false);
    expect(report.recent_runs?.[0]).toMatchObject({
      state: 'succeeded',
      attempt_count: 1,
      end_time: '2026-10-05T10:18:00.000Z',
    });
    expect(dailyState([push], [receipt(3, '2026-10-05T20:10:00Z')], now)).toBe('under_way');
  });

  it('waits for a run that is queued or running', () => {
    const queued = ran(2, '2026-10-05T10:17:03Z', { status: 'queued', conclusion: null });
    expect(dailyState([queued, ...yesterday], [], NOW)).toBe('under_way');
  });
  it('is another run after one that failed or left no check, three in all', () => {
    const first = ran(2, '2026-10-05T10:17:03Z', failed);
    // It read the content, but could not publish what it found.
    const unpublished = [receipt(2, '2026-10-05T10:18:00Z')];
    expect(dailyState([first, ...yesterday], unpublished, NOW)).toBe('owed');
    const second = ran(3, '2026-10-05T11:17:03Z');
    expect(dailyState([second, first, ...yesterday], [receipt(3, null), ...unpublished], NOW)).toBe('owed');
    const third = ran(4, '2026-10-05T12:17:03Z', failed);
    expect(dailyState([third, second, first, ...yesterday], [], NOW)).toBe('given_up');
  });
  it('leaves a day alone that is almost over: the next check is near', () => {
    expect(dailyState(yesterday, [], Date.parse('2026-10-06T08:17:00Z'))).toBe('given_up');
    expect(dailyState(yesterday, [], Date.parse('2026-10-06T07:17:00Z'))).toBe('owed');
  });
});
