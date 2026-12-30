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
import { signature } from '../src/attention-state.ts';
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
    // On a machine at last: it fails by itself, which is where its failures begin, or it succeeds.
    const ran = { ...waiting, updated_at: new Date(NOW + 3 * HOUR).toISOString() };
    const failed = await tick(second.doc, NOW + 4 * HOUR, [ran], broken);
    expect(actionsConditions(failed.doc, NOW + 4 * HOUR)).toMatchObject([{ code: MAC, since: ran.updated_at }]);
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

  it('date the last failure, which tells a repaired workflow from one that failed again, once they are read', async () => {
    const lastFailure = ({ doc }: { doc: ActionsDoc }) => actionsConditions(doc, NOW)[0]?.metrics.last_failure_ms;
    const old = run('failure', NOW - 8 * HOUR);
    const first = await tick(await start(), NOW - 7 * HOUR, [old], broken);
    expect(lastFailure(first)).toBe(NOW - 8 * HOUR - 10 * MIN);
    // The next run may have had no machine: until that is known, nothing says that the workflow failed again.
    const next = run('failure', NOW - HOUR);
    const unread = await tick(first.doc, NOW, [next, old], noJobs);
    expect(actionsConditions(unread.doc, NOW)).toMatchObject([{ code: MAC, metrics: { run_id: next.id } }]);
    expect(lastFailure(unread)).toBe(NOW - 8 * HOUR);
    const read = await tick(unread.doc, NOW, [next, old], broken);
    expect(lastFailure(read)).toBe(NOW - HOUR - 10 * MIN);
  });

  it('of a run started again are asked for until it is over, and change nothing before', async () => {
    const waiting = run('failure', NOW - 5 * HOUR);
    const unread = await tick(await start(), NOW, [waiting], noJobs);
    // Attempt 2 waits: the listing leaves the run out, and its jobs are those of an attempt that is not over.
    const queued = await tick(unread.doc, NOW, [run('success', NOW - 11 * HOUR)], answerOf(11));
    expect(queued.asked).toEqual([waiting.id]);
    expect(actionsConditions(queued.doc, NOW)).toEqual(actionsConditions(unread.doc, NOW));
    const over = await tick(queued.doc, NOW, [waiting], noMachine);
    expect(over.asked).toEqual([waiting.id]);
    expect(actionsConditions(over.doc, NOW)).toMatchObject([
      { code: ACTIONS_NO_RUNNER_CODE, metrics: { waiting_hours: 5 } },
    ]);
  });

  it('count a wait from the last success on, also when one tick reads both', async () => {
    const first = await tick(await start(), NOW - 4 * HOUR, [run('failure', NOW - 5 * HOUR)], noMachine);
    const later = run('failure', NOW - HOUR);
    const runs = [later, run('success', NOW - 2 * HOUR)];
    const second = await tick(first.doc, NOW, runs, noMachine);
    expect(actionsConditions(second.doc, NOW)).toMatchObject([
      { code: ACTIONS_NO_RUNNER_CODE, metrics: { waiting_hours: 1 }, since: later.updated_at },
    ]);
    // Without its jobs, the later run is the workflow's failure: the wait before the success says nothing of it.
    const unread = await tick(first.doc, NOW, runs, noJobs);
    expect(actionsConditions(unread.doc, NOW).map(({ code }) => code)).toEqual([MAC]);
    expect(actionsResolved(unread.doc, MAC, NOW)).toBe(false);
  });

  it('keep the start of the failures that came before a wait', async () => {
    const own = run('failure', NOW - 8 * HOUR);
    const first = await tick(await start(), NOW - 7 * HOUR, [own], broken);
    const waits = await tick(first.doc, NOW - 5 * HOUR, [run('failure', NOW - 6 * HOUR)], noMachine);
    const again = await tick(waits.doc, NOW, [run('failure', NOW - HOUR)], broken);
    expect(actionsConditions(again.doc, NOW)).toMatchObject([{ code: MAC, since: own.updated_at }]);
  });

  it('date a failure from its own run, not from earlier runs that only waited, however often they are read', async () => {
    const [older, newer] = [run('failure', NOW - 6 * HOUR), run('failure', NOW - 5 * HOUR)];
    const waits = await tick(await start(), NOW - 5.5 * HOUR, [older], noMachine);
    const wait = await tick(waits.doc, NOW - 4 * HOUR, [newer, older], noMachine);
    const own = run('failure', NOW - HOUR);
    const runs = [own, newer, older];
    const first = await tick(wait.doc, NOW, runs, broken);
    const second = await tick(first.doc, NOW + HOUR, runs, broken);
    const [one, two] = [first, second].map(({ doc }) => actionsConditions(doc, NOW)[0]);
    if (one === undefined || two === undefined) throw new Error('no condition');
    expect(one).toMatchObject({ code: MAC, since: own.updated_at });
    expect(two).toEqual(one);
    expect(signature(two)).toBe(signature(one));
  });

  it('that wait in one more workflow are a new occurrence of the same warning', async () => {
    const { doc } = await tick(await start(), NOW, [run('failure', NOW - 5 * HOUR)], noMachine);
    const mac = doc.workflows['tasks-mac.yml'];
    if (mac === undefined) throw new Error('not read');
    const both = { ...doc, workflows: { ...doc.workflows, 'deploy.yml': mac } };
    const [one, two] = [doc, both].map((each) => {
      const [condition] = actionsConditions(each, NOW);
      if (condition === undefined) throw new Error('no condition');
      return { code: condition.code, signature: signature(condition) };
    });
    expect([one?.code, two?.code]).toEqual([ACTIONS_NO_RUNNER_CODE, ACTIONS_NO_RUNNER_CODE]);
    expect(one?.signature).not.toBe(two?.signature);
  });

  /** A cancelled run that lasted 41 minutes and its jobs, by the shared cases' names; the Mac build's limit is 40. */
  const cancelled = (at: number) => run('cancelled', at, { created_at: new Date(at - 41 * MIN).toISOString() });
  const timedOut = (): Response => {
    const answer = jobCases.cases.find(({ name }) => name === 'a job was cancelled at its time limit on its machine');
    // The case's 30 minutes stand for this workflow's 40.
    return Response.json(JSON.parse(JSON.stringify(answer?.answer).replaceAll('T10:30:', 'T10:40:')));
  };
  const stopped = answerOf(jobCases.cases.findIndex(({ name }) => name.startsWith('somebody stopped the run')));

  it('that a time limit ended are a failure, although GitHub calls the run cancelled', async () => {
    const late = cancelled(NOW - HOUR);
    const { doc, asked } = await tick(await start(), NOW, [late], timedOut);
    expect(asked).toEqual([late.id]);
    expect(actionsConditions(doc, NOW)).toMatchObject([
      { code: MAC, metrics: { timed_out: 1, run_id: late.id }, since: late.updated_at },
    ]);
    expect(withFailedJobs(actionsConditions(doc, NOW), doc)[0]).toMatchObject({
      ids: { failed_job: 'Build-and-test' },
    });
    // The same completion is not asked about again, and a success after it is the end of it.
    const again = await tick(doc, NOW + HOUR, [late], timedOut);
    expect(again.asked).toEqual([]);
    expect(actionsConditions(again.doc, NOW + HOUR)).toEqual(actionsConditions(doc, NOW + HOUR));
    const good = await tick(again.doc, NOW + 2 * HOUR, [run('success', NOW + HOUR), late], timedOut);
    expect([actionsConditions(good.doc, NOW), good.asked]).toEqual([[], []]);
  });

  it('that a person or a newer run stopped change nothing, and are asked for once', async () => {
    const before = await tick(await start(), NOW - 4 * HOUR, [run('failure', NOW - 5 * HOUR)], broken);
    const ended = cancelled(NOW - HOUR);
    const passed = await tick(before.doc, NOW, [ended], stopped);
    expect(passed.asked).toEqual([ended.id]);
    expect(actionsConditions(passed.doc, NOW)).toEqual(actionsConditions(before.doc, NOW));
    expect((await tick(passed.doc, NOW + HOUR, [ended], stopped)).asked).toEqual([]);
    // Unknown jobs are asked for again; a run too short for any limit, or older than a decisive one, never.
    const unread = await tick(before.doc, NOW, [ended], noJobs);
    expect((await tick(unread.doc, NOW + HOUR, [ended], timedOut)).doc.workflows['tasks-mac.yml']?.run).toMatchObject({
      conclusion: 'timed_out',
    });
    const short = run('cancelled', NOW - HOUR, { created_at: new Date(NOW - HOUR - 9 * MIN).toISOString() });
    const later = [run('success', NOW - 30 * MIN), cancelled(NOW - HOUR)];
    for (const runs of [[short], later]) expect((await tick(await start(), NOW, runs, timedOut)).asked).toEqual([]);
  });

  it('that a time limit ended are found behind newer runs that somebody stopped', async () => {
    // Two that waited behind it and lost their place: one for longer than the shortest limit, one for less.
    const late = cancelled(NOW - 3 * HOUR);
    const long = run('cancelled', NOW - 2 * HOUR, { created_at: new Date(NOW - 2 * HOUR - 41 * MIN).toISOString() });
    const short = run('cancelled', NOW - HOUR, { created_at: new Date(NOW - HOUR - MIN).toISOString() });
    let read = 0;
    const jobs = () => ((read += 1) === 1 ? stopped() : timedOut());
    const { doc, asked } = await tick(await start(), NOW, [short, long, late], jobs);
    expect(asked).toEqual([long.id, late.id]);
    expect(actionsConditions(doc, NOW)).toMatchObject([{ code: MAC, metrics: { timed_out: 1, run_id: late.id } }]);
    // Neither is asked about again, and what is no longer listed is forgotten.
    const again = await tick(doc, NOW + HOUR, [short, long, late], jobs);
    expect(again.asked).toEqual([]);
    expect(actionsConditions(again.doc, NOW)).toEqual(actionsConditions(doc, NOW));
    expect(again.doc.workflows['tasks-mac.yml']?.passed).toHaveLength(1);
    expect((await tick(doc, NOW, [short], jobs)).doc.workflows['tasks-mac.yml']?.passed).toEqual([]);
  });

  it('of more runs than a tick reads are asked for one after the other', async () => {
    const runs = [1, 2, 3].map((hours) => cancelled(NOW - hours * HOUR));
    const first = await tick(await start(), NOW, runs, stopped);
    expect(first.asked).toEqual([runs[0]?.id, runs[1]?.id]);
    const second = await tick(first.doc, NOW, runs, stopped);
    expect(second.asked).toEqual([runs[2]?.id]);
    expect((await tick(second.doc, NOW, runs, stopped)).asked).toEqual([]);
  });

  it('of a cancelled run and of the failure before it are both read in one tick', async () => {
    const [late, own] = [cancelled(NOW - HOUR), run('failure', NOW - 3 * HOUR)];
    const { doc, asked } = await tick(
      await start(),
      NOW,
      [late, own],
      (() => {
        let read = 0;
        return () => ((read += 1) === 1 ? stopped() : broken());
      })(),
    );
    expect(asked).toEqual([late.id, own.id]);
    expect(actionsConditions(doc, NOW)).toMatchObject([{ code: MAC, metrics: { run_id: own.id, jobs_failed: 2 } }]);
  });

  it('say nothing without the token: neither a wait nor its end', () => {
    expect(actionsResolved(NO_ACTIONS, ACTIONS_NO_RUNNER_CODE, NOW)).toBe(false);
  });
});

it('reports a gate timeout even when another job had no machine', async () => {
  const previous = await readAll(NO_ACTIONS, NOW - 10 * HOUR, listing(run('success', NOW - 11 * HOUR)));
  const ci = previous.workflows['ci.yml'];
  const sample = jobCases.cases.find(({ name }) => name === 'a gate timed out after another job got no machine');
  if (!ci || !sample) throw new Error('missing CI baseline or jobs');
  const late = run('cancelled', NOW - HOUR, { created_at: new Date(NOW - HOUR - 21 * MIN).toISOString() });
  const github = byFile({ 'ci.yml': listing(late) }, fine, () => Response.json(sample.answer));
  const { doc } = await pollActions(
    ENV,
    {
      ...previous,
      states: { ...previous.states, checked_at: NOW },
      workflows: { ...previous.workflows, 'ci.yml': { ...ci, checked_at: 0 } },
    },
    NOW,
    github.fetch,
  );
  expect(actionsConditions(doc, NOW)).toMatchObject([
    { code: 'actions_ci_failed', metrics: { timed_out: 1, run_id: late.id } },
  ]);
});
