/**
 * The jobs of a failed run (src/github-actions.ts): read once, then named in its item, or the run only waits for a machine
 * of GitHub's. What an answer of GitHub's says is run-jobs.test.ts's; synthetic repository, token and runs.
 */
import { describe, expect, it } from 'vitest';
import {
  ACTIONS_NO_RUNNER_CODE,
  ACTIONS_OVERDUE_CODE,
  NO_ACTIONS,
  actionsConditions,
  actionsResolved,
  pollActions,
  withFailedJobs,
  type ActionsDoc,
} from '../src/github-actions.ts';
import jobCases from './fixtures/run-jobs-cases.json';
import { ENV, HOUR, MIN, NOW, byFile, fine, listing, noJobs, readAll, run } from './github-actions-fixture.ts';

describe('the jobs of a failed run', () => {
  const MAC = 'actions_tasks_mac_failed';
  const answerOf = (index: number) => (): Response => Response.json(jobCases.cases[index]?.answer);
  const noMachine = answerOf(0);
  const broken = answerOf(2);

  /** The Mac app's runs as GitHub lists them and one tick with its read in turn. */
  async function tick(doc: ActionsDoc, at: number, runs: ReturnType<typeof run>[], jobs: () => Response) {
    const workflow = doc.workflows['tasks-mac.yml'];
    const due: ActionsDoc = {
      ...doc,
      states: { ...doc.states, checked_at: at },
      workflows: {
        ...doc.workflows,
        ...(workflow === undefined ? {} : { 'tasks-mac.yml': { ...workflow, checked_at: 0 } }),
      },
    };
    const github = byFile({ 'tasks-mac.yml': listing(...runs) }, fine, jobs);
    return { doc: (await pollActions(ENV, due, at, github.fetch)).doc, asked: github.asked };
  }
  const start = (): Promise<ActionsDoc> =>
    readAll(NO_ACTIONS, NOW - 10 * HOUR, listing(run('success', NOW - 11 * HOUR)));

  it('are read once, and named in the item beside how many failed', async () => {
    const failed = run('failure', NOW - HOUR);
    const first = await tick(await start(), NOW, [failed], broken);
    expect(first.asked).toEqual([failed.id]);
    const [condition] = actionsConditions(first.doc, NOW);
    expect(condition).toMatchObject({ code: MAC, metrics: { failure: 1, run_id: failed.id, jobs_failed: 2 } });
    expect(withFailedJobs(actionsConditions(first.doc, NOW), first.doc)[0]).toMatchObject({
      ids: {
        failed_job: 'Build-and-test',
        failed_step: 'Run-the-tests',
        failed_job_2: 'Gate',
        failed_step_2: 'Read-the-results',
      },
    });
    // Another app's item of the same name, or another item of ours, names no job.
    const others = [
      { source: 'tasks', code: MAC },
      { source: 'dashboard', code: ACTIONS_OVERDUE_CODE },
    ];
    expect(withFailedJobs(others, first.doc)).toEqual(others);
    // The same completion is not asked about again; the same run failing once more is.
    const again = await tick(first.doc, NOW + HOUR, [failed], broken);
    expect(again.asked).toEqual([]);
    expect(again.doc.workflows['tasks-mac.yml']?.run).toEqual(first.doc.workflows['tasks-mac.yml']?.run);
    const later = { ...failed, updated_at: new Date(NOW + 90 * MIN).toISOString() };
    expect((await tick(again.doc, NOW + 2 * HOUR, [later], broken)).asked).toEqual([failed.id]);
  });

  it('that cannot be read leave the item without names, and are asked for again', async () => {
    const failed = run('failure', NOW - HOUR);
    const unread = await tick(await start(), NOW, [failed], noJobs);
    expect(actionsConditions(unread.doc, NOW)).toMatchObject([
      { code: MAC, metrics: { failure: 1, run_id: failed.id } },
    ]);
    expect(unread.doc.consecutive_failures).toBe(0);
    expect(withFailedJobs(actionsConditions(unread.doc, NOW), unread.doc)[0]).not.toHaveProperty('ids');
    const read = await tick(unread.doc, NOW + 30 * MIN, [failed], broken);
    expect(read.asked).toEqual([failed.id]);
    expect(actionsConditions(read.doc, NOW)[0]?.metrics.jobs_failed).toBe(2);
  });

  it('that got no machine from GitHub are a wait, not a failure, until a run gets one', async () => {
    const waiting = run('failure', NOW - 5 * HOUR);
    const first = await tick(await start(), NOW, [waiting], noMachine);
    expect(actionsConditions(first.doc, NOW)).toEqual([
      {
        source: 'dashboard',
        code: ACTIONS_NO_RUNNER_CODE,
        severity: 'warning',
        metrics: { workflows_waiting: 1, waiting_hours: 5, tasks_mac_waiting_hours: 5 },
        since: new Date(NOW - 5 * HOUR).toISOString(),
      },
    ]);
    expect(actionsResolved(first.doc, ACTIONS_NO_RUNNER_CODE, NOW)).toBe(false);
    // Started again and no machine either: the wait goes on from its start, also while the jobs are not known.
    const again = { ...waiting, updated_at: new Date(NOW + HOUR).toISOString() };
    const unread = await tick(first.doc, NOW + 2 * HOUR, [again], noJobs);
    expect(actionsConditions(unread.doc, NOW + 2 * HOUR)).toMatchObject([
      { code: ACTIONS_NO_RUNNER_CODE, metrics: { waiting_hours: 7 } },
    ]);
    const second = await tick(unread.doc, NOW + 2 * HOUR, [again], noMachine);
    expect(actionsConditions(second.doc, NOW + 2 * HOUR)).toEqual(actionsConditions(unread.doc, NOW + 2 * HOUR));
    // On a machine at last: it fails by itself, or it succeeds.
    const ran = { ...waiting, updated_at: new Date(NOW + 3 * HOUR).toISOString() };
    const failed = await tick(second.doc, NOW + 4 * HOUR, [ran], broken);
    expect(actionsConditions(failed.doc, NOW + 4 * HOUR).map(({ code }) => code)).toEqual([MAC]);
    expect(actionsResolved(failed.doc, ACTIONS_NO_RUNNER_CODE, NOW)).toBe(true);
    const good = await tick(second.doc, NOW + 4 * HOUR, [{ ...ran, conclusion: 'success' }], broken);
    expect([actionsConditions(good.doc, NOW), good.asked]).toEqual([[], []]);
    expect(actionsResolved(good.doc, ACTIONS_NO_RUNNER_CODE, NOW)).toBe(true);
    expect(actionsResolved(good.doc, MAC, NOW)).toBe(true);
  });

  it('close an item opened before they were known, but not that of an earlier failure of its own', async () => {
    const waiting = run('failure', NOW - 5 * HOUR);
    const unread = await tick(await start(), NOW, [waiting], noJobs);
    expect(actionsConditions(unread.doc, NOW).map(({ code }) => code)).toEqual([MAC]);
    expect(actionsResolved(unread.doc, MAC, NOW)).toBe(false);
    const known = await tick(unread.doc, NOW, [waiting], noMachine);
    expect(actionsResolved(known.doc, MAC, NOW)).toBe(true);
    // It failed on a machine first: without a success since, that failure is not over.
    const failed = await tick(await start(), NOW - 7 * HOUR, [run('failure', NOW - 8 * HOUR)], broken);
    const after = await tick(failed.doc, NOW, [waiting], noMachine);
    expect(actionsConditions(after.doc, NOW).map(({ code }) => code)).toEqual([ACTIONS_NO_RUNNER_CODE]);
    expect(actionsResolved(after.doc, MAC, NOW)).toBe(false);
  });

  it('say nothing without the token: neither a wait nor its end', () => {
    expect(actionsResolved(NO_ACTIONS, ACTIONS_NO_RUNNER_CODE, NOW)).toBe(false);
  });
});
