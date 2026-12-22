import { describe, expect, it } from 'vitest';
import { dailyState } from '../src/daily.ts';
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
const receipt = (runId: number, checkedAt: string | null): Receipt => ({
  deploymentId: runId,
  runId,
  attempt: 1,
  checkedAt,
  decision: checkedAt === null ? 'not_checked' : 'unchanged',
});
const yesterday = [ran(1, '2026-10-04T10:17:03Z')];
const failed = { conclusion: 'failure' };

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
