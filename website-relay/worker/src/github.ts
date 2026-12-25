import { readCapped } from '@ziyixi/proto/read-capped';
import type { Env } from './env.ts';

/** How long one request of Home, or the daily one, may wait for GitHub and the website. */
export const WAIT_MS = 8000;
/** GitHub's largest answer here is 50 runs of about 11 KiB. */
const ANSWER_BYTES = 2_000_000;

export interface DispatchInputs {
  operation: 'release';
  confirmation: string;
  force_build: false;
  allow_empty: false;
  trigger: 'manual' | 'cron';
  request_id: string;
}

export const ACTIVE_STATUSES = new Set(['queued', 'in_progress', 'requested', 'waiting', 'pending']);
export interface RunSummary {
  id: number;
  attempt: number;
  status: string;
  conclusion: string | null;
  createdAt: string;
  updatedAt: string;
  requestId: string | null;
}

export function workflowApi(env: Env): string {
  return `https://api.github.com/repos/${env.GITHUB_REPOSITORY}/actions/workflows/${env.RELEASE_WORKFLOW}`;
}
export function runUrl(env: Env, id: number | string): string {
  return `https://github.com/${env.GITHUB_REPOSITORY}/actions/runs/${id}`;
}
export function githubHeaders(env: Env): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN ?? ''}`,
    'X-GitHub-Api-Version': '2026-03-10',
    'User-Agent': 'ziyixi-notion-publish',
  };
}
export function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
export function utc(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}
export function id(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * Why GitHub gave no answer: `github_permission_denied` when it refuses the token or what the token may do (it answers
 * 404 for a repository the token cannot see), `github_rate_limited` when it only asks to wait, which it also says as a
 * 403, and `github_unavailable` for its own failures.
 */
export function refusal({ status, headers }: Response): string {
  const wait = headers.get('x-ratelimit-remaining') === '0' || headers.has('retry-after');
  if (status === 429 || (status === 403 && wait)) return 'github_rate_limited';
  return status === 401 || status === 403 || status === 404 ? 'github_permission_denied' : 'github_unavailable';
}
/** Only bounded provider metadata is returned; never include a provider response in an error. */
export async function githubJson(env: Env, path: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}${path}`, {
    headers: githubHeaders(env),
    signal,
    redirect: 'manual',
  });
  if (!response.ok) throw new Error(refusal(response));
  return jsonOf(response, ANSWER_BYTES);
}
/** The JSON of an answer with at most `limit` bytes; anything else is not GitHub's answer. */
export async function jsonOf(response: Response, limit: number): Promise<unknown> {
  const bytes = await readCapped(response.body, limit);
  if (bytes === null) throw new Error('github_response_invalid');
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw new Error('github_response_invalid');
  }
}
export function parseRuns(listing: unknown): RunSummary[] {
  const rows = object(listing)?.workflow_runs;
  if (!Array.isArray(rows)) throw new Error('github_response_invalid');
  return rows
    .flatMap((row) => {
      const run = object(row);
      if (
        !run ||
        run.head_branch !== 'main' ||
        !id(run.id) ||
        !id(run.run_attempt) ||
        !utc(run.created_at) ||
        !utc(run.updated_at)
      )
        return [];
      const requestId =
        typeof run.display_title === 'string'
          ? (/\[([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\]/.exec(run.display_title)?.[1] ??
            null)
          : null;
      return [
        {
          id: run.id,
          attempt: run.run_attempt,
          status: typeof run.status === 'string' ? run.status : 'unknown',
          conclusion: typeof run.conclusion === 'string' ? run.conclusion : null,
          createdAt: run.created_at,
          updatedAt: run.updated_at,
          requestId,
        },
      ];
    })
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id);
}
// Runs leave the shared release lock in queue order, so the latest and any active run sit at the
// top of the listing; ten runs (~110 KiB of JSON) leave room for cancelled queued runs above them.
export const STATUS_RUN_PAGE = 10;
/** A request lookup must still find its run after later releases, so it reads the larger page. */
export const LOOKUP_RUN_PAGE = 50;
/** Each run is ~11 KiB of JSON; read only as many as the caller can use. */
export async function listRuns(env: Env, perPage: number, signal: AbortSignal): Promise<RunSummary[]> {
  return parseRuns(
    await githubJson(env, `/actions/workflows/${env.RELEASE_WORKFLOW}/runs?branch=main&per_page=${perPage}`, signal),
  );
}
export async function dispatch(env: Env, inputs: DispatchInputs, signal: AbortSignal): Promise<Response> {
  return fetch(`${workflowApi(env)}/dispatches`, {
    method: 'POST',
    headers: { ...githubHeaders(env), 'Content-Type': 'application/json' },
    signal,
    redirect: 'manual',
    body: JSON.stringify({ ref: 'main', inputs }),
  });
}
export function releaseInputs(env: Env, trigger: DispatchInputs['trigger'], requestId: string): DispatchInputs {
  return {
    operation: 'release',
    confirmation: `release:${env.CANONICAL_HOST}`,
    force_build: false,
    allow_empty: false,
    trigger,
    request_id: requestId,
  };
}
