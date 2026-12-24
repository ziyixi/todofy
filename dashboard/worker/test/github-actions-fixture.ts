/**
 * GitHub's Actions API as the tests of src/github-actions.ts answer it (github-actions.test.ts, github-actions-jobs.test.ts):
 * synthetic runs, listings and a fake fetch that records what Home asks.
 */
import {
  ACTIONS_ENABLED_WORKFLOWS,
  ACTIONS_WORKFLOWS,
  pollActions,
  type ActionsDoc,
  type ActionsFetch,
} from '../src/github-actions.ts';

export const NOW = Date.parse('2026-10-01T12:00:00Z');
export const MIN = 60_000;
export const HOUR = 3_600_000;
export const ENV = {
  GITHUB_REPOSITORY: 'example-owner/example-repo',
  GITHUB_ACTIONS_TOKEN: 'synthetic_token_0123456789',
};

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

/** The run a request reads the jobs of, or null for any other read. */
export const runOf = (url: string): number | null => {
  const id = /\/actions\/runs\/([0-9]+)\/jobs\?/.exec(url)?.[1];
  return id === undefined ? null : Number(id);
};
/** The jobs of a run as these tests answer them unless they are about them: GitHub does not say. */
export const noJobs = (): Response => new Response('', { status: 404 });

/** A fake fetch answering `answers` in turn (the last one repeats) and recording each request but those for jobs. */
export function fake(...answers: (() => Response | Promise<Response>)[]): { fetch: ActionsFetch; calls: Call[] } {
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
export const fileOf = (url: string): string => /\/workflows\/([^/]+)\/runs\?/.exec(url)?.[1] ?? 'states';

/**
 * A fake fetch answering by workflow file (`states` for the listing), `rest` for any other read when given, and
 * recording each request; the reads of a run's jobs are answered by `jobs` and recorded in `asked`, by run.
 */
export function byFile(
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
export function statesListing(states: Readonly<Record<string, string>> = {}, omit: readonly string[] = []) {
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
export function run(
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

export const listing =
  (...runs: Record<string, unknown>[]) =>
  () =>
    Response.json({ total_count: runs.length, workflow_runs: runs });

/** The answer for the workflows a test is not about: a push's success an hour before NOW. */
export const fine = (): Response => listing(run('success', NOW - HOUR))();

/**
 * Ticks until every workflow was read at least once, each answering `answer` (fewer ticks when all are failing: those
 * read least recently are read again on every tick), and counts the workflows' states as listed at `at` (all enabled),
 * so that the runs alone are read here and in the ticks that follow.
 */
export async function readAll(doc: ActionsDoc, at: number, answer: (file: string) => Response): Promise<ActionsDoc> {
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
