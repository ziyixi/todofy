import { describe, expect, it } from 'vitest';
import { dailyTotals, runColumns, runLabels } from './drawings.ts';
import { DAY, HOUR, MINUTE, type Run } from './server.ts';

const START = new Date(2026, 9, 1).getTime();
const run = (state: Run['state'], minutes: number | null): Run => ({
  job: 'x',
  from: START,
  to: minutes === null ? null : START + minutes * MINUTE,
  state,
  failure: null,
  exitCode: null,
});

describe('chart values', () => {
  it('gives failed runs their own series and no length to a run whose end was not seen', () => {
    const runs = [run('succeeded', 5), run('failed', 2), run('unseen', null), run('running', null)];
    expect(runColumns(runs, START + 8 * MINUTE)).toEqual([
      { name: '用时', values: [5, null, null, 8] },
      { name: '失败', values: [null, 2, null, null], colour: 'danger' },
    ]);
    expect(runColumns([run('succeeded', 1)], START)).toHaveLength(1);
    expect(runColumns([run('retrying', null)], START + DAY)).toEqual([{ name: '用时', values: [null] }]);
    // One that its job gave up on failed without a length.
    expect(runColumns([run('succeeded', 1), run('failed', null)], START + DAY)).toEqual([
      { name: '用时', values: [1, null] },
      { name: '失败', values: [null, null], colour: 'danger' },
    ]);
  });
  it('labels several runs of one day by their hour', () => {
    expect(runLabels([START, START + 6 * HOUR, START + DAY])).toEqual(['10/1', '06:00', '10/2']);
  });
  it('adds a rate up per local day and leaves an unrecorded day empty', () => {
    const at = [START, START + 12 * HOUR, START + DAY];
    expect(dailyTotals(at, [2, 3, null], 10)).toEqual({ days: ['10/1', '10/2'], totals: [50, null] });
  });
});
