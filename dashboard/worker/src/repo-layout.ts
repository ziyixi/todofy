/**
 * The repository's layout around the guarded paths (docs/design.md §4.3), so the ops round, which cannot read the
 * repository, can name a code change's scope that Home approves itself: for an item's app directory on `main`, the
 * directory whole when it holds no guarded path, nothing when the policy guards it whole, and otherwise what is left of
 * it split into its unguarded files and directories (guardrails/rules.ts touchesGuarded holds for none of them). Read
 * through GitHub's REST API with the same optional read-only GITHUB_ACTIONS_TOKEN as github-actions.ts (the repository is
 * public, so reading its trees needs no further permission). Information only: it decides nothing, and an approval still
 * checks the scope the plan names.
 *
 * - Cost: at most LAYOUT_CALLS_PER_TICK (one) request per tick: `main`'s top-level tree, or the whole tree of one app
 *   directory that holds a guarded path; of those not read for LAYOUT_READ_INTERVAL_MS (a directory's also when the policy
 *   changed since), the one tried least recently. A failed read waits as github-actions.ts's do (backoffMs). An answer is
 *   read up to LAYOUT_MAX_RESPONSE_BYTES; a larger one is a failed read.
 * - What is kept: the top-level directories' names, and per split directory its split (at most LAYOUT_PATHS_MAX paths)
 *   and the policy it was split under; never a SHA, a size, a URL or any other part of an answer, and no URL from one is
 *   followed (redirects are not followed either).
 *
 * Pure functions and one fetch: HomeState's tick runs pollLayout (state-tick.ts) and the agent's item read (gate-round.ts)
 * reads fixScopeOf.
 */
import { LAYOUT_CALLS_PER_TICK } from './api-types.ts';
import {
  ACTIONS_TIMEOUT_MS,
  actionsConfig,
  ACTIONS_DISABLED_CODE,
  ACTIONS_NO_RUNNER_CODE,
  ACTIONS_OVERDUE_CODE,
  ACTIONS_WORKFLOWS,
  askedWaitMs,
  backoffMs,
  boundedText,
  type ActionsEnv,
  type ActionsFetch,
} from './github-actions.ts';
import { coversPath, touchesGuarded } from './guardrails/rules.ts';
import { isScopePath } from './items/schema.ts';
import type { OpsPolicy } from './ops-policy.ts';
import { DAY_MS, HOUR_MS } from './time.ts';

export { LAYOUT_CALLS_PER_TICK };
/** A tree is read again once its last read is this old. */
export const LAYOUT_READ_INTERVAL_MS = 6 * HOUR_MS;
/** A layout read longer ago than this is not served: the ops round then names the app's directory as before. */
export const LAYOUT_STALE_MS = 2 * DAY_MS;
/** A larger answer is a failed read; the largest app directory's whole tree measured about 80 KiB. */
export const LAYOUT_MAX_RESPONSE_BYTES = 1024 * 1024;
/** Paths kept per split directory, sorted; past it the split is `truncated`. */
export const LAYOUT_PATHS_MAX = 128;
/** Top-level directories kept. */
export const LAYOUT_TOP_MAX = 128;
/** The top level's key in the document. */
export const TOP = '';

export interface LayoutEntry {
  /** The last successful read. */
  readonly checked_at: number | null;
  /** The last read, successful or not. */
  readonly tried_at: number | null;
  /** This tree's reads failed this many times in a row. */
  readonly failures: number;
  /**
   * The top level: its directories' names. A directory: its split, repository-relative and sorted, or null when `main`
   * has no such directory.
   */
  readonly paths: readonly string[] | null;
  /** More paths than kept (or GitHub cut its answer short). */
  readonly truncated: boolean;
  /** The policy (its sha256) a directory was split under; '' for the top level. */
  readonly policy: string;
}

/** HomeState's `repo_layout` document. */
export interface LayoutDoc {
  readonly version: 1;
  readonly configured: boolean;
  /** By TOP or directory name. */
  readonly entries: Readonly<Record<string, LayoutEntry>>;
  /** No read before this (the backoff), epoch ms; 0: the next due tick reads. */
  readonly next_read_at: number;
  readonly consecutive_failures: number;
}

export const NO_LAYOUT: LayoutDoc = {
  version: 1,
  configured: false,
  entries: {},
  next_read_at: 0,
  consecutive_failures: 0,
};

/** A stored document as this version reads it; anything else (none yet, another shape) is NO_LAYOUT. */
export function storedLayout(doc: unknown): LayoutDoc {
  if (typeof doc !== 'object' || doc === null || (doc as { version?: unknown }).version !== 1) return NO_LAYOUT;
  return { ...NO_LAYOUT, ...(doc as Partial<LayoutDoc>) };
}

/** Whether an entry of the policy's guarded paths covers `path` whole. */
function guardedWhole(policy: OpsPolicy, path: string): boolean {
  return policy.policy.home_only.guarded_paths.some((pattern) => coversPath(pattern, path));
}

/** The item sources the policy's rules name: the app directories an item can come from. */
function ruleSources(policy: OpsPolicy): Set<string> {
  return new Set(policy.rules.map((rule) => rule.source));
}

/**
 * The directories to split: top-level directories named like an item source that hold a guarded path without being
 * guarded whole, sorted.
 */
export function splitDirs(policy: OpsPolicy, doc: LayoutDoc): string[] {
  const top = doc.entries[TOP]?.paths ?? [];
  const sources = ruleSources(policy);
  return top.filter((dir) => sources.has(dir) && touchesGuarded(policy, [dir]) && !guardedWhole(policy, dir));
}

/** Whether `key`'s tree is due: never read successfully, read LAYOUT_READ_INTERVAL_MS ago, or split under another policy. */
function due(doc: LayoutDoc, key: string, policy: OpsPolicy, now: number): boolean {
  const entry = doc.entries[key];
  const checked = entry?.checked_at ?? null;
  if (checked === null || now - checked >= LAYOUT_READ_INTERVAL_MS) return true;
  return key !== TOP && entry?.policy !== policy.sha256;
}

/** The tree the next read is for: of those due, the one tried least recently (never tried first); null while none is. */
export function nextTree(doc: LayoutDoc, policy: OpsPolicy, now: number): string | null {
  let next: string | null = null;
  let oldest = Infinity;
  for (const key of [TOP, ...splitDirs(policy, doc)]) {
    if (!due(doc, key, policy, now)) continue;
    const entry = doc.entries[key];
    const tried = entry?.tried_at ?? entry?.checked_at ?? -Infinity;
    if (tried < oldest) {
      oldest = tried;
      next = key;
    }
  }
  return next;
}

/** The read's URL: `main`'s top-level tree, or a directory's whole tree. */
export function treeUrl(repository: string, key: string): string {
  const base = `https://api.github.com/repos/${repository}/git/trees/`;
  return key === TOP ? `${base}main` : `${base}${encodeURIComponent(`main:${key}`)}?recursive=1`;
}

interface Listed {
  /** Paths relative to the tree read, each with whether it is a directory. */
  readonly rows: readonly { readonly path: string; readonly dir: boolean }[];
  readonly truncated: boolean;
}

/** The rows of a trees answer, keeping only paths a scope can name and their kind; null when it is not one. */
export function listedTree(answer: unknown): Listed | null {
  if (typeof answer !== 'object' || answer === null) return null;
  const { tree, truncated } = answer as { tree?: unknown; truncated?: unknown };
  if (!Array.isArray(tree)) return null;
  const rows: { path: string; dir: boolean }[] = [];
  for (const row of tree as unknown[]) {
    if (typeof row !== 'object' || row === null) continue;
    const { path, type } = row as { path?: unknown; type?: unknown };
    if (!isScopePath(path) || (type !== 'blob' && type !== 'tree' && type !== 'commit')) continue;
    rows.push({ path, dir: type === 'tree' });
  }
  return { rows, truncated: truncated === true };
}

/**
 * `dir` split around the policy's guarded paths: itself when it touches none, nothing when one covers it, else its
 * children's splits; repository paths, sorted. `children` maps a directory to its entries' paths.
 */
export function splitTree(policy: OpsPolicy, dir: string, children: ReadonlyMap<string, readonly string[]>): string[] {
  if (guardedWhole(policy, dir)) return [];
  if (!touchesGuarded(policy, [dir])) return [dir];
  return (children.get(dir) ?? []).flatMap((child) => splitTree(policy, child, children)).sort();
}

/** A successful read's entry: the top level's directories, or `dir`'s split. */
export function readEntry(policy: OpsPolicy, key: string, listed: Listed, now: number): LayoutEntry {
  const read = { checked_at: now, tried_at: now, failures: 0 };
  if (key === TOP) {
    const dirs = listed.rows.filter((row) => row.dir && !row.path.includes('/')).map((row) => row.path);
    dirs.sort();
    return { ...read, paths: dirs.slice(0, LAYOUT_TOP_MAX), truncated: dirs.length > LAYOUT_TOP_MAX, policy: '' };
  }
  // Each path under its parent, and each of its directories under theirs, so a row GitHub left out loses nothing.
  const children = new Map<string, Set<string>>();
  for (const row of listed.rows) {
    for (let path = `${key}/${row.path}`; path.includes('/'); path = path.slice(0, path.lastIndexOf('/'))) {
      const parent = path.slice(0, path.lastIndexOf('/'));
      const known = children.get(parent) ?? new Set<string>();
      known.add(path);
      children.set(parent, known);
    }
  }
  const paths = splitTree(policy, key, new Map([...children].map(([dir, kids]) => [dir, [...kids]])));
  return {
    ...read,
    paths: paths.slice(0, LAYOUT_PATHS_MAX),
    truncated: listed.truncated || paths.length > LAYOUT_PATHS_MAX,
    policy: policy.sha256,
  };
}

export interface LayoutPoll {
  readonly doc: LayoutDoc;
  /** Outbound requests made: 0 or 1. */
  readonly calls: number;
  /** For the tick's log: not_configured, no_policy, backoff, fresh, ok, absent, or the failure's code. */
  readonly outcome: string;
}

type ReadOutcome =
  | { readonly ok: true; readonly listed: Listed | null }
  | { readonly ok: false; readonly code: string; readonly asked: number | null };

/** One read of `key`'s tree (a 404: no such directory, `listed` null); never throws. */
async function readTree(
  config: { repository: string; token: string },
  key: string,
  now: number,
  fetcher: ActionsFetch,
): Promise<ReadOutcome> {
  let response: Response;
  try {
    response = await fetcher(treeUrl(config.repository, key), {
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
    return { ok: false, code: timedOut ? 'timeout' : 'network_error', asked: null };
  }
  if (response.status !== 200) {
    const asked = response.status === 403 || response.status === 429 ? askedWaitMs(response, now) : null;
    // Never read: an error's text is not kept, and its links are not followed.
    await response.body?.cancel();
    if (response.status === 404 && key !== TOP) return { ok: true, listed: null };
    return {
      ok: false,
      code: response.status === 429 || asked !== null ? 'rate_limited' : `http_${String(response.status)}`,
      asked,
    };
  }
  let text: string | null;
  try {
    text = await boundedText(response, LAYOUT_MAX_RESPONSE_BYTES);
  } catch {
    return { ok: false, code: 'invalid_response', asked: null };
  }
  if (text === null) return { ok: false, code: 'too_large', asked: null };
  let listed: Listed | null;
  try {
    listed = listedTree(JSON.parse(text));
  } catch {
    listed = null;
  }
  return listed === null ? { ok: false, code: 'invalid_response', asked: null } : { ok: true, listed };
}

/** The document with only the top level and the directories still split, so one no longer split is not kept. */
function pruned(doc: LayoutDoc, policy: OpsPolicy): LayoutDoc {
  const keep = new Set([TOP, ...splitDirs(policy, doc)]);
  const entries = Object.fromEntries(Object.entries(doc.entries).filter(([key]) => keep.has(key)));
  return Object.keys(entries).length === Object.keys(doc.entries).length ? doc : { ...doc, entries };
}

/**
 * The tick's read (at most one request): nothing without the token (the document is reset) or a policy, nothing before
 * `next_read_at` or while every tree is fresh, else the tree nextTree picks. Never throws.
 */
export async function pollLayout(
  env: ActionsEnv,
  previous: LayoutDoc,
  policy: OpsPolicy | null,
  now: number,
  fetcher: ActionsFetch = (url, init) => globalThis.fetch(url, init),
): Promise<LayoutPoll> {
  const config = actionsConfig(env);
  if (config === null) return { doc: NO_LAYOUT, calls: 0, outcome: 'not_configured' };
  const doc: LayoutDoc = previous.configured ? previous : { ...NO_LAYOUT, configured: true };
  if (policy === null) return { doc, calls: 0, outcome: 'no_policy' };
  if (now < doc.next_read_at) return { doc, calls: 0, outcome: 'backoff' };
  const key = nextTree(doc, policy, now);
  if (key === null) return { doc: pruned(doc, policy), calls: 0, outcome: 'fresh' };
  const read = await readTree(config, key, now, fetcher);
  if (!read.ok) {
    const failures = doc.consecutive_failures + 1;
    const entry = doc.entries[key];
    const failed: LayoutEntry = {
      checked_at: entry?.checked_at ?? null,
      tried_at: now,
      failures: (entry?.failures ?? 0) + 1,
      paths: entry?.paths ?? null,
      truncated: entry?.truncated ?? false,
      policy: entry?.policy ?? '',
    };
    return {
      doc: {
        ...doc,
        entries: { ...doc.entries, [key]: failed },
        next_read_at: now + backoffMs(failures, read.asked),
        consecutive_failures: failures,
      },
      calls: 1,
      outcome: read.code,
    };
  }
  const entry: LayoutEntry =
    read.listed === null
      ? { checked_at: now, tried_at: now, failures: 0, paths: null, truncated: false, policy: policy.sha256 }
      : readEntry(policy, key, read.listed, now);
  const next: LayoutDoc = {
    ...doc,
    entries: { ...doc.entries, [key]: entry },
    next_read_at: 0,
    consecutive_failures: 0,
  };
  return { doc: pruned(next, policy), calls: 1, outcome: read.listed === null ? 'absent' : 'ok' };
}

/** What the agent's item read carries as `fix_scope`. */
export interface FixScope {
  /** The app's directory. */
  readonly root: string;
  /** What a code change may name and Home still approve itself; none when the directory is guarded whole. */
  readonly paths: readonly string[];
  /** More paths exist than listed. */
  readonly truncated: boolean;
}

/** A successful read of `key` that is not stale, or null. */
function fresh(doc: LayoutDoc, key: string, now: number): LayoutEntry | null {
  const entry = doc.entries[key];
  const checked = entry?.checked_at ?? null;
  return entry === undefined || checked === null || now - checked > LAYOUT_STALE_MS ? null : entry;
}

/** Paths a private app's scope serves (the agent's FixScope.paths max_items); its split holds them all (fix-splits.ts). */
export const PRIVATE_SCOPE_PATHS_MAX = 256;

/**
 * The fix scope of an item of `app` (its source): null without a policy, a fresh layout, or a top-level directory of
 * that name. A split directory's paths are checked against the policy now, so one a newer guarded path touches is left
 * out until the next read splits it again.
 */
export function fixScopeOf(policy: OpsPolicy | null, doc: LayoutDoc, app: string, now: number): FixScope | null {
  const top = fresh(doc, TOP, now);
  if (policy === null || !doc.configured || top?.paths?.includes(app) !== true) return null;
  if (guardedWhole(policy, app)) return { root: app, paths: [], truncated: false };
  if (!touchesGuarded(policy, [app])) return { root: app, paths: [app], truncated: false };
  const split = fresh(doc, app, now);
  if (split?.paths == null) return null;
  return {
    root: app,
    paths: split.paths.filter((path) => !touchesGuarded(policy, [path])),
    truncated: split.truncated,
  };
}

/**
 * The fix scope of an item of a private app's entry: its directory (`root`, as the private catalogue names it) whole
 * when no guarded path touches it, nothing when one covers it, and otherwise the split the parent wrote (`split`,
 * fix-splits.ts; Home reads no private tree), checked against the policy now as a public split is, so a path a newer
 * guarded entry touches is left out; without a split, nothing Home approves itself. Null without a policy.
 */
export function privateFixScope(
  policy: OpsPolicy | null,
  root: string,
  split: readonly string[] = [],
): FixScope | null {
  if (policy === null) return null;
  if (guardedWhole(policy, root)) return { root, paths: [], truncated: false };
  if (!touchesGuarded(policy, [root])) return { root, paths: [root], truncated: false };
  const paths = split.filter((path) => !touchesGuarded(policy, [path]));
  return {
    root,
    paths: paths.slice(0, PRIVATE_SCOPE_PATHS_MAX),
    truncated: paths.length > PRIVATE_SCOPE_PATHS_MAX,
  };
}

/** Where the workflows are, under the repository's root. */
const WORKFLOWS_DIR = '.github/workflows';

/**
 * The fix scope of one of Home's own GitHub Actions items (github-actions.ts): the failing workflow's file, or the
 * workflows' directory for the overdue and disabled warnings, each with no path Home approves itself. A failed run's
 * cause can lie anywhere in the repository and only its log tells where, which the ops round cannot read; so the plan
 * names the workflow, the approval stays the owner's (the directory is guarded), and the fix run reads the run's failed
 * job, explains it when work in progress already fixes it, and otherwise hands it to a project thread with the cause.
 * Null for any other code.
 */
export function actionsFixScope(code: string): FixScope | null {
  const workflow = ACTIONS_WORKFLOWS.find((entry) => entry.code === code);
  if (workflow !== undefined) return { root: `${WORKFLOWS_DIR}/${workflow.file}`, paths: [], truncated: false };
  if ([ACTIONS_NO_RUNNER_CODE, ACTIONS_OVERDUE_CODE, ACTIONS_DISABLED_CODE].includes(code))
    return { root: WORKFLOWS_DIR, paths: [], truncated: false };
  return null;
}

/**
 * Whether every path of a code change's `scope` lies where the repository has code: under a top-level directory of
 * `main`'s last fresh read, or under a private app's directory (`privateRoots`). Without a fresh read of the top level
 * nothing is judged (true), so an approval then checks only the guarded paths, as before the layout was read.
 */
export function scopeKnown(
  doc: LayoutDoc,
  scope: readonly string[],
  privateRoots: readonly string[],
  now: number,
): boolean {
  const top = fresh(doc, TOP, now)?.paths;
  if (!doc.configured || top == null) return true;
  return scope.every((path) =>
    path.startsWith('private/')
      ? privateRoots.some((root) => coversPath(root, path))
      : top.includes(path.split('/')[0] ?? ''),
  );
}
