/**
 * src/run-jobs.ts: what Home keeps of the jobs of a failed run, by the cases Deploy's own judgement is held to
 * (.github/scripts/test_rerun_unassigned.py), and the ids an item names them by.
 */
import { formatMatches } from '@ziyixi/proto/wire-json';
import { file_ops_v1_ops } from '@ziyixi/proto/ops/v1/ops_pb';
import { describe, expect, it } from 'vitest';
import cases from './fixtures/run-jobs-cases.json';
import { failedJobIds, outOfTime, runJobs, RUN_JOBS_NAMED_MAX } from '../src/run-jobs.ts';

describe('the jobs of a failed run', () => {
  const LIMITS = cases.limit_minutes;

  it.each(cases.cases)('$name', ({ answer, expected, out_of_time: late }) => {
    expect(runJobs(answer, LIMITS)).toEqual(expected);
    expect(outOfTime(answer, LIMITS)).toBe(late);
    // A workflow whose jobs may run longer: nothing it ended early was at a limit.
    expect(outOfTime(answer, [60])).toBe(false);
  });

  it('are not known from an answer that is no listing of jobs', () => {
    for (const answer of [null, [], 'text', {}, { jobs: {} }, { total_count: 1, jobs: ['text'] }]) {
      expect(runJobs(answer, LIMITS), JSON.stringify(answer)).toBeNull();
      expect(outOfTime(answer, LIMITS), JSON.stringify(answer)).toBe(false);
    }
  });

  it('are named by ids an item can hold, a step only when the job came to one', () => {
    const named = cases.cases
      .map(({ answer }) => runJobs(answer, LIMITS))
      .map((jobs) => (jobs ? failedJobIds(jobs) : {}));
    expect(named[2]).toEqual({
      failed_job: 'Build-and-test',
      failed_step: 'Run-the-tests',
      failed_job_2: 'Gate',
      failed_step_2: 'Read-the-results',
    });
    expect(named[6]).toEqual({ failed_job: 'Deploy-production' });
    for (const ids of named) {
      expect(Object.keys(ids).length).toBeLessThanOrEqual(2 * RUN_JOBS_NAMED_MAX);
      for (const id of Object.values(ids)) expect(formatMatches(file_ops_v1_ops, 'RunId', id), id).toBe(true);
    }
  });
});
