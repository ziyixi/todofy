/**
 * GitHub Actions on `main` (docs/design.md §4.1): for each workflow of ACTIONS_WORKFLOWS, the workflows of this repository
 * that run on `main` without a person starting them, Home keeps the conclusion of the latest completed run there, read
 * through GitHub's REST API with the optional read-only GITHUB_ACTIONS_TOKEN (Actions read on this repository only).
 *
 * - Cost: one request per tick in turn, for the workflow read least recently (or the states listing), so each is read
 *   every few ticks, plus one for each other workflow whose kept run failed, so that its recovery shows on the next tick
 *   instead of a whole turn later: at most ACTIONS_CALLS_PER_TICK; GitHub's limit for a token is far above it. A failed
 *   read ends the tick's reads and waits longer before the next one (doubling from one tick to ACTIONS_BACKOFF_MAX_MS),
 *   and a rate limit at least as long as GitHub asks.
 * - What is kept: per workflow its id, the run id, the conclusion code and the run's time, never a title, a log, a URL or
 *   any other text of the answer, and no URL from it is ever followed (redirects are not followed either). An answer is
 *   read up to ACTIONS_MAX_RESPONSE_BYTES; a larger one is a failed read.
 * - What it reports (source `dashboard`): each workflow's own code (ACTIONS_WORKFLOWS) while its latest decisive run
 *   (success, or a failure, a timeout or a startup failure) failed, until a later one succeeds; one
 *   ACTIONS_DISABLED_CODE warning while a workflow of ACTIONS_ENABLED_WORKFLOWS is not enabled (the tick's one read
 *   lists the workflows' states every ACTIONS_STATES_INTERVAL_MS, once each workflow's runs were read); and one
 *   ACTIONS_UNAVAILABLE_CODE warning while reads keep failing. Without the token nothing is read or reported.
 * - Which runs count: only those GitHub starts by itself (SELF_EVENTS) and the reconcile check that Infra auto apply
 *   dispatches with its job token (selfStarted); a run someone dispatches is neither a failure nor a recovery.
 *
 * Pure functions and one fetch: HomeState's tick runs pollActions (state.ts) and the digest reads actionsConditions.
 */
import { HOUR_MS, MINUTE_MS, iso, parseTimestamp } from './time.ts';

/** A fetch with the parts this module uses (globalThis.fetch in production, a fake in tests). */
export type ActionsFetch = (url: string, init: RequestInit) => Promise<Response>;

/** The env this module reads: the repository (wrangler.toml, generated from config/cloud.toml) and the token secret. */
export interface ActionsEnv {
  readonly GITHUB_REPOSITORY?: string;
  readonly GITHUB_ACTIONS_TOKEN?: string;
}

/**
 * The workflows read, by file under .github/workflows/, each with the code of its item. Only workflows that run on `main`
 * by themselves (a push, a schedule, another workflow's run): one a person dispatches is watched by that person, and the
 * website's release is the relay's own evidence (website_sync_*). The private release runs in the Private lane after CI,
 * and Personal cloud reconcile reports its failures (actions_reconcile_failed).
 */
export const ACTIONS_WORKFLOWS = [
  { file: 'ci.yml', code: 'actions_ci_failed' },
  { file: 'personal-cloud-reconcile.yml', code: 'actions_reconcile_failed' },
  { file: 'content-config.yml', code: 'actions_content_config_failed' },
  // The clean-host drill (tools/vps-bootstrap/drill): weekly and on pushes to main that change the install path.
  { file: 'vps-drill.yml', code: 'actions_vps_drill_failed' },
  // The new-account drill (tools/cloud-bootstrap/account_drill.py): weekly and on pushes to main that change the
  // rebuild path.
  { file: 'account-drill.yml', code: 'actions_account_drill_failed' },
  // The code repositories' daily backup into Dropbox and its restore drill (tools/code-backup); Storage also reports a
  // missing one (code_backup_stale), which needs nothing from GitHub.
  { file: 'code-backup.yml', code: 'actions_code_backup_failed' },
  // The automatic apply of infrastructure drift that removes nothing, after a reconcile run on main that found it
  // (infra/README.md "Apply"). A plan it holds is no failure: the reconcile keeps failing for it.
  { file: 'infra-auto-apply.yml', code: 'actions_infra_auto_apply_failed' },
  // The record of what production runs (tools/deploy-state), every six hours and after CI, the private lane, the
  // reconcile and both Infra apply workflows; it also fails on an Actions variable that differs from
  // config/github-variables.toml.
  { file: 'deploy-state.yml', code: 'actions_deploy_state_failed' },
  // The copy of the Actions secrets from 1Password (tools/github-secrets), hourly and on pushes to main that change
  // config/github-secrets.toml; it also fails on a secret changed, deleted or added by hand on GitHub.
  { file: 'secrets-sync.yml', code: 'actions_secrets_sync_failed' },
  // The release controller (tools/deploy-state/desired.py, docs/ci-cd.md "Desired and observed state"): after each green
  // CI run on main and hourly it releases every unit that lags the desired state and verifies it live; CI releases
  // nothing, so a failed release or verification fails this run, and the next run retries what is still due.
  { file: 'deploy.yml', code: 'actions_deploy_failed' },
] as const;
export type ActionsWorkflowFile = (typeof ACTIONS_WORKFLOWS)[number]['file'];

/**
 * The workflows that must stay enabled, by file: CI, Deploy, the reconcile, the private lane and operations, the two drills,
 * the content release, the code backup, the automatic infrastructure apply, the record of what production runs and the
 * secrets sync. One that is disabled (by hand or for inactivity), or missing from the listing, is reported.
 */
export const ACTIONS_ENABLED_WORKFLOWS = [
  'ci.yml',
  'deploy.yml',
  'personal-cloud-reconcile.yml',
  'private-deploy.yml',
  'private-ops.yml',
  'vps-drill.yml',
  'account-drill.yml',
  'content-config.yml',
  'code-backup.yml',
  'infra-auto-apply.yml',
  'deploy-state.yml',
  'secrets-sync.yml',
] as const;
/** The warning while a workflow of ACTIONS_ENABLED_WORKFLOWS is not enabled. */
export const ACTIONS_DISABLED_CODE = 'actions_workflow_disabled';
/** The workflows' states are listed again once their last read is this old (it takes that tick's one read). */
export const ACTIONS_STATES_INTERVAL_MS = 6 * HOUR_MS;
/** Workflows asked for in the states listing; a fuller answer is a failed read. */
export const ACTIONS_WORKFLOWS_PER_PAGE = 100;
/** The read that lists the workflows' states, beside the workflows' own run reads. */
export const STATES_READ = 'states';

/** The warning while reads keep failing (HTTP errors, rate limits, timeouts, oversized or malformed answers). */
export const ACTIONS_UNAVAILABLE_CODE = 'actions_unavailable';
/** Every code this module reports: a workflow's failure codes and the warning. */
export const ACTIONS_CODES: readonly string[] = [
  ...ACTIONS_WORKFLOWS.map((workflow) => workflow.code),
  ACTIONS_DISABLED_CODE,
  ACTIONS_UNAVAILABLE_CODE,
];
/** Reads failed this many times in a row before the warning. */
export const ACTIONS_UNAVAILABLE_AFTER_FAILURES = 2;

/** Runs asked for per read: enough to find the newest decisive one past cancelled, skipped and dispatched runs. */
export const ACTIONS_RUNS_PER_PAGE = 10;
/** A larger answer is a failed read (a run is about 15 KiB of JSON, so a full page measured about 150 KiB). */
export const ACTIONS_MAX_RESPONSE_BYTES = 1024 * 1024;
export const ACTIONS_TIMEOUT_MS = 10_000;
/** The first wait after a failed read (one tick); it doubles with each failure up to ACTIONS_BACKOFF_MAX_MS. */
export const ACTIONS_BACKOFF_MS = 30 * MINUTE_MS;
export const ACTIONS_BACKOFF_MAX_MS = 12 * HOUR_MS;

/** The conclusions that decide: success, or a failure. Any other (cancelled, skipped, neutral, stale, ...) is passed over. */
export const ACTIONS_FAILED_CONCLUSIONS = ['failure', 'timed_out', 'startup_failure'] as const;
export type FailedConclusion = (typeof ACTIONS_FAILED_CONCLUSIONS)[number];
type Decisive = 'success' | FailedConclusion;
/** Every conclusion GitHub documents for a completed run. */
const CONCLUSIONS: ReadonlySet<string> = new Set([
  'success',
  'failure',
  'cancelled',
  'skipped',
  'timed_out',
  'action_required',
  'neutral',
  'stale',
  'startup_failure',
]);
/**
 * The events the workflows of ACTIONS_WORKFLOWS run on by themselves. A run someone dispatches (workflow_dispatch: one
 * app's deploy, a reconcile `record`) is watched by whoever dispatched it, and its success is no evidence that what
 * the push or the schedule ran recovered. A re-run keeps its run's event.
 */
const SELF_EVENTS: ReadonlySet<string> = new Set(['push', 'schedule', 'workflow_run']);
/**
 * The account a workflow's own job token acts as. Infra auto apply dispatches the reconcile as a check after an apply
 * that changed something (.github/workflows/infra-auto-apply.yml); no person starts that run, and its result is the
 * evidence that the account converged, so it counts like a run GitHub started.
 */
const JOB_TOKEN_ACTOR = 'github-actions[bot]';

/** Whether no person started the run: one of SELF_EVENTS, or a dispatch by a workflow's job token. */
function selfStarted(run: Readonly<Record<string, unknown>>): boolean {
  if (typeof run.event !== 'string') return false;
  if (SELF_EVENTS.has(run.event)) return true;
  const actor = run.triggering_actor;
  const login = typeof actor === 'object' && actor !== null ? (actor as { login?: unknown }).login : undefined;
  return run.event === 'workflow_dispatch' && login === JOB_TOKEN_ACTOR;
}

/** The latest decisive completed run on `main` that a read found. */
export interface ActionsRun {
  readonly run_id: number;
  readonly conclusion: Decisive;
  /** When the run was last updated (its completion), epoch ms. */
  readonly completed_at: number;
}

export interface ActionsWorkflowDoc {
  /** GitHub's id of the workflow, from the last read that found a run. */
  readonly workflow_id: number | null;
  /** The last successful read of this workflow. */
  readonly checked_at: number | null;
  readonly run: ActionsRun | null;
  /** While `run` failed: the time of the first failed run since the last success (the item's `since`). */
  readonly failing_since: number | null;
}

/** The last listing of the workflows' states. */
export interface ActionsStatesDoc {
  /** The last successful listing. */
  readonly checked_at: number | null;
  /** The workflows of ACTIONS_ENABLED_WORKFLOWS that listing found not enabled (or missing), in that order. */
  readonly disabled: readonly string[];
  /** While some are: when a listing first found one. */
  readonly disabled_since: number | null;
}

/** HomeState's `actions` document. */
export interface ActionsDoc {
  readonly version: 1;
  readonly configured: boolean;
  readonly workflows: Readonly<Record<string, ActionsWorkflowDoc>>;
  /** The workflows' states (a document stored before they were read has none: NO_STATES). */
  readonly states: ActionsStatesDoc;
  /** No read before this (the backoff), epoch ms; 0: the next tick reads. */
  readonly next_read_at: number;
  readonly consecutive_failures: number;
  /** The first failed read of the current failures, epoch ms. */
  readonly unavailable_since: number | null;
  /** The last failed read's HTTP status, 0 without one (a network error, a timeout, an unreadable answer). */
  readonly last_http_status: number;
  readonly rate_limited: boolean;
}

export const NO_STATES: ActionsStatesDoc = { checked_at: null, disabled: [], disabled_since: null };

export const NO_ACTIONS: ActionsDoc = {
  version: 1,
  configured: false,
  workflows: {},
  states: NO_STATES,
  next_read_at: 0,
  consecutive_failures: 0,
  unavailable_since: null,
  last_http_status: 0,
  rate_limited: false,
};
const NO_WORKFLOW: ActionsWorkflowDoc = { workflow_id: null, checked_at: null, run: null, failing_since: null };

/** `owner/name`; the name never starts with a dot, so the path cannot leave the repository. */
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;
/** What a bearer token is made of (GitHub's tokens are ASCII letters, digits and underscores). */
const TOKEN = /^[A-Za-z0-9_]{1,255}$/;

/** The repository and token, or null when either is missing or malformed: not configured. */
export function actionsConfig(env: ActionsEnv): { readonly repository: string; readonly token: string } | null {
  const repository = (env.GITHUB_REPOSITORY ?? '').trim();
  const token = (env.GITHUB_ACTIONS_TOKEN ?? '').trim();
  return REPOSITORY.test(repository) && TOKEN.test(token) ? { repository, token } : null;
}

/** A stored document as this version reads it; anything else (none yet, another shape) is NO_ACTIONS. */
export function storedActions(doc: unknown): ActionsDoc {
  if (typeof doc !== 'object' || doc === null || (doc as { version?: unknown }).version !== 1) return NO_ACTIONS;
  return { ...NO_ACTIONS, ...(doc as Partial<ActionsDoc>) };
}

/** The workflow the next read is for: the one read least recently (never read first), in ACTIONS_WORKFLOWS order. */
export function nextWorkflow(doc: ActionsDoc): ActionsWorkflowFile {
  let next: ActionsWorkflowFile = ACTIONS_WORKFLOWS[0].file;
  let oldest = Infinity;
  for (const { file } of ACTIONS_WORKFLOWS) {
    const checked = doc.workflows[file]?.checked_at ?? -Infinity;
    if (checked < oldest) {
      oldest = checked;
      next = file;
    }
  }
  return next;
}

/**
 * What the tick reads in turn: the workflows' states once every workflow's runs were read and the last listing is
 * ACTIONS_STATES_INTERVAL_MS old (or there is none), else the next workflow's runs.
 */
export function nextRead(doc: ActionsDoc, now: number): ActionsWorkflowFile | typeof STATES_READ {
  const allRead = ACTIONS_WORKFLOWS.every(({ file }) => (doc.workflows[file]?.checked_at ?? null) !== null);
  const listed = doc.states.checked_at;
  if (allRead && (listed === null || now - listed >= ACTIONS_STATES_INTERVAL_MS)) return STATES_READ;
  return nextWorkflow(doc);
}

/** The states read's URL: the repository's workflows. */
export function workflowsUrl(repository: string): string {
  return `https://api.github.com/repos/${repository}/actions/workflows?per_page=${String(ACTIONS_WORKFLOWS_PER_PAGE)}`;
}

/**
 * The workflows of ACTIONS_ENABLED_WORKFLOWS that a states listing finds not `active` (or does not list), in that
 * order; null when the answer is not a listing of at most ACTIONS_WORKFLOWS_PER_PAGE workflows. Only the path and the
 * state of each row are read; nothing of it is kept but the files named here.
 */
export function disabledWorkflows(answer: unknown): string[] | null {
  if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) return null;
  const rows: unknown = (answer as { workflows?: unknown }).workflows;
  if (!Array.isArray(rows) || rows.length > ACTIONS_WORKFLOWS_PER_PAGE) return null;
  const active = new Set<string>();
  for (const row of rows as unknown[]) {
    if (typeof row !== 'object' || row === null) continue;
    const { path, state } = row as { path?: unknown; state?: unknown };
    if (typeof path === 'string' && state === 'active') active.add(path);
  }
  return ACTIONS_ENABLED_WORKFLOWS.filter((file) => !active.has(`.github/workflows/${file}`));
}

/** The read's URL: the workflow's completed runs on `main`, newest first, without pull requests. */
export function runsUrl(repository: string, file: ActionsWorkflowFile): string {
  return `https://api.github.com/repos/${repository}/actions/workflows/${file}/runs?branch=main&status=completed&exclude_pull_requests=true&per_page=${String(ACTIONS_RUNS_PER_PAGE)}`;
}

interface ListedRun {
  readonly id: number;
  readonly workflow_id: number;
  readonly conclusion: string;
  readonly completed_at: number;
}

const isId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/**
 * The runs of an answer that no person started (selfStarted) and that are completed runs on `main` with a known
 * conclusion, newest first (by id), keeping only their ids, conclusion and time (the event and the actor are read,
 * never kept); null when the answer is not a listing of at most ACTIONS_RUNS_PER_PAGE runs.
 */
export function listedRuns(answer: unknown): ListedRun[] | null {
  if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) return null;
  const rows: unknown = (answer as { workflow_runs?: unknown }).workflow_runs;
  if (!Array.isArray(rows) || rows.length > ACTIONS_RUNS_PER_PAGE) return null;
  const runs: ListedRun[] = [];
  for (const row of rows as unknown[]) {
    if (typeof row !== 'object' || row === null) continue;
    const run = row as Record<string, unknown>;
    const completed = parseTimestamp(run.updated_at);
    if (
      !isId(run.id) ||
      !isId(run.workflow_id) ||
      run.head_branch !== 'main' ||
      run.status !== 'completed' ||
      typeof run.conclusion !== 'string' ||
      !CONCLUSIONS.has(run.conclusion) ||
      completed === null ||
      !selfStarted(run)
    )
      continue;
    runs.push({ id: run.id, workflow_id: run.workflow_id, conclusion: run.conclusion, completed_at: completed });
  }
  return runs.sort((a, b) => b.id - a.id);
}

const failed = (conclusion: string): conclusion is FailedConclusion =>
  (ACTIONS_FAILED_CONCLUSIONS as readonly string[]).includes(conclusion);
const decisive = (run: ListedRun): boolean => run.conclusion === 'success' || failed(run.conclusion);

/** The workflows whose kept run failed, in ACTIONS_WORKFLOWS order: each is read on every tick until it recovers. */
export function failingWorkflows(doc: ActionsDoc): ActionsWorkflowFile[] {
  return ACTIONS_WORKFLOWS.filter(({ file }) => {
    const run = doc.workflows[file]?.run ?? null;
    return run !== null && failed(run.conclusion);
  }).map(({ file }) => file);
}

/**
 * Every read of a tick, in order: the one in turn (nextRead), then each other workflow whose kept run failed, so that a
 * workflow fixed by a later run is seen recovered on the next tick and not only once its turn comes round again (a
 * turn is ACTIONS_WORKFLOWS.length ticks and a states listing: hours, during which a recovered failure was still
 * reported). At most ACTIONS_CALLS_PER_TICK reads.
 */
export function tickReads(doc: ActionsDoc, now: number): (ActionsWorkflowFile | typeof STATES_READ)[] {
  const next = nextRead(doc, now);
  return [next, ...failingWorkflows(doc).filter((file) => file !== next)];
}

/**
 * A workflow after a successful read: its newest decisive run, and while that failed, when the failures began (the
 * oldest failed run of the answer after its newest success, or the earlier start kept while the answer has no success
 * after the failed run kept). Without a decisive run, or when the newest is older than the run kept, the workflow keeps
 * what it had, read at `now`: a re-run keeps its run's id but leaves the completed runs until it ends, so an older
 * newest run is no news, and a re-run that fails again keeps the occurrence although its time moves.
 */
export function readWorkflow(
  previous: ActionsWorkflowDoc,
  runs: readonly ListedRun[],
  now: number,
): ActionsWorkflowDoc {
  const settled = runs.filter(decisive);
  const newest = settled[0];
  if (newest === undefined || (previous.run !== null && newest.id < previous.run.run_id))
    return { ...previous, checked_at: now };
  const run: ActionsRun = {
    run_id: newest.id,
    conclusion: newest.conclusion as Decisive,
    completed_at: newest.completed_at,
  };
  if (newest.conclusion === 'success')
    return { workflow_id: newest.workflow_id, checked_at: now, run, failing_since: null };
  const success = settled.find((listed) => listed.conclusion === 'success');
  const streak = success === undefined ? settled : settled.filter((listed) => listed.id > success.id);
  const oldest = Math.min(...streak.map((listed) => listed.completed_at));
  const start = previous.failing_since;
  const failedRun = start === null ? undefined : previous.run?.run_id;
  const goesOn = start !== null && failedRun !== undefined && (success === undefined || success.id < failedRun);
  const since = goesOn ? Math.min(start, oldest) : oldest;
  return { workflow_id: newest.workflow_id, checked_at: now, run, failing_since: since };
}

/** How long to wait after the `failures`-th failed read in a row, at least what GitHub asked for (`asked`, ms). */
export function backoffMs(failures: number, asked: number | null): number {
  const doubled = ACTIONS_BACKOFF_MS * 2 ** Math.min(Math.max(failures - 1, 0), 10);
  return Math.min(Math.max(doubled, asked ?? 0), ACTIONS_BACKOFF_MAX_MS);
}

/** A rate limit's wait (ms) from GitHub's headers: Retry-After seconds, or the reset of a used-up limit; else null. */
export function askedWaitMs(response: Response, now: number): number | null {
  const after = response.headers.get('retry-after') ?? '';
  if (/^[0-9]{1,6}$/.test(after)) return Number(after) * 1000;
  if (response.headers.get('x-ratelimit-remaining') !== '0') return null;
  const reset = response.headers.get('x-ratelimit-reset') ?? '';
  return /^[0-9]{1,12}$/.test(reset) ? Math.max(Number(reset) * 1000 - now, 0) : null;
}

/** The answer's text, at most `max` bytes of UTF-8; null when it is larger or not UTF-8 (the rest is not read). */
export async function boundedText(response: Response, max: number): Promise<string | null> {
  const declared = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel();
    return null;
  }
  if (response.body === null) return '';
  // A response body is bytes (the Workers types leave its chunks `any`).
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
}

export interface ActionsPoll {
  readonly doc: ActionsDoc;
  /** Outbound requests made: 0 or 1. */
  readonly calls: number;
  /** For the tick's log: not_configured, backoff, ok, or the failure's code. */
  readonly outcome: string;
}

type ReadOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly code: string;
      readonly http_status: number;
      readonly rate_limited: boolean;
      readonly asked: number | null;
    };

/** One GET of `url`, its answer read by `parse` (null: not what was asked for); never throws. */
async function readAnswer<T>(
  config: { repository: string; token: string },
  url: string,
  now: number,
  fetcher: ActionsFetch,
  parse: (answer: unknown) => T | null,
): Promise<ReadOutcome<T>> {
  let response: Response;
  try {
    response = await fetcher(url, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${config.token}`,
        'x-github-api-version': '2026-03-10',
        'user-agent': 'home',
      },
      signal: AbortSignal.timeout(ACTIONS_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return {
      ok: false,
      code: timedOut ? 'timeout' : 'network_error',
      http_status: 0,
      rate_limited: false,
      asked: null,
    };
  }
  if (response.status !== 200) {
    const asked = response.status === 403 || response.status === 429 ? askedWaitMs(response, now) : null;
    // Never read: an error's text is not kept, and its links are not followed.
    await response.body?.cancel();
    const limited = response.status === 429 || asked !== null;
    return {
      ok: false,
      code: limited ? 'rate_limited' : `http_${String(response.status)}`,
      http_status: response.status,
      rate_limited: limited,
      asked,
    };
  }
  let text: string | null;
  try {
    text = await boundedText(response, ACTIONS_MAX_RESPONSE_BYTES);
  } catch {
    return { ok: false, code: 'invalid_response', http_status: 200, rate_limited: false, asked: null };
  }
  if (text === null) return { ok: false, code: 'too_large', http_status: 200, rate_limited: false, asked: null };
  let value: T | null;
  try {
    value = parse(JSON.parse(text));
  } catch {
    value = null;
  }
  return value === null
    ? { ok: false, code: 'invalid_response', http_status: 200, rate_limited: false, asked: null }
    : { ok: true, value };
}

/** The workflows' states after a successful listing that found `disabled`. */
export function readStates(previous: ActionsStatesDoc, disabled: readonly string[], now: number): ActionsStatesDoc {
  if (disabled.length === 0) return { checked_at: now, disabled: [], disabled_since: null };
  return { checked_at: now, disabled: [...disabled], disabled_since: previous.disabled_since ?? now };
}

/** What a successful read resets: no backoff, no failures. */
const READ_OK = {
  next_read_at: 0,
  consecutive_failures: 0,
  unavailable_since: null,
  last_http_status: 0,
  rate_limited: false,
} as const;

/** A document after one successful read of `target`: the workflows' states or that workflow's runs. */
function applyRead(
  doc: ActionsDoc,
  target: ActionsWorkflowFile | typeof STATES_READ,
  value: string[] | ListedRun[],
  now: number,
): ActionsDoc {
  if (target === STATES_READ) return { ...doc, states: readStates(doc.states, value as string[], now) };
  const previous = doc.workflows[target] ?? NO_WORKFLOW;
  return { ...doc, workflows: { ...doc.workflows, [target]: readWorkflow(previous, value as ListedRun[], now) } };
}

/**
 * The tick's reads (at most ACTIONS_CALLS_PER_TICK requests): nothing without the token (the document is reset, so
 * nothing stale is reported), nothing before `next_read_at`, else what tickReads picks, in order: the read in turn (the
 * workflows' states or a workflow's runs), then every other failing workflow's runs. A failed read ends the tick's
 * reads: what the reads before it found is kept, and the backoff applies to the next tick. Never throws.
 */
export async function pollActions(
  env: ActionsEnv,
  previous: ActionsDoc,
  now: number,
  fetcher: ActionsFetch = (url, init) => globalThis.fetch(url, init),
): Promise<ActionsPoll> {
  const config = actionsConfig(env);
  if (config === null) return { doc: NO_ACTIONS, calls: 0, outcome: 'not_configured' };
  let doc: ActionsDoc = previous.configured ? previous : { ...NO_ACTIONS, configured: true };
  if (now < doc.next_read_at) return { doc, calls: 0, outcome: 'backoff' };
  let calls = 0;
  for (const target of tickReads(doc, now)) {
    const read =
      target === STATES_READ
        ? await readAnswer(config, workflowsUrl(config.repository), now, fetcher, disabledWorkflows)
        : await readAnswer(config, runsUrl(config.repository, target), now, fetcher, listedRuns);
    calls += 1;
    if (!read.ok) {
      const failures = doc.consecutive_failures + 1;
      return {
        doc: {
          ...doc,
          next_read_at: now + backoffMs(failures, read.asked),
          consecutive_failures: failures,
          unavailable_since: doc.unavailable_since ?? now,
          last_http_status: read.http_status,
          rate_limited: read.rate_limited,
        },
        calls,
        outcome: read.code,
      };
    }
    doc = { ...applyRead(doc, target, read.value, now), ...READ_OK };
  }
  return { doc, calls, outcome: 'ok' };
}

/** A condition of the digest (digest.ts Candidate). */
export interface ActionsCondition {
  readonly source: 'dashboard';
  readonly code: string;
  readonly severity: 'warning';
  readonly metrics: Readonly<Record<string, number>>;
  readonly since: string;
}

/**
 * The digest's conditions: a workflow whose latest decisive run failed (metrics: the conclusion as 1, the run and the
 * workflow ids), and the warning while reads keep failing (metrics: how many, the last HTTP status, whether rate limited).
 */
export function actionsConditions(doc: ActionsDoc): ActionsCondition[] {
  if (!doc.configured) return [];
  const out: ActionsCondition[] = [];
  for (const { file, code } of ACTIONS_WORKFLOWS) {
    const workflow = doc.workflows[file];
    const run = workflow?.run ?? null;
    if (workflow === undefined || run === null || !failed(run.conclusion)) continue;
    out.push({
      source: 'dashboard',
      code,
      severity: 'warning',
      metrics: {
        [run.conclusion]: 1,
        run_id: run.run_id,
        ...(workflow.workflow_id === null ? {} : { workflow_id: workflow.workflow_id }),
      },
      since: iso(workflow.failing_since ?? run.completed_at),
    });
  }
  const { disabled, disabled_since: disabledSince } = doc.states;
  if (disabled.length > 0 && disabledSince !== null) {
    out.push({
      source: 'dashboard',
      code: ACTIONS_DISABLED_CODE,
      severity: 'warning',
      metrics: { workflows_disabled: disabled.length },
      since: iso(disabledSince),
    });
  }
  if (doc.consecutive_failures >= ACTIONS_UNAVAILABLE_AFTER_FAILURES && doc.unavailable_since !== null) {
    out.push({
      source: 'dashboard',
      code: ACTIONS_UNAVAILABLE_CODE,
      severity: 'warning',
      metrics: {
        consecutive_failures: doc.consecutive_failures,
        http_status: doc.last_http_status,
        rate_limited: doc.rate_limited ? 1 : 0,
      },
      since: iso(doc.unavailable_since),
    });
  }
  return out;
}

/**
 * Whether a condition of ours that is no longer reported recovered: a workflow's, when a read found a later successful
 * run (without the token there is no such evidence); the disabled warning, when a later listing found every watched
 * workflow enabled; the unavailable warning, when reads no longer fail (or are no longer made).
 */
export function actionsResolved(doc: ActionsDoc, code: string): boolean {
  if (code === ACTIONS_UNAVAILABLE_CODE) return doc.consecutive_failures === 0;
  if (code === ACTIONS_DISABLED_CODE)
    return doc.configured && doc.states.checked_at !== null && doc.states.disabled.length === 0;
  const workflow = ACTIONS_WORKFLOWS.find((entry) => entry.code === code);
  return workflow !== undefined && doc.configured && doc.workflows[workflow.file]?.run?.conclusion === 'success';
}
