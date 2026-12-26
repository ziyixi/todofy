/**
 * The production ledger (docs/design.md "Releases"): what production runs, as the Deploy state workflow records it on
 * this repository's `deploy-state` branch (tools/deploy-state; docs/ci-cd.md "Desired and observed state"), read
 * through GitHub's REST API with the same optional read-only GITHUB_ACTIONS_TOKEN as github-actions.ts (the repository is
 * public, so reading its trees and blobs needs no further permission). Information only: the 发布 page shows it
 * (releases-view.ts); nothing is reported from it, since a failed release already fails its CI run (actions_ci_failed)
 * and the ledger's own failures are actions_deploy_state_failed.
 *
 * - Cost: at most RELEASES_CALLS_PER_TICK (one) request per tick: a ledger file the branch's tree lists under a blob
 *   not read yet (checks.json first), else the branch's tree once its last read is LEDGER_READ_INTERVAL_MS old. Opening
 *   发布 reads the tree once its last read is LEDGER_VIEW_FRESH_MS old and then every changed file, at most
 *   RELEASES_CALLS_PER_VIEW requests. A failed read waits as github-actions.ts's do (backoffMs). An answer is read up to
 *   LEDGER_MAX_RESPONSE_BYTES; a larger one is a failed read.
 * - What is kept: per file its blob SHA, and of its content only commit SHAs, run ids (from the run links, which are
 *   never followed), times, conclusion, state and verdict codes, unit and variable names and the variables' declared
 *   values (VARIABLE_VALUE): never a URL, a message or any other text. Redirects are not followed.
 * - desired.json is what Deploy releases toward (tools/deploy-state/desired.py): per unit the commit it asks for and
 *   the verdict Deploy's last record gave (`convergence`), whether the controller is on, and the green run it folded.
 *
 * Pure functions and one fetch: HomeState's tick runs pollLedger (state-tick.ts), and GetReleasesView runs it with
 * VIEW_BUDGET before it reads the document (state.ts).
 */
import { RELEASES_CALLS_PER_TICK, RELEASES_CALLS_PER_VIEW } from './api-types.ts';
import {
  ACTIONS_TIMEOUT_MS,
  actionsConfig,
  askedWaitMs,
  backoffMs,
  boundedText,
  type ActionsEnv,
  type ActionsFetch,
} from './github-actions.ts';
import { HISTORY_FILE, parseHistory, type HistoryDays } from './release-history.ts';
import { HOUR_MS, MINUTE_MS, parseTimestamp } from './time.ts';

export { RELEASES_CALLS_PER_TICK, RELEASES_CALLS_PER_VIEW };
/** The branch the Deploy state workflow writes (tools/deploy-state/state.py BRANCH). */
export const LEDGER_BRANCH = 'deploy-state';
/** The files read, in the order a change is read: what CI and the reconcile say first, the two weeks' history last. */
export const LEDGER_FILES = ['checks.json', 'desired.json', 'releases.json', 'variables.json', HISTORY_FILE] as const;
export type LedgerFile = (typeof LEDGER_FILES)[number];
/** The tree is read again once its last read is this old (a tick is 30 minutes). */
export const LEDGER_READ_INTERVAL_MS = 20 * MINUTE_MS;
/** Opening 发布 reads the tree again once its last read is this old. */
export const LEDGER_VIEW_FRESH_MS = 2 * MINUTE_MS;
/** A larger answer is a failed read; history.json, the largest file, measured about 120 KiB. */
export const LEDGER_MAX_RESPONSE_BYTES = 512 * 1024;
/** A read this old, or reads failing this many times in a row, make the ledger `unavailable`. */
export const LEDGER_STALE_MS = 6 * HOUR_MS;
export const LEDGER_UNAVAILABLE_AFTER_FAILURES = 2;
/** Units and variables kept. */
export const LEDGER_UNITS_MAX = 48;
export const LEDGER_VARIABLES_MAX = 64;

const SHA = /^[0-9a-f]{40}$/;
const UNIT = /^[a-z][a-z0-9-]{0,39}$/;
const OPAQUE_ID = /^[0-9a-f]{16}$/;
const PRIVATE_HOLD_UNIT = /^private:([0-9a-f]{16})$/;
const RELEASE_CODE = /^[a-z][a-z0-9_]{0,31}$/;
const RUN_ID = /^[1-9][0-9]{0,19}$/;
const VARIABLE = /^[A-Z][A-Z0-9_]{0,63}$/;
/** What the private lane's receipt says it did with an application (tools/deploy-state/state.py PRIVATE_ACTIONS). */
const PRIVATE_ACTIONS = new Set(['released', 'unchanged', 'held', 'deferred']);
const PRIVATE_ITEMS_MAX = 16;
const PRIVATE_DURATION_MAX = 86_400;
/** A declared switch value kept as it is: a word, a number or an instant. */
export const VARIABLE_VALUE = /^[A-Za-z0-9_.:,=+-]{1,80}$/;
/** The run id of a GitHub Actions run or job link; the link itself is never kept. */
const RUN_LINK = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/([1-9][0-9]{0,19})(\/|$)/;

/** GitHub's conclusions as the view names them; any other is `other`. */
export type Conclusion = 'success' | 'failure' | 'cancelled' | 'skipped' | 'timed_out' | 'other';
const CONCLUSIONS: readonly Conclusion[] = ['success', 'failure', 'cancelled', 'skipped', 'timed_out'];

export interface LedgerRun {
  readonly source: string;
  readonly conclusion: Conclusion;
  readonly at: number | null;
  readonly run_id: string | null;
}

export interface LedgerCi extends LedgerRun {
  /** Each release unit's deploy job conclusion in that run. */
  readonly deploy_jobs: Readonly<Record<string, Conclusion>>;
}

export interface LedgerReconcile extends LedgerRun {
  /** The infrastructure result job's conclusion (null: not decided). */
  readonly infrastructure: Conclusion | null;
  /** The comparison job's conclusion (null: an older ledger that did not record it). */
  readonly comparison: Conclusion | null;
}

export interface LedgerChecks {
  readonly ci: LedgerCi | null;
  readonly ci_pending: { readonly source: string; readonly at: number | null; readonly run_id: string | null } | null;
  readonly reconcile: LedgerReconcile | null;
  readonly infra_apply: LedgerRun | null;
  readonly infra_auto_apply: LedgerRun | null;
}

export type ReceiptState = 'in_progress' | 'failed' | 'other';

export type PrivateUnitAction = 'released' | 'unchanged' | 'held' | 'deferred';

export interface LedgerPrivateUnit {
  readonly source: string | null;
  readonly desired: string | null;
  readonly verified_at: number | null;
  readonly run_id: string | null;
  readonly action: PrivateUnitAction;
  readonly reason: string;
  readonly duration_s: number | null;
  readonly hold_until: number | null;
}

export interface LedgerPrivateWorkflow {
  readonly conclusion: Conclusion | null;
  readonly at: number | null;
  readonly disabled: boolean;
}

export interface LedgerUnit {
  readonly kind: 'worker' | 'vps' | 'website' | 'private' | 'unknown';
  readonly source: string | null;
  readonly verified_at: number | null;
  readonly run_id: string | null;
  readonly unverified: { readonly source: string; readonly state: ReceiptState; readonly at: number | null } | null;
  readonly private_units?: Readonly<Record<string, LedgerPrivateUnit>>;
  readonly private_workflows?: Readonly<Record<string, LedgerPrivateWorkflow>>;
}

export interface LedgerVariable {
  readonly drift: boolean;
  readonly value: string | null;
  readonly expected: string | null;
  readonly digest_only: boolean;
}

/** desired.py's verdict on a unit; any other is `other`. `failed`: its release of `source` failed (its Workers went
 * back) and Deploy waits before trying that commit again. */
export type Verdict = 'converged' | 'due' | 'held' | 'unknown' | 'untracked' | 'failed' | 'other';
const VERDICTS: readonly Verdict[] = ['converged', 'due', 'held', 'unknown', 'untracked', 'failed'];

export interface LedgerDesiredUnit {
  /** The commit Deploy releases it toward (an owner's hold's, if one is active); null when the record names none. */
  readonly source: string | null;
  readonly verdict: Verdict;
  /** When the failed release's run ended (a `failed` verdict); absent otherwise and in older records. */
  readonly failed_at?: number;
  /** A dispatch asked for a release verified at or after this (desired.py `after`); absent without one. */
  readonly after?: number;
}

export interface LedgerDesired {
  /** `controller = "on"`: Deploy releases what is due. */
  readonly controller: boolean;
  /** The newest green CI run on main the state folds in. */
  readonly source: string | null;
  readonly run_id: string | null;
  readonly units: Readonly<Record<string, LedgerDesiredUnit>>;
  /** Opaque per-private-app holds from config/deploy.toml (`private:<16hex>` → expiry epoch ms). */
  readonly private_holds?: Readonly<Record<string, number>>;
}

export interface LedgerFileDoc {
  /** The blob the branch's last tree read lists for it; null when it lists none. */
  readonly listed: string | null;
  /** The blob whose content is kept; null before one was read. */
  readonly read: string | null;
}

/** HomeState's `release_ledger` document. */
export interface LedgerDoc {
  readonly version: 1;
  readonly configured: boolean;
  /** The last tree read found the branch (true), found none (false), or none succeeded yet (null). */
  readonly branch: boolean | null;
  /** The last successful read, of the tree or a file. */
  readonly checked_at: number | null;
  /** The last successful read of the tree. */
  readonly tree_at: number | null;
  readonly files: Readonly<Record<LedgerFile, LedgerFileDoc>>;
  readonly checks: LedgerChecks | null;
  /** desired.json as kept; null before it was read (or when the branch has none). */
  readonly desired: LedgerDesired | null;
  readonly units: Readonly<Record<string, LedgerUnit>> | null;
  readonly variables: Readonly<Record<string, LedgerVariable>> | null;
  /** No read before this (the backoff), epoch ms; 0: the next due tick reads. */
  readonly next_read_at: number;
  readonly consecutive_failures: number;
}

const NO_FILE: LedgerFileDoc = { listed: null, read: null };

export const NO_LEDGER: LedgerDoc = {
  version: 1,
  configured: false,
  branch: null,
  checked_at: null,
  tree_at: null,
  files: Object.fromEntries(LEDGER_FILES.map((file) => [file, NO_FILE])) as Record<LedgerFile, LedgerFileDoc>,
  checks: null,
  desired: null,
  units: null,
  variables: null,
  next_read_at: 0,
  consecutive_failures: 0,
};

/** A stored document as this version reads it; anything else (none yet, another shape) is NO_LEDGER. */
export function storedLedger(doc: unknown): LedgerDoc {
  if (typeof doc !== 'object' || doc === null || (doc as { version?: unknown }).version !== 1) return NO_LEDGER;
  const stored = doc as Partial<LedgerDoc>;
  return { ...NO_LEDGER, ...stored, files: { ...NO_LEDGER.files, ...stored.files } };
}

type Json = Readonly<Record<string, unknown>>;

const record = (value: unknown): Json | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null;
const sha = (value: unknown): string | null => (typeof value === 'string' && SHA.test(value) ? value : null);
const conclusion = (value: unknown): Conclusion | null =>
  typeof value !== 'string'
    ? null
    : (((CONCLUSIONS as readonly string[]).includes(value) ? value : 'other') as Conclusion);

/** The run id a run or job link names; null for anything else. */
export function runIdOf(link: unknown): string | null {
  if (typeof link !== 'string') return null;
  return RUN_LINK.exec(link)?.[1] ?? null;
}

/** A run record (tools/deploy-state state.py `_run`), or null. */
function run(value: unknown, at: 'finished_at' | 'started_at' = 'finished_at'): LedgerRun | null {
  const row = record(value);
  const source = sha(row?.source);
  if (row === null || source === null) return null;
  return {
    source,
    conclusion: conclusion(row.conclusion) ?? 'other',
    at: parseTimestamp(row[at]),
    run_id: runIdOf(row.run),
  };
}

/** checks.json as kept; null when it is not one. */
export function parseChecks(value: unknown): LedgerChecks | null {
  const doc = record(value);
  if (doc?.format !== 'deploy-state-v1') return null;
  const ci = run(doc.ci);
  const jobs: Record<string, Conclusion> = {};
  for (const [unit, job] of Object.entries(record(record(doc.ci)?.deploy_jobs) ?? {})) {
    const decided = conclusion(job);
    if (UNIT.test(unit) && decided !== null && Object.keys(jobs).length < LEDGER_UNITS_MAX) jobs[unit] = decided;
  }
  const pending = run(doc.ci_pending, 'started_at');
  const reconcile = run(doc.reconcile);
  const judged = record(doc.reconcile);
  return {
    ci: ci === null ? null : { ...ci, deploy_jobs: jobs },
    ci_pending: pending === null ? null : { source: pending.source, at: pending.at, run_id: pending.run_id },
    reconcile:
      reconcile === null
        ? null
        : {
            ...reconcile,
            infrastructure: conclusion(judged?.infrastructure),
            comparison: conclusion(judged?.comparison),
          },
    infra_apply: run(doc.infra_apply),
    infra_auto_apply: run(doc.infra_auto_apply),
  };
}

function parsePrivateHolds(raw: unknown): Record<string, number> {
  const privateHolds: Record<string, number> = {};
  if (!Array.isArray(raw)) return privateHolds;
  for (const item of raw as unknown[]) {
    const row = record(item);
    const match = typeof row?.unit === 'string' ? PRIVATE_HOLD_UNIT.exec(row.unit) : null;
    const until = parseTimestamp(row?.until);
    if (match?.[1] !== undefined && until !== null && Object.keys(privateHolds).length < PRIVATE_ITEMS_MAX) {
      privateHolds[match[1]] = until;
    }
  }
  return privateHolds;
}

/** desired.json as kept (tools/deploy-state/desired.py `record`); null when it is not one. */
export function parseDesired(value: unknown): LedgerDesired | null {
  const doc = record(value);
  const convergence = record(doc?.convergence);
  if (doc?.format !== 'deploy-desired-v1' || convergence === null) return null;
  const green = record(doc.green);
  const asked = record(doc.units);
  const units: Record<string, LedgerDesiredUnit> = {};
  for (const name of Object.keys(convergence).sort()) {
    const row = record(convergence[name]);
    if (row === null || !UNIT.test(name) || Object.keys(units).length >= LEDGER_UNITS_MAX) continue;
    const verdict = typeof row.state === 'string' ? row.state : '';
    const failedAt = verdict === 'failed' ? parseTimestamp(row.failed_at) : null;
    const after = parseTimestamp(record(asked?.[name])?.after);
    units[name] = {
      source: sha(row.desired),
      verdict: (VERDICTS as readonly string[]).includes(verdict) ? (verdict as Verdict) : 'other',
      ...(failedAt === null ? {} : { failed_at: failedAt }),
      ...(after === null ? {} : { after }),
    };
  }
  const privateHolds = parsePrivateHolds(doc.holds);
  return {
    controller: doc.controller === 'on',
    source: sha(green?.source),
    run_id: runIdOf(green?.run),
    units,
    ...(Object.keys(privateHolds).length === 0 ? {} : { private_holds: privateHolds }),
  };
}

const KINDS = new Set(['worker', 'vps', 'website', 'private']);
const IN_PROGRESS = new Set(['pending', 'queued', 'in_progress']);
const FAILED = new Set(['failure', 'error']);

function parsePrivateUnits(raw: unknown): Record<string, LedgerPrivateUnit> | undefined {
  const map = record(raw);
  if (map === null) return undefined;
  const kept: Record<string, LedgerPrivateUnit> = {};
  for (const key of Object.keys(map).sort()) {
    if (!OPAQUE_ID.test(key) || Object.keys(kept).length >= PRIVATE_ITEMS_MAX) continue;
    const row = record(map[key]);
    if (row === null) continue;
    const action = typeof row.action === 'string' && PRIVATE_ACTIONS.has(row.action) ? row.action : null;
    const reason = typeof row.reason === 'string' && RELEASE_CODE.test(row.reason) ? row.reason : null;
    if (action === null || reason === null) continue;
    const duration =
      typeof row.duration_s === 'number' &&
      Number.isInteger(row.duration_s) &&
      row.duration_s >= 0 &&
      row.duration_s <= PRIVATE_DURATION_MAX
        ? row.duration_s
        : null;
    kept[key] = {
      source: sha(row.source),
      desired: sha(row.desired),
      verified_at: parseTimestamp(row.verified_at),
      run_id: typeof row.run_id === 'string' && RUN_ID.test(row.run_id) ? row.run_id : null,
      action: action as PrivateUnitAction,
      reason,
      duration_s: duration,
      hold_until: parseTimestamp(row.hold_until),
    };
  }
  return Object.keys(kept).length === 0 ? undefined : kept;
}

function parsePrivateWorkflows(raw: unknown): Record<string, LedgerPrivateWorkflow> | undefined {
  const map = record(raw);
  if (map === null) return undefined;
  const kept: Record<string, LedgerPrivateWorkflow> = {};
  for (const key of Object.keys(map).sort()) {
    if (!OPAQUE_ID.test(key) || Object.keys(kept).length >= PRIVATE_ITEMS_MAX) continue;
    const row = record(map[key]);
    if (row === null) continue;
    kept[key] = {
      conclusion: row.conclusion === null || row.conclusion === undefined ? null : conclusion(row.conclusion),
      at: parseTimestamp(row.at),
      disabled: row.disabled === true,
    };
  }
  return Object.keys(kept).length === 0 ? undefined : kept;
}

/**
 * The latest time the newest private receipt, which `private_units` and `private_workflows` come from, is known to have
 * been written at or after: the newest release and run it names; null when it names none. Not the unit's `verified_at`,
 * which is the last lane run's, also one that released nothing and wrote no receipt.
 */
export function privateObservedAt(unit: LedgerUnit | undefined): number | null {
  const times = [
    ...Object.values(unit?.private_units ?? {}).map((row) => row.verified_at),
    ...Object.values(unit?.private_workflows ?? {}).map((row) => row.at),
  ].filter((at) => at !== null);
  return times.length === 0 ? null : Math.max(...times);
}

/** A unit's record (tools/deploy-state state.py `release`), or null. */
function unit(value: unknown): LedgerUnit | null {
  const row = record(value);
  if (row === null) return null;
  const pending = record(row.unverified);
  const pendingSource = sha(pending?.source);
  const state = typeof pending?.state === 'string' ? pending.state : '';
  const source = sha(row.source);
  const kind = typeof row.kind === 'string' && KINDS.has(row.kind) ? (row.kind as LedgerUnit['kind']) : 'unknown';
  const privateUnits = kind === 'private' ? parsePrivateUnits(row.private_units) : undefined;
  const privateWorkflows = kind === 'private' ? parsePrivateWorkflows(row.private_workflows) : undefined;
  return {
    kind,
    source,
    verified_at: source === null ? null : parseTimestamp(row.verified_at),
    run_id: source === null ? null : runIdOf(row.run),
    unverified:
      pendingSource === null
        ? null
        : {
            source: pendingSource,
            state: IN_PROGRESS.has(state) ? 'in_progress' : FAILED.has(state) ? 'failed' : 'other',
            at: parseTimestamp(pending?.created_at),
          },
    ...(privateUnits === undefined ? {} : { private_units: privateUnits }),
    ...(privateWorkflows === undefined ? {} : { private_workflows: privateWorkflows }),
  };
}

/** releases.json's units as kept; null when it is not one. */
export function parseReleases(value: unknown): Record<string, LedgerUnit> | null {
  const doc = record(value);
  const units = record(doc?.units);
  if (doc?.format !== 'deploy-state-v1' || units === null) return null;
  const kept: Record<string, LedgerUnit> = {};
  for (const name of Object.keys(units).sort()) {
    const parsed = UNIT.test(name) ? unit(units[name]) : null;
    if (parsed !== null && Object.keys(kept).length < LEDGER_UNITS_MAX) kept[name] = parsed;
  }
  return kept;
}

const value = (raw: unknown): string | null => (typeof raw === 'string' && VARIABLE_VALUE.test(raw) ? raw : null);

/** variables.json's variables as kept; null when it is not one. */
export function parseVariables(raw: unknown): Record<string, LedgerVariable> | null {
  const doc = record(raw);
  const variables = record(doc?.variables);
  if (doc?.format !== 'deploy-state-v1' || variables === null) return null;
  const kept: Record<string, LedgerVariable> = {};
  for (const name of Object.keys(variables).sort()) {
    const row = record(variables[name]);
    if (row === null || !VARIABLE.test(name) || Object.keys(kept).length >= LEDGER_VARIABLES_MAX) continue;
    const digestOnly = 'sha256' in row;
    kept[name] = {
      drift: row.state !== 'match',
      value: digestOnly ? null : value(row.value),
      expected: row.state === 'match' ? null : value(row.expected),
      digest_only: digestOnly,
    };
  }
  return kept;
}

/** The blobs a tree answer lists for the ledger files; null when it is not a tree. */
export function listedBlobs(answer: unknown): Record<LedgerFile, string | null> | null {
  const tree = record(answer)?.tree;
  if (!Array.isArray(tree)) return null;
  const listed = Object.fromEntries(LEDGER_FILES.map((file) => [file, null])) as Record<LedgerFile, string | null>;
  for (const entry of tree as unknown[]) {
    const row = record(entry);
    const path = row?.path;
    if (row?.type === 'blob' && typeof path === 'string' && (LEDGER_FILES as readonly string[]).includes(path)) {
      listed[path as LedgerFile] = sha(row.sha);
    }
  }
  return listed;
}

/** The file the next read is for: the first whose listed blob is not the one read; null when none. */
export function nextFile(doc: LedgerDoc): LedgerFile | null {
  return (
    LEDGER_FILES.find((file) => doc.files[file].listed !== null && doc.files[file].listed !== doc.files[file].read) ??
    null
  );
}

type Read =
  | { readonly ok: true; readonly status: number; readonly body: unknown }
  | { readonly ok: false; readonly code: string; readonly asked: number | null };

/** One GET of the API; a 404 is an answer (the branch is missing), never throws. */
async function get(
  config: { repository: string; token: string },
  path: string,
  accept: string,
  now: number,
  fetcher: ActionsFetch,
): Promise<Read> {
  let response: Response;
  try {
    response = await fetcher(`https://api.github.com/repos/${config.repository}/${path}`, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        accept,
        authorization: `Bearer ${config.token}`,
        'x-github-api-version': '2026-03-10',
        'user-agent': 'home',
      },
      signal: AbortSignal.timeout(ACTIONS_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return { ok: false, code: timedOut ? 'timeout' : 'network_error', asked: null };
  }
  if (response.status !== 200) {
    const asked = response.status === 403 || response.status === 429 ? askedWaitMs(response, now) : null;
    // Never read: an error's text is not kept, and its links are not followed.
    await response.body?.cancel();
    if (response.status === 404) return { ok: true, status: 404, body: null };
    return {
      ok: false,
      code: response.status === 429 || asked !== null ? 'rate_limited' : `http_${String(response.status)}`,
      asked,
    };
  }
  let text: string | null;
  try {
    text = await boundedText(response, LEDGER_MAX_RESPONSE_BYTES);
  } catch {
    return { ok: false, code: 'invalid_response', asked: null };
  }
  if (text === null) return { ok: false, code: 'too_large', asked: null };
  try {
    return { ok: true, status: 200, body: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, code: 'invalid_response', asked: null };
  }
}

/** A file's content into the document (history.json has its own documents); null when it is not that file's shape. */
function withFile(doc: LedgerDoc, file: LedgerFile, body: unknown): LedgerDoc | null {
  if (file === 'checks.json') {
    const checks = parseChecks(body);
    return checks === null ? null : { ...doc, checks };
  }
  if (file === 'desired.json') {
    const desired = parseDesired(body);
    return desired === null ? null : { ...doc, desired };
  }
  if (file === HISTORY_FILE) return doc;
  if (file === 'releases.json') {
    const units = parseReleases(body);
    return units === null ? null : { ...doc, units };
  }
  const variables = parseVariables(body);
  return variables === null ? null : { ...doc, variables };
}

export interface LedgerPoll {
  readonly doc: LedgerDoc;
  /** history.json's days when it was read (release-history.ts keeps them, not `doc`). */
  readonly history?: HistoryDays;
  /** Outbound requests made: at most the budget's. */
  readonly calls: number;
  /** For the tick's log: not_configured, backoff, fresh, tree, a file's name, missing, or the failure's code. */
  readonly outcome: string;
}

const failed = (doc: LedgerDoc, code: string, asked: number | null, now: number): LedgerPoll => {
  const failures = doc.consecutive_failures + 1;
  return {
    doc: { ...doc, next_read_at: now + backoffMs(failures, asked), consecutive_failures: failures },
    calls: 1,
    outcome: code,
  };
};

/** The read of one file's listed blob, as raw bytes. */
async function readFile(
  config: { repository: string; token: string },
  doc: LedgerDoc,
  file: LedgerFile,
  now: number,
  fetcher: ActionsFetch,
): Promise<LedgerPoll> {
  const blob = doc.files[file].listed ?? '';
  const read = await get(config, `git/blobs/${blob}`, 'application/vnd.github.raw+json', now, fetcher);
  if (!read.ok) return failed(doc, read.code, read.asked, now);
  // A blob that is gone (404) or not that file's shape is skipped: the next tree read lists what is there now.
  const history = read.status === 200 && file === HISTORY_FILE ? parseHistory(read.body) : undefined;
  const next = read.status === 200 && history !== null ? withFile(doc, file, read.body) : null;
  if (next === null) return failed(doc, read.status === 404 ? 'blob_missing' : 'invalid_file', null, now);
  return {
    doc: {
      ...next,
      files: { ...doc.files, [file]: { listed: blob, read: blob } },
      checked_at: now,
      next_read_at: 0,
      consecutive_failures: 0,
    },
    ...(history == null ? {} : { history }),
    calls: 1,
    outcome: file,
  };
}

/** The read of the branch's tree: which blob each file has now. */
async function readTree(
  config: { repository: string; token: string },
  doc: LedgerDoc,
  now: number,
  fetcher: ActionsFetch,
): Promise<LedgerPoll> {
  const read = await get(config, `git/trees/${LEDGER_BRANCH}`, 'application/vnd.github+json', now, fetcher);
  if (!read.ok) return failed(doc, read.code, read.asked, now);
  const listed = read.status === 200 ? listedBlobs(read.body) : null;
  if (read.status === 200 && listed === null) return failed(doc, 'invalid_response', null, now);
  const files = Object.fromEntries(
    LEDGER_FILES.map((file) => [file, { listed: listed?.[file] ?? null, read: doc.files[file].read }]),
  ) as Record<LedgerFile, LedgerFileDoc>;
  return {
    doc: {
      ...doc,
      branch: listed !== null,
      files,
      checked_at: now,
      tree_at: now,
      next_read_at: 0,
      consecutive_failures: 0,
    },
    calls: 1,
    outcome: listed === null ? 'missing' : 'tree',
  };
}

/** How much one read may do: requests, how old the tree's last read must be to read it again, and whether the tree
 * comes before the files listed by its last read. */
export interface LedgerBudget {
  readonly calls: number;
  readonly tree_every_ms: number;
  readonly tree_first: boolean;
}
/** The tick's: one request, a file listed but not read first, else the tree once LEDGER_READ_INTERVAL_MS passed. */
export const TICK_BUDGET: LedgerBudget = {
  calls: RELEASES_CALLS_PER_TICK,
  tree_every_ms: LEDGER_READ_INTERVAL_MS,
  tree_first: false,
};
/** Opening 发布: the tree once LEDGER_VIEW_FRESH_MS passed, then every file whose blob changed, in one go. */
export const VIEW_BUDGET: LedgerBudget = {
  calls: RELEASES_CALLS_PER_VIEW,
  tree_every_ms: LEDGER_VIEW_FRESH_MS,
  tree_first: true,
};

/**
 * One read of the ledger within `budget` (the tick's by default): nothing without the token (the document is reset),
 * nothing before `next_read_at`; else, request by request, the first file whose listed blob was not read or the tree
 * once its last read is `tree_every_ms` old (the tree first when `tree_first`), the tree at most once. The first failed
 * request ends the read. Never throws.
 */
export async function pollLedger(
  env: ActionsEnv,
  previous: LedgerDoc,
  now: number,
  fetcher: ActionsFetch = (url, init) => globalThis.fetch(url, init),
  budget: LedgerBudget = TICK_BUDGET,
): Promise<LedgerPoll> {
  const config = actionsConfig(env);
  if (config === null) return { doc: NO_LEDGER, calls: 0, outcome: 'not_configured' };
  let doc: LedgerDoc = previous.configured ? previous : { ...NO_LEDGER, configured: true };
  if (now < doc.next_read_at) return { doc, calls: 0, outcome: 'backoff' };
  let calls = 0;
  let treeRead = false;
  let history: HistoryDays | undefined;
  const outcomes: string[] = [];
  while (calls < budget.calls) {
    const file = nextFile(doc);
    const treeDue = !treeRead && (doc.tree_at === null || now - doc.tree_at >= budget.tree_every_ms);
    let poll: LedgerPoll;
    if (treeDue && (budget.tree_first || file === null)) {
      treeRead = true;
      poll = await readTree(config, doc, now, fetcher);
    } else if (file !== null) {
      poll = await readFile(config, doc, file, now, fetcher);
    } else {
      break;
    }
    doc = poll.doc;
    history = poll.history ?? history;
    calls += poll.calls;
    outcomes.push(poll.outcome);
    if (poll.doc.consecutive_failures > 0) break;
  }
  return {
    doc,
    ...(history === undefined ? {} : { history }),
    calls,
    outcome: outcomes.length === 0 ? 'fresh' : outcomes.join('+'),
  };
}
