import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import { writeStatus, type SignalFacts } from '@ziyixi/ops-kit';
import type { OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import { WebsiteSyncStatusSchema } from '@ziyixi/proto/website/sync/v1/sync_pb';
import type { WebsiteSyncAttempt, WebsiteSyncStatus } from '@ziyixi/proto/website/sync/v1/sync_wire';
import type { JobReport } from '@ziyixi/worker-jobs';
import { dailyReport, nextCheck } from './daily.ts';
import type { Env } from './env.ts';
import {
  ACTIVE_STATUSES,
  githubJson,
  jsonOf,
  listRuns,
  object,
  runUrl,
  STATUS_RUN_PAGE,
  utc,
  WAIT_MS,
  type RunSummary,
} from './github.ts';
import { buildIdentity, deployments, receipts, SHA, VERSION, type Receipt } from './receipts.ts';
import { SIGNALS } from './signals.ts';

/** A receipt with its deployment's latest status, which only a displayed run needs. */
interface SettledReceipt extends Receipt {
  state: string;
  code: string;
}
interface Release {
  identity: Record<string, unknown>;
  version: string;
  runId: string;
  verifiedAt: string;
}
const CODES = new Set([
  'sync_deploying',
  'sync_unchanged',
  'sync_published',
  'sync_bootstrap_required',
  'sync_gate_blocked',
  'sync_check_failed',
  'sync_build_failed',
  'sync_publish_failed',
  'sync_cancelled',
  'sync_receipt_failed',
]);

async function latestState(env: Env, deploymentId: number, signal: AbortSignal): Promise<Record<string, unknown>> {
  const states = await githubJson(env, `/deployments/${deploymentId}/statuses?per_page=1`, signal);
  if (!Array.isArray(states)) throw new Error('github_response_invalid');
  return object(states[0]) ?? { state: 'missing' };
}
async function latestReleaseState(
  env: Env,
  deploymentId: number,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const states = await githubJson(env, `/deployments/${deploymentId}/statuses?per_page=10`, signal);
  if (!Array.isArray(states)) throw new Error('github_response_invalid');
  const rows = states.map(object).filter((row): row is Record<string, unknown> => row !== null);
  const first = rows[0];
  if (!first) return { state: 'missing' };
  if (first.state === 'inactive') {
    return rows.find((row) => row.state !== 'inactive') ?? first;
  }
  return first;
}
/** Reads one receipt's latest deployment status; an unknown description is a missing receipt. */
async function settle(env: Env, receipt: Receipt, signal: AbortSignal): Promise<SettledReceipt> {
  const state = await latestState(env, receipt.deploymentId, signal);
  const code = typeof state.description === 'string' ? state.description.toLowerCase() : 'sync_receipt_missing';
  return {
    ...receipt,
    state: typeof state.state === 'string' ? state.state : 'missing',
    code: CODES.has(code) ? code : 'sync_receipt_missing',
  };
}
/** Newest first, stopping at the first verified release: normally a single status read. */
async function lastRelease(env: Env, signal: AbortSignal): Promise<Release | null> {
  const rows = await deployments(env, 'website-release', 'production', 10, signal);
  for (const row of rows) {
    const payload = object(row.payload);
    const identity = buildIdentity(payload?.identity);
    if (
      !payload ||
      payload.task !== 'website-release' ||
      payload.schemaVersion !== 3 ||
      !identity ||
      typeof identity.codeSha !== 'string' ||
      !SHA.test(identity.codeSha) ||
      typeof payload.workerVersionId !== 'string' ||
      !VERSION.test(payload.workerVersionId)
    )
      continue;
    const state = await latestReleaseState(env, row.id, signal);
    if (state.state !== 'success' || !utc(state.created_at)) continue;
    const runId =
      typeof payload.workflowUrl === 'string'
        ? /^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/([1-9][0-9]*)$/.exec(payload.workflowUrl)?.[1]
        : null;
    if (runId && payload.workflowUrl === runUrl(env, runId))
      return { identity, version: payload.workerVersionId, runId, verifiedAt: state.created_at };
  }
  return null;
}
interface Outcome {
  readonly state: WebsiteSyncAttempt['state'];
  readonly code?: string;
}
const DONE = {
  unchanged: { code: 'sync_unchanged', state: 'unchanged' },
  changed: { code: 'sync_published', state: 'published' },
} as const;
/** The state a complete receipt of a green run proves, or undefined when the two do not agree. */
function proven(run: RunSummary, receipt?: SettledReceipt): Outcome | undefined {
  if (receipt?.state !== 'success' || run.conclusion !== 'success' || !receipt.checkedAt) return undefined;
  if (receipt.decision === 'not_checked') return undefined;
  const { code, state } = DONE[receipt.decision];
  return receipt.code === code ? { state } : undefined;
}
function outcomeOf(run: RunSummary, receipt?: SettledReceipt): Outcome {
  if (run.status === 'in_progress') return { state: receipt?.checkedAt ? 'publishing' : 'checking' };
  if (ACTIVE_STATUSES.has(run.status)) return { state: 'queued' };
  if (run.conclusion === 'cancelled') return { state: 'failed', code: 'sync_cancelled' };
  const done = proven(run, receipt);
  if (done) return done;
  if (receipt?.code === 'sync_bootstrap_required' || receipt?.code === 'sync_gate_blocked')
    return { state: 'blocked', code: receipt.code };
  if (run.conclusion === 'failure' || receipt?.state === 'failure' || receipt?.state === 'error')
    return { state: 'failed', code: receipt?.code ?? 'sync_check_failed' };
  return { state: 'unconfirmed', code: 'sync_receipt_missing' };
}
function attempt(env: Env, run: RunSummary, receipt?: SettledReceipt): WebsiteSyncAttempt {
  const { state, code } = outcomeOf(run, receipt);
  return {
    run_id: String(run.id),
    run_url: runUrl(env, run.id),
    run_attempt: run.attempt,
    state,
    started_at: run.createdAt,
    ...(!ACTIVE_STATUSES.has(run.status) ? { completed_at: run.updatedAt } : {}),
    ...(code ? { error_code: code } : {}),
  };
}
const BUILD_INFO_BYTES = 16_384;
/** The public site must serve the identity of the last verified release. */
async function observeWebsite(env: Env, release: Release, signal: AbortSignal): Promise<string | undefined> {
  try {
    const response = await fetch(`https://${env.CANONICAL_HOST}/build-info.json`, {
      signal,
      redirect: 'manual',
      headers: { 'Cache-Control': 'no-cache' },
    });
    if (!response.ok) return 'website_observation_failed';
    const identity = object(await jsonOf(response, BUILD_INFO_BYTES));
    return !identity ||
      ['codeSha', 'contentHash', 'configHash', 'schemaVersion'].some((key) => identity[key] !== release.identity[key])
      ? 'website_identity_mismatch'
      : undefined;
  } catch {
    return 'website_observation_failed';
  }
}
/** One bounded observation: a green workflow cannot stand in for a missing content receipt. */
export const getSyncStatus = async (env: Env, now = new Date()): Promise<WebsiteSyncStatus> =>
  (await observe(env, now)).sync;

/** What GitHub and the website say now, and the day's check as Home's list of jobs shows it; no record without GitHub. */
interface Observation {
  readonly sync: WebsiteSyncStatus;
  readonly jobs: readonly JobReport[];
}
/** What an unread GitHub is told apart by (github.ts); any other failure, a timeout among them, is `github_unavailable`. */
const REFUSALS = new Set(['github_permission_denied', 'github_rate_limited', 'github_response_invalid']);
async function observe(env: Env, now: Date): Promise<Observation> {
  const base = { observed_at: now.toISOString(), next_check_at: nextCheck(now) };
  if (!env.GITHUB_DISPATCH_TOKEN) return { sync: { ...base, error_code: 'not_configured' }, jobs: [] };
  try {
    const signal = AbortSignal.timeout(WAIT_MS);
    const [runs, checks, release] = await Promise.all([
      listRuns(env, STATUS_RUN_PAGE, signal),
      receipts(env, signal),
      lastRelease(env, signal),
    ]);
    // Only the latest and active runs show a receipt state: at most two status reads.
    const receiptOf = (run?: RunSummary) => {
      const receipt = run && checks.find((r) => r.runId === run.id && r.attempt === run.attempt);
      return receipt ? settle(env, receipt, signal) : undefined;
    };
    const latest = runs[0];
    const active = runs.find((run) => ACTIVE_STATUSES.has(run.status));
    const latestReceipt = receiptOf(latest);
    const [latestSettled, activeSettled, websiteError] = await Promise.all([
      latestReceipt,
      active === latest ? latestReceipt : receiptOf(active),
      release ? observeWebsite(env, release, signal) : undefined,
    ]);
    // While a run is on its way the website may already serve its build, before the release is recorded: no mismatch.
    const unseen = active && websiteError === 'website_identity_mismatch' ? undefined : websiteError;
    const lastCheck = checks
      .flatMap((receipt) => (receipt.checkedAt ? [{ ...receipt, checkedAt: receipt.checkedAt }] : []))
      .sort((a, b) => b.checkedAt.localeCompare(a.checkedAt))[0];
    const value: WebsiteSyncStatus = {
      ...base,
      ...(latest ? { latest_attempt: attempt(env, latest, latestSettled) } : {}),
      ...(lastCheck
        ? {
            last_check: {
              checked_at: lastCheck.checkedAt,
              decision: lastCheck.decision === 'unchanged' ? 'unchanged' : 'deployment_required',
              run_id: String(lastCheck.runId),
              run_url: runUrl(env, lastCheck.runId),
            },
          }
        : {}),
      ...(release
        ? {
            last_publish: {
              verified_at: release.verifiedAt,
              worker_version_id: release.version,
              code_sha: String(release.identity.codeSha),
              run_id: release.runId,
              run_url: runUrl(env, release.runId),
            },
          }
        : {}),
      ...(active ? { active_run: attempt(env, active, activeSettled) } : {}),
      ...(unseen ? { error_code: unseen } : {}),
    };
    return {
      sync: toWire(WebsiteSyncStatusSchema, fromWire(WebsiteSyncStatusSchema, value, { strict: true }).message),
      jobs: [dailyReport(runs, checks, now.getTime())],
    };
  } catch (error) {
    const code = error instanceof Error && REFUSALS.has(error.message) ? error.message : 'github_unavailable';
    return { sync: { ...base, error_code: code }, jobs: [] };
  }
}
const MODES = { maintenance: false };
/** Home reminds the owner when the last complete check is older than a day and two hours. */
const STALE_MS = 26 * 60 * 60 * 1000;
const UNSETTLED: Readonly<Record<string, keyof typeof SIGNALS>> = {
  failed: 'website_sync_failed',
  blocked: 'website_sync_blocked',
  unconfirmed: 'website_sync_unconfirmed',
};
/** The causes that stay until someone acts: the token is missing, refused or may too little. Home's policy holds them as security. */
const ACCESS_CAUSES = new Set(['not_configured', 'github_permission_denied']);
/** The causes that leave GitHub's evidence readable: only the website itself was not seen to serve the last release. */
const WEBSITE_CAUSES = new Set(['website_observation_failed', 'website_identity_mismatch']);

/** Whether nothing is known: GitHub, the relay's only record, was not read. */
const unread = ({ error_code }: WebsiteSyncStatus): boolean =>
  error_code !== undefined && !WEBSITE_CAUSES.has(error_code);

/** The signal of what could not be observed, its cause as a metric (a signal carries numbers only). */
const unobserved = (cause: string): SignalFacts<keyof typeof SIGNALS> => ({
  code: ACCESS_CAUSES.has(cause) ? 'website_sync_provider_unavailable' : 'website_sync_unobserved',
  metrics: { [`reason_${cause}`]: 1 },
});
function signalsOf(sync: WebsiteSyncStatus, now: Date): SignalFacts<keyof typeof SIGNALS>[] {
  const { error_code, last_check, latest_attempt } = sync;
  const signals: SignalFacts<keyof typeof SIGNALS>[] = error_code === undefined ? [] : [unobserved(error_code)];
  if (unread(sync)) return signals;
  if (!last_check || now.getTime() - Date.parse(last_check.checked_at) > STALE_MS)
    signals.push({
      code: 'website_sync_stale',
      since: last_check?.checked_at ?? latest_attempt?.started_at,
    });
  const code = latest_attempt && UNSETTLED[latest_attempt.state];
  if (code)
    signals.push({
      code,
      metrics: { run_id: Number(latest_attempt.run_id) },
      since: latest_attempt.started_at,
    });
  return signals;
}
/** What Home shows of the relay: down while GitHub cannot be read, else what the evidence says. */
export async function opsStatus(env: Env, now = new Date()): Promise<OpsStatus> {
  const { sync, jobs } = await observe(env, now);
  return writeStatus(
    {
      app: 'notion-publish',
      cards: SIGNALS,
      now: now.getTime(),
      milliseconds: true,
      host: null,
      capabilities: [],
      knownModes: MODES,
    },
    () => ({ modes: MODES, down: unread(sync), signals: signalsOf(sync, now), counters: {}, jobs }),
  );
}
