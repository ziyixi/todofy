/**
 * src/github-actions.ts with a fake fetch: what Home asks GitHub (the next workflow in turn, and the failing workflows
 * read least recently again on each tick), what it keeps of an answer (ids, conclusion and times only), when a
 * workflow's failure is an item and when it recovers, when a scheduled workflow is overdue, the warning and backoff while
 * reads fail or are rate limited, the response bound, and nothing at all without the token. Only runs GitHub starts by
 * itself count, and a run being re-run changes nothing. Of a failed run its jobs are read once: they are named, or the
 * run only waits for a machine (run-jobs.test.ts holds the cases). Synthetic repository, token and runs.
 */
import { describe, expect, it } from 'vitest';
import {
  ACTIONS_BACKOFF_MAX_MS,
  ACTIONS_DISABLED_CODE,
  ACTIONS_ENABLED_WORKFLOWS,
  ACTIONS_JOB_READS_MAX,
  ACTIONS_MAX_RESPONSE_BYTES,
  ACTIONS_NO_RUNNER_CODE,
  ACTIONS_OVERDUE_CODE,
  ACTIONS_READS_PER_TICK,
  ACTIONS_REREADS_MAX,
  ACTIONS_RUNS_PER_PAGE,
  ACTIONS_STATES_INTERVAL_MS,
  ACTIONS_UNAVAILABLE_CODE,
  ACTIONS_WORKFLOWS,
  NO_ACTIONS,
  NO_STATES,
  actionsConditions,
  actionsResolved,
  nextWorkflow,
  pollActions,
  storedActions,
  withFailedJobs,
  workflowsInTurn,
  type ActionsDoc,
  type ActionsFetch,
} from '../src/github-actions.ts';
import { ACTIONS_CALLS_PER_TICK } from '../src/api-types.ts';
import { signature } from '../src/attention-state.ts';
import { candidates, finalizeItems, type DigestInput } from '../src/digest.ts';
import { OPS_APPS } from '../src/ops-client.ts';
import jobCases from './fixtures/run-jobs-cases.json';

const NOW = Date.parse('2026-10-01T12:00:00Z');
const MIN = 60_000;
const HOUR = 3_600_000;
const ENV = { GITHUB_REPOSITORY: 'example-owner/example-repo', GITHUB_ACTIONS_TOKEN: 'synthetic_token_0123456789' };

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

/** The run a request reads the jobs of, or null for any other read. */
const runOf = (url: string): number | null => {
  const id = /\/actions\/runs\/([0-9]+)\/jobs\?/.exec(url)?.[1];
  return id === undefined ? null : Number(id);
};
/** The jobs of a run as these tests answer them unless they are about them: GitHub does not say. */
const noJobs = (): Response => new Response('', { status: 404 });

/** A fake fetch answering `answers` in turn (the last one repeats) and recording each request but those for jobs. */
function fake(...answers: (() => Response | Promise<Response>)[]): { fetch: ActionsFetch; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: (url, init) => {
      if (runOf(url) !== null) return Promise.resolve(noJobs());
      calls.push({ url, init });
      const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
      return answer === undefined ? Promise.reject(new Error('no answer')) : Promise.resolve(answer());
    },
  };
}

/** The workflow file a request reads the runs of, or `states` for the workflows' listing. */
const fileOf = (url: string): string => /\/workflows\/([^/]+)\/runs\?/.exec(url)?.[1] ?? 'states';

/**
 * A fake fetch answering by workflow file (`states` for the listing), `rest` for any other read when given, and
 * recording each request; the reads of a run's jobs are answered by `jobs` and recorded in `asked`, by run.
 */
function byFile(
  answers: Readonly<Record<string, () => Response>>,
  rest?: () => Response,
  jobs: (run: number) => Response = noJobs,
): { fetch: ActionsFetch; calls: Call[]; asked: number[] } {
  const calls: Call[] = [];
  const asked: number[] = [];
  return {
    calls,
    asked,
    fetch: (url, init) => {
      const failed = runOf(url);
      if (failed !== null) {
        asked.push(failed);
        return Promise.resolve(jobs(failed));
      }
      calls.push({ url, init });
      const answer = answers[fileOf(url)] ?? rest;
      return answer === undefined ? Promise.reject(new Error('no answer')) : Promise.resolve(answer());
    },
  };
}

/** A states listing as GitHub answers it: every workflow of the repository, the watched ones `active` unless named. */
function statesListing(states: Readonly<Record<string, string>> = {}, omit: readonly string[] = []) {
  const files = [...ACTIONS_ENABLED_WORKFLOWS, 'infra-apply.yml'].filter((file) => !omit.includes(file));
  return () =>
    Response.json({
      total_count: files.length,
      workflows: files.map((file, index) => ({
        id: 80_000_000 + index,
        name: `Synthetic ${file}`,
        path: `.github/workflows/${file}`,
        state: states[file] ?? 'active',
        html_url: 'https://github.com/example-owner/example-repo/actions',
        badge_url: 'https://github.com/example-owner/example-repo/badge.svg',
      })),
    });
}

let created = 0;
/**
 * A listed run as GitHub answers it, with the fields Home must never keep: by default one a push started. Its id grows
 * with its time, as GitHub's do (runs of the same time by creation).
 */
function run(
  conclusion: string,
  at: number,
  patch: Record<string, unknown> = {},
): Record<string, unknown> & { readonly id: number } {
  created += 1;
  return {
    id: Math.floor(at / 1000) * 100 + (created % 100),
    name: 'Synthetic workflow',
    display_title: 'A synthetic commit title',
    event: 'push',
    head_branch: 'main',
    status: 'completed',
    conclusion,
    workflow_id: 70_000_001,
    created_at: new Date(at - 10 * MIN).toISOString(),
    updated_at: new Date(at).toISOString(),
    run_started_at: new Date(at - 5 * MIN).toISOString(),
    html_url: 'https://github.com/example-owner/example-repo/actions/runs/1',
    logs_url: 'https://api.github.com/logs',
    head_commit: { message: 'synthetic message' },
    ...patch,
  };
}

const listing =
  (...runs: Record<string, unknown>[]) =>
  () =>
    Response.json({ total_count: runs.length, workflow_runs: runs });

/** The answer for the workflows a test is not about: a push's success an hour before NOW. */
const fine = (): Response => listing(run('success', NOW - HOUR))();

/**
 * Ticks until every workflow was read at least once, each answering `answer` (fewer ticks when all are failing: those
 * read least recently are read again on every tick), and counts the workflows' states as listed at `at` (all enabled),
 * so that the runs alone are read here and in the ticks that follow.
 */
async function readAll(doc: ActionsDoc, at: number, answer: (file: string) => Response): Promise<ActionsDoc> {
  let current = doc.configured ? { ...doc, states: { ...doc.states, checked_at: at } } : doc;
  const read = new Set<string>();
  for (let i = 0; read.size < ACTIONS_WORKFLOWS.length && i < 2 * ACTIONS_WORKFLOWS.length; i++) {
    const fetch: ActionsFetch = (url) => {
      if (runOf(url) !== null) return Promise.resolve(noJobs());
      const file = fileOf(url);
      if (file !== 'states') read.add(file);
      return Promise.resolve(file === 'states' ? statesListing()() : answer(file));
    };
    current = (await pollActions(ENV, current, at + i, fetch)).doc;
  }
  return current.configured ? { ...current, states: { ...current.states, checked_at: at } } : current;
}

describe('without the token', () => {
  it('reads nothing, keeps nothing and reports nothing', async () => {
    for (const env of [
      {},
      { GITHUB_REPOSITORY: ENV.GITHUB_REPOSITORY },
      { ...ENV, GITHUB_ACTIONS_TOKEN: '  ' },
      { ...ENV, GITHUB_REPOSITORY: 'no-slash' },
      { ...ENV, GITHUB_REPOSITORY: 'owner/../x' },
      { ...ENV, GITHUB_ACTIONS_TOKEN: 'token with space' },
    ]) {
      const { fetch, calls } = fake(listing());
      const result = await pollActions(env, NO_ACTIONS, NOW, fetch);
      expect(result).toEqual({ doc: NO_ACTIONS, calls: 0, outcome: 'not_configured' });
      expect(calls).toEqual([]);
    }
    expect(actionsConditions(NO_ACTIONS, NOW)).toEqual([]);
  });

  it('drops what an earlier token read: a failure is no longer reported, but nothing says it recovered', async () => {
    const first = byFile({ 'ci.yml': listing(run('failure', NOW - HOUR)) }, fine);
    const failing = (await pollActions(ENV, NO_ACTIONS, NOW, first.fetch)).doc;
    expect(actionsConditions(failing, NOW).map((c) => c.code)).toEqual(['actions_ci_failed']);
    const removed = await pollActions(
      { GITHUB_REPOSITORY: ENV.GITHUB_REPOSITORY },
      failing,
      NOW + 30 * MIN,
      fake().fetch,
    );
    expect(removed).toEqual({ doc: NO_ACTIONS, calls: 0, outcome: 'not_configured' });
    expect(actionsConditions(removed.doc, NOW)).toEqual([]);
    expect(actionsResolved(removed.doc, 'actions_ci_failed', NOW)).toBe(false);
    expect(actionsResolved(removed.doc, ACTIONS_UNAVAILABLE_CODE, NOW)).toBe(true);
  });
});

describe('a read', () => {
  it("is a GET of each next workflow's runs on main, with the token, no redirect and a timeout", async () => {
    const { fetch, calls } = fake(listing(run('success', NOW - HOUR)));
    const result = await pollActions(ENV, NO_ACTIONS, NOW, fetch);
    // The read in turn, at most ACTIONS_REREADS_MAX failing workflows again, then more in turn: the budget's count.
    expect(ACTIONS_READS_PER_TICK).toBe(ACTIONS_REREADS_MAX + 1);
    expect(ACTIONS_CALLS_PER_TICK).toBe(ACTIONS_READS_PER_TICK + ACTIONS_JOB_READS_MAX);
    expect(result.calls).toBe(ACTIONS_READS_PER_TICK);
    expect(result.outcome).toBe('ok');
    expect(calls).toHaveLength(ACTIONS_READS_PER_TICK);
    expect(calls[0]?.url).toBe(
      'https://api.github.com/repos/example-owner/example-repo/actions/workflows/ci.yml/runs?branch=main&exclude_pull_requests=true&per_page=30',
    );
    for (const call of calls) {
      expect(call.init.method).toBe('GET');
      expect(call.init.redirect).toBe('manual');
      expect(call.init.signal).toBeInstanceOf(AbortSignal);
      expect(call.init.headers).toEqual({
        accept: 'application/vnd.github+json',
        authorization: 'Bearer synthetic_token_0123456789',
        'x-github-api-version': '2026-03-10',
        'user-agent': 'home',
      });
    }
  });

  it('takes the workflows in turn, the one read least recently first, then lists their states', async () => {
    const { fetch, calls } = fake(fine);
    let doc = NO_ACTIONS;
    const turn = ACTIONS_WORKFLOWS.length;
    // A whole turn takes a few ticks, each making all its reads, not one tick per workflow.
    const ticks = Math.ceil(turn / ACTIONS_READS_PER_TICK);
    expect(ticks).toBeLessThan(turn);
    for (let tick = 0; tick < ticks; tick++) {
      const before = calls.length;
      doc = (await pollActions(ENV, doc, NOW + tick * 30 * MIN, fetch)).doc;
      expect(calls.length - before).toBe(ACTIONS_READS_PER_TICK);
    }
    const files = calls.map((call) => new URL(call.url).pathname.split('/')[6]);
    expect(files.slice(0, turn)).toEqual(ACTIONS_WORKFLOWS.map(({ file }) => file));
    // The reads left over in the last tick go to the workflows read least recently: the first ones again.
    expect(files.slice(turn)).toEqual(
      ACTIONS_WORKFLOWS.slice(0, ticks * ACTIONS_READS_PER_TICK - turn).map(({ file }) => file),
    );
    // The generated list (config/github-workflows.toml): CI first, and the private operations' schedule only.
    expect(ACTIONS_WORKFLOWS[0]?.file).toBe('ci.yml');
    expect(calls.find((call) => fileOf(call.url) === 'private-ops.yml')?.url).toBe(
      'https://api.github.com/repos/example-owner/example-repo/actions/workflows/private-ops.yml/runs?branch=main&exclude_pull_requests=true&event=schedule&per_page=30',
    );
    // Every workflow read once: the next tick lists the workflows' states first, then reads on in turn, those read
    // least recently: none of them was read after a workflow left out.
    const read = doc;
    const states = byFile({ states: statesListing() }, fine);
    doc = (await pollActions(ENV, doc, NOW + ticks * 30 * MIN, states.fetch)).doc;
    expect(states.calls[0]?.url).toBe(
      'https://api.github.com/repos/example-owner/example-repo/actions/workflows?per_page=100',
    );
    const inTurn = states.calls.slice(1).map((call) => fileOf(call.url));
    expect(inTurn).toHaveLength(ACTIONS_READS_PER_TICK - 1);
    const checked = (file: string): number => read.workflows[file]?.checked_at ?? 0;
    const left = ACTIONS_WORKFLOWS.map(({ file }) => file).filter((file) => !inTurn.includes(file));
    expect(Math.max(...inTurn.map(checked))).toBeLessThanOrEqual(Math.min(...left.map(checked)));
    const next = fake(fine);
    await pollActions(ENV, doc, NOW + (ticks + 1) * 30 * MIN, next.fetch);
    expect(fileOf(next.calls[0]?.url ?? '')).not.toBe('states');
    expect(next.calls.map((call) => fileOf(call.url)).filter((file) => inTurn.includes(file))).toEqual([]);
  });

  it('keeps only ids, the conclusion and the times, never text, titles or URLs of the answer', async () => {
    const doc = (
      await pollActions(ENV, NO_ACTIONS, NOW, fake(listing(run('failure', NOW - HOUR, { id: 12_345_678_901 }))).fetch)
    ).doc;
    expect(doc.workflows['ci.yml']).toEqual({
      workflow_id: 70_000_001,
      checked_at: NOW,
      // Its jobs were asked for and not told.
      run: { run_id: 12_345_678_901, conclusion: 'failure', completed_at: NOW - HOUR, jobs: null },
      failing_since: NOW - HOUR,
      unassigned_since: null,
      // When GitHub created the run, and Home's first read of the workflow.
      started_at: NOW - HOUR - 10 * MIN,
      watched_since: NOW,
    });
    const text = JSON.stringify(doc);
    for (const word of ['https:', 'github.com', 'synthetic', 'title', 'message', 'Synthetic'])
      expect(text).not.toContain(word);
  });

  it('reads a full page as GitHub sends it, larger than the old 256 KiB bound', async () => {
    // Long head commit messages can bring a full page close to the byte limit.
    const message = 'A long synthetic commit description. '.repeat(800);
    const runs = Array.from({ length: ACTIONS_RUNS_PER_PAGE }, (_unused, n) =>
      run('success', NOW - (n + 1) * MIN, { head_commit: { message } }),
    );
    const size = JSON.stringify({ total_count: runs.length, workflow_runs: runs }).length;
    expect(size).toBeGreaterThan(256 * 1024);
    expect(size).toBeLessThan(ACTIONS_MAX_RESPONSE_BYTES);
    const result = await pollActions(ENV, NO_ACTIONS, NOW, fake(listing(...runs)).fetch);
    expect(result.outcome).toBe('ok');
    expect(result.doc.workflows['ci.yml']?.run?.conclusion).toBe('success');
  });

  it('takes the newest decisive run, passing over cancelled, skipped and other conclusions, and rows that are not completed runs on main', async () => {
    const decisive = run('success', NOW - 3 * HOUR);
    const page = listing(
      run('cancelled', NOW - HOUR),
      run('skipped', NOW - HOUR),
      run('failure', NOW - HOUR, { head_branch: 'feature' }),
      run('failure', NOW - HOUR, { status: 'in_progress' }),
      decisive,
    );
    const doc = (await pollActions(ENV, NO_ACTIONS, NOW, fake(page).fetch)).doc;
    expect(doc.workflows['ci.yml']?.run).toEqual({
      run_id: decisive.id,
      conclusion: 'success',
      completed_at: NOW - 3 * HOUR,
    });
    // Malformed rows are passed over too: a bad id, an unknown conclusion, a time that is not one.
    const odd = listing(
      run('failure', NOW - HOUR, { id: -1 }),
      run('mystery', NOW - HOUR),
      run('failure', NOW - HOUR, { updated_at: 'yesterday' }),
      run('failure', NOW - HOUR, { workflow_id: '7' }),
    );
    const kept = (await pollActions(ENV, doc, NOW + 2 * HOUR, fake(odd).fetch)).doc;
    // ci.yml was read in the first tick, so these reads are the next workflows': none found a decisive run, nor a start.
    const unread = ACTIONS_WORKFLOWS[ACTIONS_READS_PER_TICK]?.file ?? '';
    expect(doc.workflows[unread]).toBeUndefined();
    expect(kept.workflows[unread]).toEqual({
      workflow_id: null,
      checked_at: NOW + 2 * HOUR,
      run: null,
      failing_since: null,
      unassigned_since: null,
      started_at: null,
      watched_since: NOW + 2 * HOUR,
    });
    expect(kept.workflows['ci.yml']).toEqual(doc.workflows['ci.yml']);
  });
});

describe('a failed run', () => {
  it('is an item of the workflow until a later run succeeds', async () => {
    const failed = run('timed_out', NOW - 2 * HOUR);
    const doc = await readAll(NO_ACTIONS, NOW, listing(failed, run('success', NOW - 5 * HOUR)));
    const conditions = actionsConditions(doc, NOW);
    expect(conditions).toEqual(
      ACTIONS_WORKFLOWS.map(({ code }) => ({
        source: 'dashboard',
        code,
        severity: 'warning',
        metrics: { timed_out: 1, run_id: failed.id, workflow_id: 70_000_001 },
        since: new Date(NOW - 2 * HOUR).toISOString(),
      })),
    );
    for (const { code } of ACTIONS_WORKFLOWS) expect(actionsResolved(doc, code, NOW)).toBe(false);
    // A later success of one workflow resolves that one only. Each tick reads the one in turn and the
    // ACTIONS_REREADS_MAX failing ones read least recently, so every failing workflow is read again within a few ticks.
    const later = byFile(
      Object.fromEntries(
        ACTIONS_WORKFLOWS.map(({ file }) => [
          file,
          file === 'ci.yml' ? listing(run('success', NOW + 30 * MIN), failed) : listing(failed),
        ]),
      ),
    );
    let recovered = doc;
    for (let tick = 0; tick < Math.ceil(ACTIONS_WORKFLOWS.length / ACTIONS_READS_PER_TICK); tick++) {
      const before = later.calls.length;
      recovered = (await pollActions(ENV, recovered, NOW + HOUR + tick * 30 * MIN, later.fetch)).doc;
      expect(later.calls.length - before).toBe(ACTIONS_READS_PER_TICK);
    }
    expect(new Set(later.calls.map((call) => fileOf(call.url)))).toEqual(
      new Set(ACTIONS_WORKFLOWS.map(({ file }) => file)),
    );
    expect(actionsConditions(recovered, NOW).map((c) => c.code)).toEqual(
      ACTIONS_WORKFLOWS.filter(({ file }) => file !== 'ci.yml').map(({ code }) => code),
    );
    expect(actionsResolved(recovered, 'actions_ci_failed', NOW)).toBe(true);
    expect(actionsResolved(recovered, 'actions_reconcile_failed', NOW)).toBe(false);
    expect(actionsResolved(recovered, 'actions_unknown_failed', NOW)).toBe(false);
  });

  it('dates its item from the first failure after the last success, also across reads', async () => {
    const page = listing(
      run('failure', NOW - HOUR),
      run('startup_failure', NOW - 3 * HOUR),
      run('success', NOW - 6 * HOUR),
    );
    const first = (await pollActions(ENV, NO_ACTIONS, NOW, fake(page).fetch)).doc;
    expect(first.workflows['ci.yml']?.failing_since).toBe(NOW - 3 * HOUR);
    // A later page of failures only: the start stays the earlier one.
    const later = await readAll(
      first,
      NOW + HOUR,
      listing(run('failure', NOW + 30 * MIN), run('failure', NOW - 10 * MIN)),
    );
    expect(later.workflows['ci.yml']?.failing_since).toBe(NOW - 3 * HOUR);
    expect(actionsConditions(later, NOW)[0]?.since).toBe(new Date(NOW - 3 * HOUR).toISOString());
    // A success the reads missed: the failures that followed it are a new start, so a new occurrence.
    const restarted = await readAll(
      later,
      NOW + 3 * HOUR,
      listing(run('failure', NOW + 2 * HOUR), run('success', NOW + 90 * MIN)),
    );
    expect(restarted.workflows['ci.yml']?.failing_since).toBe(NOW + 2 * HOUR);
    const [before, after] = [actionsConditions(later, NOW)[0], actionsConditions(restarted, NOW)[0]];
    if (before === undefined || after === undefined) throw new Error('missing condition');
    expect(signature(after)).not.toBe(signature(before));
    // Another failed run of the same failures changes the run id, not the occurrence.
    expect(signature({ ...before, metrics: { failure: 1, run_id: 1 } })).toBe(signature(before));
  });

  it('counts only the runs GitHub starts by itself: a dispatched run is neither a failure nor a recovery', async () => {
    const failed = run('failure', NOW - 2 * HOUR, { event: 'schedule' });
    const failing = await readAll(NO_ACTIONS, NOW, listing(failed, run('success', NOW - 5 * HOUR)));
    expect(actionsConditions(failing, NOW).map((c) => c.code)).toEqual(ACTIONS_WORKFLOWS.map(({ code }) => code));
    // One app's deploy or a reconcile `record` dispatched on main succeeds later: the failure stays.
    const dispatched = await readAll(
      failing,
      NOW + HOUR,
      listing(run('success', NOW + 30 * MIN, { event: 'workflow_dispatch' }), failed),
    );
    // Read again (within the few ticks the re-reads take), it keeps what it had.
    expect(dispatched.workflows['ci.yml']?.checked_at).toBeGreaterThanOrEqual(NOW + HOUR);
    expect(dispatched.workflows['ci.yml']).toEqual({
      ...failing.workflows['ci.yml'],
      checked_at: dispatched.workflows['ci.yml']?.checked_at,
    });
    expect(actionsConditions(dispatched, NOW)).toEqual(actionsConditions(failing, NOW));
    for (const { code } of ACTIONS_WORKFLOWS) expect(actionsResolved(dispatched, code, NOW)).toBe(false);
    // A dispatched failure after a success opens nothing, nor does a run of another event or of none.
    const ok = run('success', NOW - 3 * HOUR, { event: 'workflow_run' });
    const quiet = await readAll(
      NO_ACTIONS,
      NOW,
      listing(
        run('failure', NOW - HOUR, { event: 'workflow_dispatch' }),
        run('failure', NOW - HOUR, { event: 'repository_dispatch' }),
        run('failure', NOW - HOUR, { event: undefined }),
        ok,
      ),
    );
    expect(quiet.workflows['ci.yml']?.run).toEqual({
      run_id: ok.id,
      conclusion: 'success',
      completed_at: NOW - 3 * HOUR,
    });
    expect(actionsConditions(quiet, NOW)).toEqual([]);
  });

  it('finds the last decisive reconcile behind a page of skipped triggers', async () => {
    const failed = run('failure', NOW - HOUR, { event: 'workflow_run' });
    const skipped = Array.from({ length: 29 }, (_, i) =>
      run('skipped', NOW - (i + 1) * MIN, { event: 'workflow_run' }),
    );
    const doc = await readAll(NO_ACTIONS, NOW, (file) =>
      file === 'personal-cloud-reconcile.yml' ? listing(...skipped, failed)() : fine(),
    );
    expect(doc.workflows['personal-cloud-reconcile.yml']?.run?.run_id).toBe(failed.id);
    expect(actionsConditions(doc, NOW).map((item) => item.code)).toEqual(['actions_reconcile_failed']);
  });

  it('counts the reconcile check a job token dispatches, never a dispatch by a person', async () => {
    const failed = run('failure', NOW - 2 * HOUR, { event: 'workflow_run' });
    const failing = await readAll(NO_ACTIONS, NOW, listing(failed));
    const bot = { event: 'workflow_dispatch', triggering_actor: { login: 'github-actions[bot]', id: 41_898_282 } };
    // A person's dispatch, or one without an actor, still changes nothing.
    for (const patch of [
      { event: 'workflow_dispatch', triggering_actor: { login: 'example-owner' } },
      { event: 'workflow_dispatch', triggering_actor: null },
      { event: 'workflow_dispatch', triggering_actor: 'github-actions[bot]' },
      { event: 'repository_dispatch', triggering_actor: bot.triggering_actor },
    ]) {
      const read = await readAll(failing, NOW + HOUR, listing(run('success', NOW + 30 * MIN, patch), failed));
      expect(actionsConditions(read, NOW)).toEqual(actionsConditions(failing, NOW));
    }
    // Infra auto apply's check after its apply recovers the reconcile item, and its failure opens one.
    const recovered = await readAll(failing, NOW + HOUR, listing(run('success', NOW + 30 * MIN, bot), failed));
    expect(actionsConditions(recovered, NOW)).toEqual([]);
    const reopened = await readAll(NO_ACTIONS, NOW, listing(run('failure', NOW - HOUR, bot)));
    expect(actionsConditions(reopened, NOW).map((c) => c.code)).toEqual(ACTIONS_WORKFLOWS.map(({ code }) => code));
    // Nothing of the actor is kept.
    expect(JSON.stringify(recovered)).not.toContain('github-actions');
  });

  it('stays while its failed run is re-run, and keeps its occurrence when the re-run fails again', async () => {
    const before = run('success', NOW - 5 * HOUR);
    const failed = run('failure', NOW - 2 * HOUR);
    const failing = await readAll(NO_ACTIONS, NOW, listing(failed, before));
    const [first] = actionsConditions(failing, NOW);
    if (first === undefined) throw new Error('missing condition');
    // A re-run keeps the run's id but leaves the completed runs until it ends: the page's newest is the older success.
    const rerunning = await readAll(failing, NOW + HOUR, listing(before));
    // Read again (within the few ticks the re-reads take), it keeps what it had.
    expect(rerunning.workflows['ci.yml']?.checked_at).toBeGreaterThanOrEqual(NOW + HOUR);
    expect(rerunning.workflows['ci.yml']).toEqual({
      ...failing.workflows['ci.yml'],
      checked_at: rerunning.workflows['ci.yml']?.checked_at,
    });
    expect(actionsConditions(rerunning, NOW)).toEqual(actionsConditions(failing, NOW));
    expect(actionsResolved(rerunning, 'actions_ci_failed', NOW)).toBe(false);
    // It fails again, the same run with a later time: the item keeps its start, so its occurrence.
    const again = await readAll(
      rerunning,
      NOW + 2 * HOUR,
      listing(run('failure', NOW + 90 * MIN, { id: failed.id }), before),
    );
    expect(again.workflows['ci.yml']?.failing_since).toBe(NOW - 2 * HOUR);
    const [second] = actionsConditions(again, NOW);
    if (second === undefined) throw new Error('missing condition');
    expect(signature(second)).toBe(signature(first));
    // So too when a newer run failed while the first, being re-run, was off the page.
    const newer = await readAll(failing, NOW + 2 * HOUR, listing(run('failure', NOW + 90 * MIN), before));
    expect(newer.workflows['ci.yml']?.failing_since).toBe(NOW - 2 * HOUR);
    // The re-run's success recovers.
    const fixed = await readAll(
      again,
      NOW + 3 * HOUR,
      listing(run('success', NOW + 150 * MIN, { id: failed.id }), before),
    );
    expect(actionsConditions(fixed, NOW)).toEqual([]);
    expect(actionsResolved(fixed, 'actions_ci_failed', NOW)).toBe(true);
  });

  it('is not opened by an older failure while the successful latest run is re-run', async () => {
    const older = run('failure', NOW - 5 * HOUR);
    const latest = run('success', NOW - 2 * HOUR);
    const ok = await readAll(NO_ACTIONS, NOW, listing(latest, older));
    expect(actionsConditions(ok, NOW)).toEqual([]);
    const rerunning = await readAll(ok, NOW + HOUR, listing(older));
    expect(rerunning.workflows['ci.yml']?.run?.run_id).toBe(latest.id);
    expect(actionsConditions(rerunning, NOW)).toEqual([]);
  });

  it("reaches the digest as Home's own warning", async () => {
    const failed = run('failure', NOW - HOUR);
    const doc = (await pollActions(ENV, NO_ACTIONS, NOW, byFile({ 'ci.yml': listing(failed) }, fine).fetch)).doc;
    const input: DigestInput = {
      now: NOW,
      usage: {
        configured: true,
        fresh: true,
        rows: [],
        fetched_at: NOW,
        consecutive_failures: 0,
        last_http_status: 200,
      },
      desired: { level: 'normal', reason: 'quota_normal', until: null, source: 'auto' },
      latestFinished: null,
      lastTickAt: NOW,
      guardFailures: Object.fromEntries(OPS_APPS.map((app) => [app, 0])) as DigestInput['guardFailures'],
      apps: Object.fromEntries(
        OPS_APPS.map((app) => [app, { consecutive_failures: 0, status: null, status_at: null }]),
      ) as DigestInput['apps'],
      actions: doc,
    };
    expect(finalizeItems(candidates(input), new Map(), NOW)).toEqual([
      {
        source: 'dashboard',
        code: 'actions_ci_failed',
        severity: 'warning',
        since: new Date(NOW - HOUR).toISOString(),
        metrics: { failure: 1, run_id: failed.id, workflow_id: 70_000_001 },
      },
    ]);
    // Without the document (a test that predates it), nothing.
    expect(candidates({ ...input, actions: NO_ACTIONS }).filter((c) => c.code.startsWith('actions_'))).toEqual([]);
  });
});

describe('a failing workflow', () => {
  /** Every workflow read at NOW (none failing), then again from NOW + 30 minutes, ci.yml's run having failed. */
  async function ciFailing(): Promise<{ doc: ActionsDoc; failed: ReturnType<typeof run> }> {
    const ok = await readAll(NO_ACTIONS, NOW, fine);
    const failed = run('failure', NOW + 20 * MIN);
    const doc = await readAll(ok, NOW + 30 * MIN, (file) => (file === 'ci.yml' ? listing(failed)() : fine()));
    expect(actionsConditions(doc, NOW).map((c) => c.code)).toEqual(['actions_ci_failed']);
    return { doc, failed };
  }

  it('is read again on the next tick beside the read in turn, so a later success recovers it then', async () => {
    const { doc, failed } = await ciFailing();
    // The next tick reads the workflow in turn, ci.yml again, then more in turn: a push fixed it ten minutes after.
    const turn = nextWorkflow(doc);
    expect(turn).not.toBe('ci.yml');
    const next = byFile({ 'ci.yml': listing(run('success', NOW + 30 * MIN), failed) }, fine);
    const result = await pollActions(ENV, doc, NOW + 60 * MIN, next.fetch);
    expect(result).toMatchObject({ calls: ACTIONS_READS_PER_TICK, outcome: 'ok' });
    const files = next.calls.map((call) => fileOf(call.url));
    expect(files.slice(0, 2)).toEqual([turn, 'ci.yml']);
    expect(new Set(files).size).toBe(files.length);
    expect(actionsConditions(result.doc, NOW)).toEqual([]);
    expect(actionsResolved(result.doc, 'actions_ci_failed', NOW)).toBe(true);
    // Recovered, it waits for its turn again: the tick after reads in turn only, and not ci.yml.
    const after = byFile({}, fine);
    expect((await pollActions(ENV, result.doc, NOW + 90 * MIN, after.fetch)).calls).toBe(ACTIONS_READS_PER_TICK);
    const later = after.calls.map((call) => fileOf(call.url));
    expect(later).toEqual(workflowsInTurn(result.doc).slice(0, ACTIONS_READS_PER_TICK));
    expect(later).not.toContain('ci.yml');
  });

  it('is read once a tick when its turn comes, and beside the states listing when that is due', async () => {
    const { doc, failed } = await ciFailing();
    // Its turn: ci.yml is the workflow read least recently, so it is the read in turn and not read again.
    const ci = doc.workflows['ci.yml'];
    if (ci === undefined) throw new Error('ci.yml not read');
    const turn: ActionsDoc = { ...doc, workflows: { ...doc.workflows, 'ci.yml': { ...ci, checked_at: NOW - HOUR } } };
    const own = byFile({ 'ci.yml': listing(failed) }, fine);
    // One request more: the failed run's jobs, which no read has told yet.
    expect((await pollActions(ENV, turn, NOW + HOUR, own.fetch)).calls).toBe(ACTIONS_READS_PER_TICK + 1);
    expect(own.asked).toEqual([failed.id]);
    const owned = own.calls.map((call) => fileOf(call.url));
    expect(owned[0]).toBe('ci.yml');
    expect(owned.filter((file) => file === 'ci.yml')).toHaveLength(1);
    // The states listing is due: it is the read in turn, and ci.yml is read right after it.
    const due = { ...doc, states: { ...doc.states, checked_at: NOW - ACTIONS_STATES_INTERVAL_MS } };
    const both = byFile({ states: statesListing(), 'ci.yml': listing(failed) }, fine);
    const listed = await pollActions(ENV, due, NOW + HOUR, both.fetch);
    expect(listed).toMatchObject({ calls: ACTIONS_READS_PER_TICK + 1, outcome: 'ok' });
    expect(both.calls.slice(0, 2).map((call) => fileOf(call.url))).toEqual(['states', 'ci.yml']);
    expect(listed.doc.states.checked_at).toBe(NOW + HOUR);
  });

  it('keeps the tick within ACTIONS_CALLS_PER_TICK when every workflow fails and the listing is due', async () => {
    const failing = await readAll(NO_ACTIONS, NOW, listing(run('failure', NOW - HOUR)));
    const due = { ...failing, states: { ...failing.states, checked_at: NOW - ACTIONS_STATES_INTERVAL_MS } };
    const { fetch, calls, asked } = byFile({
      states: statesListing(),
      ...Object.fromEntries(ACTIONS_WORKFLOWS.map(({ file }) => [file, listing(run('failure', NOW - HOUR))])),
    });
    const result = await pollActions(ENV, due, NOW + HOUR, fetch);
    expect(result.calls).toBe(ACTIONS_CALLS_PER_TICK);
    expect(asked).toHaveLength(ACTIONS_JOB_READS_MAX);
    expect(calls[0] === undefined ? '' : fileOf(calls[0].url)).toBe('states');
    // The failing workflows read again are those read least recently.
    const reread = calls.slice(1).map((call) => fileOf(call.url));
    expect(reread).toHaveLength(ACTIONS_REREADS_MAX);
    const checked = (file: string): number => due.workflows[file]?.checked_at ?? 0;
    const rest = ACTIONS_WORKFLOWS.map(({ file }) => file).filter((file) => !reread.includes(file));
    expect(Math.max(...reread.map(checked))).toBeLessThanOrEqual(Math.min(...rest.map(checked)));
    // The next tick takes the next ones: no failing workflow waits more than a few ticks.
    const after = await pollActions(ENV, result.doc, NOW + 90 * MIN, fetch);
    expect(after.calls).toBe(ACTIONS_CALLS_PER_TICK);
    const second = calls.slice(ACTIONS_READS_PER_TICK).map((call) => fileOf(call.url));
    expect(second.filter((file) => reread.includes(file))).toEqual([]);
  });

  it('is not read after a failed read in the same tick, which keeps what the reads before it found', async () => {
    const { doc } = await ciFailing();
    const turn = nextWorkflow(doc);
    const next = byFile({
      [turn]: listing(run('failure', NOW + 40 * MIN)),
      'ci.yml': () => new Response('', { status: 502 }),
    });
    const result = await pollActions(ENV, doc, NOW + 60 * MIN, next.fetch);
    expect(result).toMatchObject({
      calls: 3,
      outcome: 'http_502',
      doc: { consecutive_failures: 1, next_read_at: NOW + 90 * MIN, last_http_status: 502 },
    });
    // The read in turn found a new failure; ci.yml keeps what it had.
    expect(actionsConditions(result.doc, NOW).map((c) => c.code)).toEqual(
      ACTIONS_WORKFLOWS.filter(({ file }) => file === 'ci.yml' || file === turn).map(({ code }) => code),
    );
    expect(result.doc.workflows['ci.yml']).toEqual(doc.workflows['ci.yml']);
    // Backing off, the next tick reads nothing; then both failing workflows are read right after the one in turn, the
    // one read least recently first.
    expect((await pollActions(ENV, result.doc, NOW + 80 * MIN, next.fetch)).outcome).toBe('backoff');
    const following = nextWorkflow(result.doc);
    const resumed = byFile(
      {
        'ci.yml': listing(run('success', NOW + 85 * MIN)),
        [turn]: listing(run('success', NOW + 85 * MIN)),
      },
      fine,
    );
    const good = await pollActions(ENV, result.doc, NOW + 90 * MIN, resumed.fetch);
    expect(resumed.calls.slice(0, 3).map((call) => fileOf(call.url))).toEqual([following, 'ci.yml', turn]);
    expect(good.doc).toMatchObject({ consecutive_failures: 0, next_read_at: 0 });
    expect(actionsConditions(good.doc, NOW)).toEqual([]);
  });
});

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

describe('a scheduled workflow', () => {
  const scheduled = ACTIONS_WORKFLOWS.filter(({ overdue_hours: hours }) => hours > 0);
  const shortest = Math.min(...scheduled.map(({ overdue_hours: hours }) => hours));
  const late = scheduled.filter(({ overdue_hours: hours }) => hours === shortest);

  it('is overdue once GitHub has not started it for longer than its bound, and recovers with a later start', async () => {
    expect(late.length).toBeGreaterThan(0);
    const start = NOW - HOUR - 10 * MIN;
    const doc = await readAll(NO_ACTIONS, NOW, listing(run('success', NOW - HOUR)));
    const due = start + shortest * HOUR;
    expect(actionsConditions(doc, due)).toEqual([]);
    expect(actionsResolved(doc, ACTIONS_OVERDUE_CODE, due)).toBe(true);
    const at = due + HOUR;
    expect(actionsConditions(doc, at)).toEqual([
      {
        source: 'dashboard',
        code: ACTIONS_OVERDUE_CODE,
        severity: 'warning',
        metrics: {
          workflows_overdue: late.length,
          ...Object.fromEntries(late.map(({ name }) => [`${name}_hours`, shortest + 1])),
        },
        since: new Date(due).toISOString(),
      },
    ]);
    expect(actionsResolved(doc, ACTIONS_OVERDUE_CODE, at)).toBe(false);
    // A workflow without a schedule is never overdue.
    const much = actionsConditions(doc, NOW + 10_000 * HOUR)[0]?.metrics ?? {};
    expect(much.workflows_overdue).toBe(scheduled.length);
    for (const { name, overdue_hours: hours } of ACTIONS_WORKFLOWS)
      expect(Object.hasOwn(much, `${name}_hours`)).toBe(hours > 0);
    // A later start of any conclusion (a run cancelled for a newer one also shows that GitHub starts it) recovers.
    const later = byFile({
      states: statesListing(),
      ...Object.fromEntries(ACTIONS_WORKFLOWS.map(({ file }) => [file, listing(run('cancelled', at - 5 * MIN))])),
    });
    let read = doc;
    for (let tick = 0; tick <= ACTIONS_WORKFLOWS.length; tick++)
      read = (await pollActions(ENV, read, at + tick * MIN, later.fetch)).doc;
    expect(read.workflows['ci.yml']?.run?.conclusion).toBe('success');
    expect(actionsConditions(read, at + HOUR)).toEqual([]);
    expect(actionsResolved(read, ACTIONS_OVERDUE_CODE, at + HOUR)).toBe(true);
  });

  it('counts from its first read when no run GitHub started is found, and a dispatched run is none', async () => {
    const doc = await readAll(
      NO_ACTIONS,
      NOW,
      listing(run('success', NOW - HOUR, { event: 'workflow_dispatch' }), run('failure', NOW - 2 * HOUR, { id: -1 })),
    );
    for (const { file } of ACTIONS_WORKFLOWS) expect(doc.workflows[file]?.started_at).toBeNull();
    expect(actionsConditions(doc, NOW + shortest * HOUR - MIN)).toEqual([]);
    const [warning] = actionsConditions(doc, NOW + (shortest + 2) * HOUR);
    expect(warning?.code).toBe(ACTIONS_OVERDUE_CODE);
    expect(warning?.metrics.workflows_overdue).toBe(late.length);
    // The first read stays the start across later reads.
    const again = await readAll(doc, NOW + HOUR, listing());
    expect(again.workflows['ci.yml']?.watched_since).toBe(doc.workflows['ci.yml']?.watched_since);
  });

  it('is not judged before a read, nor without the token', async () => {
    expect(actionsConditions(NO_ACTIONS, NOW + 10_000 * HOUR)).toEqual([]);
    expect(actionsResolved(NO_ACTIONS, ACTIONS_OVERDUE_CODE, NOW)).toBe(false);
    const one = (await pollActions(ENV, NO_ACTIONS, NOW, fake(listing()).fetch)).doc;
    const named = actionsConditions(one, NOW + 10_000 * HOUR)[0]?.metrics ?? {};
    // Only the first tick's workflows were read: those of them with a schedule count from that read, the others not.
    const read = ACTIONS_WORKFLOWS.slice(0, ACTIONS_READS_PER_TICK).filter(({ overdue_hours: hours }) => hours > 0);
    expect(read.length).toBeLessThan(scheduled.length);
    expect(named).toEqual({
      workflows_overdue: read.length,
      ...Object.fromEntries(read.map(({ name }) => [`${name}_hours`, 10_000])),
    });
  });
});

describe('the workflows that must stay enabled', () => {
  async function allRead(): Promise<ActionsDoc> {
    return { ...(await readAll(NO_ACTIONS, NOW, listing(run('success', NOW - HOUR)))), states: NO_STATES };
  }

  it('warns while one is disabled or missing, keeping only which, and recovers when all are enabled again', async () => {
    let doc = await allRead();
    expect(doc.states).toEqual(NO_STATES);
    const first = await pollActions(
      ENV,
      doc,
      NOW + HOUR,
      byFile({ states: statesListing({ 'private-ops.yml': 'disabled_manually' }, ['vps-drill.yml']) }, fine).fetch,
    );
    expect(first.outcome).toBe('ok');
    doc = first.doc;
    expect(doc.states).toEqual({
      checked_at: NOW + HOUR,
      disabled: ['private-ops.yml', 'vps-drill.yml'],
      disabled_since: NOW + HOUR,
    });
    // Nothing of the answer but the files named here: no ids, names or URLs.
    expect(JSON.stringify(doc)).not.toContain('Synthetic');
    expect(JSON.stringify(doc)).not.toContain('https://');
    expect(actionsConditions(doc, NOW)).toEqual([
      {
        source: 'dashboard',
        code: ACTIONS_DISABLED_CODE,
        severity: 'warning',
        metrics: { workflows_disabled: 2 },
        since: new Date(NOW + HOUR).toISOString(),
      },
    ]);
    expect(actionsResolved(doc, ACTIONS_DISABLED_CODE, NOW)).toBe(false);
    // Not listed again before the interval: the runs go on.
    const runs = fake(listing(run('success', NOW - HOUR)));
    doc = (await pollActions(ENV, doc, NOW + 2 * HOUR, runs.fetch)).doc;
    expect(runs.calls[0]?.url).toContain('/runs?');
    // A later listing that still finds one keeps when it began; one that finds all enabled recovers.
    const later = NOW + HOUR + ACTIONS_STATES_INTERVAL_MS;
    const disabled = byFile({ states: statesListing({ 'ci.yml': 'disabled_inactivity' }) }, fine);
    doc = (await pollActions(ENV, doc, later, disabled.fetch)).doc;
    expect(doc.states).toEqual({ checked_at: later, disabled: ['ci.yml'], disabled_since: NOW + HOUR });
    const again = later + ACTIONS_STATES_INTERVAL_MS;
    doc = (await pollActions(ENV, doc, again, byFile({ states: statesListing() }, fine).fetch)).doc;
    expect(doc.states).toEqual({ checked_at: again, disabled: [], disabled_since: null });
    expect(actionsConditions(doc, NOW)).toEqual([]);
    expect(actionsResolved(doc, ACTIONS_DISABLED_CODE, NOW)).toBe(true);
  });

  it('counts a listing that fails or is not a listing as a failed read', async () => {
    const doc = await allRead();
    const notListing = await pollActions(ENV, doc, NOW + HOUR, fake(listing(run('success', NOW))).fetch);
    expect(notListing.outcome).toBe('invalid_response');
    expect(notListing.doc.states).toEqual(NO_STATES);
    expect(notListing.doc.consecutive_failures).toBe(1);
    const tooMany = await pollActions(
      ENV,
      doc,
      NOW + HOUR,
      fake(() => Response.json({ workflows: Array.from({ length: 101 }, () => ({ path: 'x', state: 'active' })) }))
        .fetch,
    );
    expect(tooMany.outcome).toBe('invalid_response');
    const refused = await pollActions(ENV, doc, NOW + HOUR, fake(() => new Response('{}', { status: 404 })).fetch);
    expect(refused.outcome).toBe('http_404');
    expect(actionsResolved(refused.doc, ACTIONS_DISABLED_CODE, NOW)).toBe(false);
  });
});

describe('failed reads', () => {
  it('warn once they keep failing, wait longer each time, and recover with the next good read', async () => {
    let bodyRead = false;
    const error = () =>
      new Response(
        new ReadableStream(
          {
            pull() {
              bodyRead = true;
            },
          },
          { highWaterMark: 0 },
        ),
        { status: 500 },
      );
    let result = await pollActions(ENV, NO_ACTIONS, NOW, fake(error).fetch);
    expect(result).toMatchObject({
      calls: 1,
      outcome: 'http_500',
      doc: { consecutive_failures: 1, next_read_at: NOW + 30 * MIN, last_http_status: 500, unavailable_since: NOW },
    });
    expect(bodyRead).toBe(false);
    expect(actionsConditions(result.doc, NOW)).toEqual([]);
    // Before its time no request goes out.
    const waiting = await pollActions(ENV, result.doc, NOW + 29 * MIN, fake(error).fetch);
    expect(waiting).toEqual({ doc: result.doc, calls: 0, outcome: 'backoff' });
    result = await pollActions(ENV, result.doc, NOW + 30 * MIN, fake(error).fetch);
    expect(result.doc).toMatchObject({ consecutive_failures: 2, next_read_at: NOW + 90 * MIN });
    expect(actionsConditions(result.doc, NOW)).toEqual([
      {
        source: 'dashboard',
        code: ACTIONS_UNAVAILABLE_CODE,
        severity: 'warning',
        metrics: { consecutive_failures: 2, http_status: 500, rate_limited: 0 },
        since: new Date(NOW).toISOString(),
      },
    ]);
    expect(actionsResolved(result.doc, ACTIONS_UNAVAILABLE_CODE, NOW)).toBe(false);
    let doc = result.doc;
    for (let i = 0; i < 8; i++) doc = (await pollActions(ENV, doc, doc.next_read_at, fake(error).fetch)).doc;
    const last = (await pollActions(ENV, doc, doc.next_read_at, fake(error).fetch)).doc;
    expect(last.next_read_at - doc.next_read_at).toBe(ACTIONS_BACKOFF_MAX_MS);
    // The warning keeps its start, so the occurrence is the same however many reads fail.
    expect(actionsConditions(last, NOW)[0]?.since).toBe(new Date(NOW).toISOString());
    const good = (await pollActions(ENV, last, last.next_read_at, fake(listing(run('success', NOW))).fetch)).doc;
    expect(good).toMatchObject({
      consecutive_failures: 0,
      next_read_at: 0,
      unavailable_since: null,
      last_http_status: 0,
      rate_limited: false,
    });
    expect(actionsConditions(good, NOW)).toEqual([]);
    expect(actionsResolved(good, ACTIONS_UNAVAILABLE_CODE, NOW)).toBe(true);
  });

  it('wait at least as long as a rate limit asks, at most the cap', async () => {
    const reset = String(Math.floor((NOW + 3 * HOUR) / 1000));
    const limited = () =>
      new Response('', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset } });
    const first = await pollActions(ENV, NO_ACTIONS, NOW, fake(limited).fetch);
    expect(first).toMatchObject({
      outcome: 'rate_limited',
      doc: { next_read_at: NOW + 3 * HOUR, rate_limited: true, last_http_status: 403 },
    });
    const retry = () => new Response('', { status: 429, headers: { 'retry-after': '120' } });
    expect((await pollActions(ENV, NO_ACTIONS, NOW, fake(retry).fetch)).doc).toMatchObject({
      next_read_at: NOW + 30 * MIN,
      rate_limited: true,
      last_http_status: 429,
    });
    const far = () => new Response('', { status: 429, headers: { 'retry-after': String(48 * 3600) } });
    expect((await pollActions(ENV, NO_ACTIONS, NOW, fake(far).fetch)).doc.next_read_at).toBe(
      NOW + ACTIONS_BACKOFF_MAX_MS,
    );
    // A 403 that is no rate limit (a token without access) is a plain failure.
    const denied = () => new Response('', { status: 403, headers: { 'x-ratelimit-remaining': '4999' } });
    expect(await pollActions(ENV, NO_ACTIONS, NOW, fake(denied).fetch)).toMatchObject({
      outcome: 'http_403',
      doc: { rate_limited: false, next_read_at: NOW + 30 * MIN },
    });
  });

  it('include a redirect, which is not followed, a network error and a timeout', async () => {
    const moved = () => new Response(null, { status: 301, headers: { location: 'https://elsewhere.example/' } });
    expect(await pollActions(ENV, NO_ACTIONS, NOW, fake(moved).fetch)).toMatchObject({
      calls: 1,
      outcome: 'http_301',
      doc: { last_http_status: 301 },
    });
    const down: ActionsFetch = () => Promise.reject(new TypeError('network down'));
    expect(await pollActions(ENV, NO_ACTIONS, NOW, down)).toMatchObject({
      outcome: 'network_error',
      doc: { last_http_status: 0, consecutive_failures: 1 },
    });
    const slow: ActionsFetch = () => Promise.reject(new DOMException('timed out', 'TimeoutError'));
    expect(await pollActions(ENV, NO_ACTIONS, NOW, slow)).toMatchObject({
      outcome: 'timeout',
      doc: { last_http_status: 0 },
    });
  });

  it('include an answer over the bound, declared or streamed, or one that is not a listing', async () => {
    let cancelled = false;
    const declared = () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { 'content-length': String(ACTIONS_MAX_RESPONSE_BYTES + 1) } },
      );
    expect(await pollActions(ENV, NO_ACTIONS, NOW, fake(declared).fetch)).toMatchObject({
      outcome: 'too_large',
      doc: { last_http_status: 200 },
    });
    expect(cancelled).toBe(true);
    const chunk = new Uint8Array(64 * 1024).fill(32);
    let sent = 0;
    const streamed = () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            sent += 1;
            controller.enqueue(chunk);
          },
        }),
      );
    expect((await pollActions(ENV, NO_ACTIONS, NOW, fake(streamed).fetch)).outcome).toBe('too_large');
    expect(sent).toBeLessThanOrEqual(ACTIONS_MAX_RESPONSE_BYTES / chunk.byteLength + 2);
    for (const body of [
      'not json',
      '[]',
      '{"workflow_runs": {}}',
      JSON.stringify({ workflow_runs: Array.from({ length: ACTIONS_RUNS_PER_PAGE + 1 }, () => run('success', NOW)) }),
    ]) {
      expect(
        (await pollActions(ENV, NO_ACTIONS, NOW, fake(() => new Response(body)).fetch)).outcome,
        body.slice(0, 20),
      ).toBe('invalid_response');
    }
  });
});

describe('the stored document', () => {
  it('reads only its own version', () => {
    expect(storedActions(null)).toEqual(NO_ACTIONS);
    expect(storedActions({ version: 2 })).toEqual(NO_ACTIONS);
    expect(storedActions('x')).toEqual(NO_ACTIONS);
    const doc = { ...NO_ACTIONS, configured: true, consecutive_failures: 3 };
    expect(storedActions(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
  });

  it('merges unblinded private workflow overdue and disabled status into Actions conditions', () => {
    const doc = {
      ...NO_ACTIONS,
      configured: true,
      states: { checked_at: NOW, disabled: [], disabled_since: null },
    };
    const demo = { name: 'private_demo_cleanup', overdue_hours: 24, observed_at: NOW - HOUR };
    const checks = [{ ...demo, finished_at: NOW - 30 * HOUR, disabled: true }];
    const items = actionsConditions(doc, NOW, checks);
    expect(items.find((item) => item.code === ACTIONS_OVERDUE_CODE)).toMatchObject({
      metrics: { workflows_overdue: 1, private_demo_cleanup_hours: 30 },
    });
    expect(items.find((item) => item.code === ACTIONS_DISABLED_CODE)).toMatchObject({
      metrics: { workflows_disabled: 1 },
    });
    expect(actionsResolved(doc, ACTIONS_OVERDUE_CODE, NOW, checks)).toBe(false);
    expect(actionsResolved(doc, ACTIONS_DISABLED_CODE, NOW, checks)).toBe(false);
    const healthy = [{ ...demo, finished_at: NOW - HOUR, disabled: false }];
    expect(actionsResolved(doc, ACTIONS_OVERDUE_CODE, NOW, healthy)).toBe(true);
    expect(actionsResolved(doc, ACTIONS_DISABLED_CODE, NOW, healthy)).toBe(true);
  });

  it('judges a private workflow overdue only by a receipt written after its bound, never by the time since an older one', () => {
    const doc = { ...NO_ACTIONS, configured: true };
    const overdue = (observed: number | null) =>
      actionsConditions(doc, NOW, [
        {
          name: 'private_demo_cleanup',
          overdue_hours: 24,
          finished_at: NOW - 100 * HOUR,
          observed_at: observed,
          disabled: false,
        },
      ]).map((item) => [item.code, item.since]);
    // The last private release was an hour after the run, or nothing dates it: the runs since then are not known.
    expect(overdue(NOW - 99 * HOUR)).toEqual([]);
    expect(overdue(NOW - 76 * HOUR)).toEqual([]);
    expect(overdue(null)).toEqual([]);
    // A release two days after the bound still knew no later run.
    expect(overdue(NOW - 28 * HOUR)).toEqual([[ACTIONS_OVERDUE_CODE, new Date(NOW - 76 * HOUR).toISOString()]]);
  });
});
