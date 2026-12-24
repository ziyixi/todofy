/**
 * CI and infrastructure merges on `main` (docs/design.md §4.2): which commits of the last days changed this repository's
 * workflows, composite actions, OpenTofu, VPS platform (its manifests, Flux and programs), private pin, release tools or
 * mailbox app, read through GitHub's REST API with the same optional read-only GITHUB_ACTIONS_TOKEN as github-actions.ts
 * (the repository is public, so listing its commits needs no further permission). Information only: the brief lists them
 * (items/brief.ts `infra_changes`; a full read reports when its window holds one, never with a reason or in a light
 * read); the digest never reports them, so a merge is never a warning.
 *
 * - Cost: at most CHANGES_CALLS_PER_TICK (one) request per tick, for a watched path not read for CHANGES_READ_INTERVAL_MS,
 *   the one tried least recently (so a path whose reads keep failing does not hold the others back). A failed read waits
 *   as github-actions.ts's do (backoffMs). An answer is read up to CHANGES_MAX_RESPONSE_BYTES; a larger one is a failed read.
 * - What is kept: per commit its SHA, its commit time, the pull request number its first line ends with (`(#123)`, a
 *   squash merge) or starts with (`Merge pull request #123`), and the watched areas it changed; never a message, an
 *   author, a URL or any other text of the answer, and no URL from it is followed (redirects are not followed either).
 * - Kept CHANGES_RETENTION_MS, longer than the brief's longest window, and at most CHANGES_MAX_COMMITS commits.
 *
 * Pure functions and one fetch: HomeState's tick runs pollChanges (state.ts) and the brief reads changesView.
 */
import { CHANGES_CALLS_PER_TICK } from './api-types.ts';
import {
  ACTIONS_TIMEOUT_MS,
  actionsConfig,
  askedWaitMs,
  backoffMs,
  boundedText,
  type ActionsEnv,
  type ActionsFetch,
} from './github-actions.ts';
import { DAY_MS, HOUR_MS, iso, parseTimestamp } from './time.ts';

/**
 * The watched paths, each with the area code a commit that changed it carries, in the order areas are listed: one path
 * per area (readArea moves an area to exactly its path's listed commits). `private` is the private repository's pin,
 * `release`, `vps_release` and `cloud_config` the shared release tools, the VPS's and the Cloudflare configuration's,
 * `mailbox` the app that holds the mailbox grant.
 */
export const CHANGES_PATHS = [
  { path: '.github/workflows', area: 'workflows' },
  { path: '.github/actions', area: 'actions' },
  { path: 'infra', area: 'infra' },
  { path: 'platform', area: 'cluster' },
  { path: 'private', area: 'private' },
  { path: 'tools/cloud-release', area: 'release' },
  { path: 'tools/flux-release', area: 'vps_release' },
  { path: 'tools/cloud-config', area: 'cloud_config' },
  { path: 'mailsort', area: 'mailbox' },
] as const;
export type ChangesArea = (typeof CHANGES_PATHS)[number]['area'];
export const CHANGES_AREAS: readonly ChangesArea[] = CHANGES_PATHS.map((entry) => entry.area);
/** The areas the brief's `areas` carries; the others go in `more_areas` (a later field of the same entry). */
const FIRST_AREAS: ReadonlySet<ChangesArea> = new Set<ChangesArea>(['workflows', 'actions', 'infra', 'cluster']);
/** The brief says `release` for both release tools: its reader needs no second word (ops_agent.proto `more_areas`). */
const told = (area: ChangesArea): ChangesArea => (area === 'vps_release' ? 'release' : area);

export { CHANGES_CALLS_PER_TICK };
/** A path is read again once its last read is this old. */
export const CHANGES_READ_INTERVAL_MS = 2 * HOUR_MS;
/** Commits asked for per read; a full page marks the path truncated (older commits of the period may be missing). */
export const CHANGES_PER_PAGE = 50;
/**
 * A larger answer is a failed read. A listed commit carries its whole message, and a squash merge's is its pull request's
 * description: about 6 KiB each but up to about 100 KiB, so a full page of the workflows measured about 330 KiB.
 */
export const CHANGES_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
/** How far back a read asks and what is kept: a day longer than the brief's longest window (items/brief.ts WINDOW_MAX_MS). */
export const CHANGES_RETENTION_MS = 8 * DAY_MS;
export const CHANGES_MAX_COMMITS = 200;
/** A path unread this long, or reads (of any path, or of one path) failing this many times in a row, make the list `unavailable`. */
export const CHANGES_STALE_MS = 12 * HOUR_MS;
export const CHANGES_UNAVAILABLE_AFTER_FAILURES = 2;
/** The brief lists at most this many, newest first, and counts the rest. */
export const CHANGES_ENTRIES_MAX = 20;

const SHA = /^[0-9a-f]{40}$/;
/** A squash merge's first line ends with ` (#123)`; a merge commit's starts with `Merge pull request #123 `. */
const SQUASH = /\(#([1-9][0-9]{0,8})\)\s*$/;
const MERGE = /^Merge pull request #([1-9][0-9]{0,8})(\s|$)/;

export interface ChangeCommit {
  readonly sha: string;
  /** The commit's time on `main` (its committer date), epoch ms. */
  readonly at: number;
  /** The pull request it merged; null when its first line names none. */
  readonly pr: number | null;
  /** The watched areas it changed, in CHANGES_PATHS order. */
  readonly areas: readonly ChangesArea[];
}

export interface ChangesPathDoc {
  /** The last successful read of this path. */
  readonly checked_at: number | null;
  /** The last read of this path, successful or not; a document stored before it was kept has none (then checked_at). */
  readonly tried_at?: number | null;
  /** This path's reads failed this many times in a row (another path's success does not reset it); none is 0. */
  readonly failures?: number;
  /** That read's page was full: older commits of the period may be missing. */
  readonly truncated: boolean;
}

/** HomeState's `infra_changes` document. */
export interface ChangesDoc {
  readonly version: 1;
  readonly configured: boolean;
  readonly paths: Readonly<Record<string, ChangesPathDoc>>;
  /** Newest first. */
  readonly commits: readonly ChangeCommit[];
  /** No read before this (the backoff), epoch ms; 0: the next due tick reads. */
  readonly next_read_at: number;
  readonly consecutive_failures: number;
}

export const NO_CHANGES: ChangesDoc = {
  version: 1,
  configured: false,
  paths: {},
  commits: [],
  next_read_at: 0,
  consecutive_failures: 0,
};

/** A stored document as this version reads it; anything else (none yet, another shape) is NO_CHANGES. */
export function storedChanges(doc: unknown): ChangesDoc {
  if (typeof doc !== 'object' || doc === null || (doc as { version?: unknown }).version !== 1) return NO_CHANGES;
  return { ...NO_CHANGES, ...(doc as Partial<ChangesDoc>) };
}

/**
 * The path the next read is for: of those not read successfully for CHANGES_READ_INTERVAL_MS (or never), the one tried
 * least recently (never tried first), so a path whose reads keep failing waits behind the others instead of holding
 * them back; null while every path is fresh.
 */
export function nextPath(doc: ChangesDoc, now: number): (typeof CHANGES_PATHS)[number] | null {
  let next: (typeof CHANGES_PATHS)[number] | null = null;
  let oldest = Infinity;
  for (const entry of CHANGES_PATHS) {
    const path = doc.paths[entry.path];
    const checked = path?.checked_at ?? null;
    if (checked !== null && now - checked < CHANGES_READ_INTERVAL_MS) continue;
    const tried = path?.tried_at ?? checked ?? -Infinity;
    if (tried < oldest) {
      oldest = tried;
      next = entry;
    }
  }
  return next;
}

/** The read's URL: `main`'s commits that changed `path` since `since`, newest first. */
export function commitsUrl(repository: string, path: string, since: number): string {
  const query = new URLSearchParams({ sha: 'main', path, since: iso(since), per_page: String(CHANGES_PER_PAGE) });
  return `https://api.github.com/repos/${repository}/commits?${query.toString()}`;
}

/** The pull request a commit message's first line names, or null. */
export function pullRequestOf(message: unknown): number | null {
  if (typeof message !== 'string') return null;
  const first = message.split('\n', 1)[0] ?? '';
  const match = SQUASH.exec(first) ?? MERGE.exec(first);
  return match === null ? null : Number(match[1]);
}

interface ListedCommit {
  readonly sha: string;
  readonly at: number;
  readonly pr: number | null;
}

/**
 * The commits of an answer, keeping only their SHA, time and pull request number; null when the answer is not a listing
 * of at most CHANGES_PER_PAGE commits. A row without a SHA or a time is passed over.
 */
export function listedCommits(answer: unknown): ListedCommit[] | null {
  if (!Array.isArray(answer) || answer.length > CHANGES_PER_PAGE) return null;
  const commits: ListedCommit[] = [];
  for (const row of answer as unknown[]) {
    if (typeof row !== 'object' || row === null) continue;
    const entry = row as {
      sha?: unknown;
      commit?: { message?: unknown; committer?: { date?: unknown } | null } | null;
    };
    const at = parseTimestamp(entry.commit?.committer?.date);
    if (typeof entry.sha !== 'string' || !SHA.test(entry.sha) || at === null) continue;
    commits.push({ sha: entry.sha, at, pr: pullRequestOf(entry.commit?.message) });
  }
  return commits;
}

const byArea = (a: ChangesArea, b: ChangesArea): number => CHANGES_AREAS.indexOf(a) - CHANGES_AREAS.indexOf(b);

/**
 * The commits after a successful read of `area`'s path: that area moves to exactly the listed commits (when the page
 * was full, only for commits at least as new as its oldest, since older ones were not listed), a commit left with no
 * area is dropped, and so is anything older than the retention; newest first, at most CHANGES_MAX_COMMITS.
 */
export function readArea(
  previous: readonly ChangeCommit[],
  area: ChangesArea,
  listed: readonly ListedCommit[],
  truncated: boolean,
  now: number,
): ChangeCommit[] {
  const cutoff = now - CHANGES_RETENTION_MS;
  const floor = truncated && listed.length > 0 ? Math.min(...listed.map((commit) => commit.at)) : -Infinity;
  const commits = new Map<string, ChangeCommit>();
  for (const commit of previous) {
    const keep = commit.at < floor;
    commits.set(commit.sha, { ...commit, areas: commit.areas.filter((known) => known !== area || keep) });
  }
  for (const commit of listed) {
    const known = commits.get(commit.sha);
    const areas = known === undefined ? [area] : known.areas.includes(area) ? known.areas : [...known.areas, area];
    commits.set(commit.sha, {
      sha: commit.sha,
      at: commit.at,
      pr: commit.pr ?? known?.pr ?? null,
      areas: [...areas].sort(byArea),
    });
  }
  return [...commits.values()]
    .filter((commit) => commit.areas.length > 0 && commit.at >= cutoff)
    .sort((a, b) => b.at - a.at || (a.sha < b.sha ? -1 : 1))
    .slice(0, CHANGES_MAX_COMMITS);
}

export interface ChangesPoll {
  readonly doc: ChangesDoc;
  /** Outbound requests made: 0 or 1. */
  readonly calls: number;
  /** For the tick's log: not_configured, backoff, fresh, ok, or the failure's code. */
  readonly outcome: string;
}

type ReadOutcome =
  | { readonly ok: true; readonly commits: ListedCommit[] }
  | { readonly ok: false; readonly code: string; readonly asked: number | null };

/** One read of `path`'s commits; never throws. */
async function readCommits(
  config: { repository: string; token: string },
  path: string,
  now: number,
  fetcher: ActionsFetch,
): Promise<ReadOutcome> {
  let response: Response;
  try {
    response = await fetcher(commitsUrl(config.repository, path, now - CHANGES_RETENTION_MS), {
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
    return {
      ok: false,
      code: response.status === 429 || asked !== null ? 'rate_limited' : `http_${String(response.status)}`,
      asked,
    };
  }
  let text: string | null;
  try {
    text = await boundedText(response, CHANGES_MAX_RESPONSE_BYTES);
  } catch {
    return { ok: false, code: 'invalid_response', asked: null };
  }
  if (text === null) return { ok: false, code: 'too_large', asked: null };
  let commits: ListedCommit[] | null;
  try {
    commits = listedCommits(JSON.parse(text));
  } catch {
    commits = null;
  }
  return commits === null ? { ok: false, code: 'invalid_response', asked: null } : { ok: true, commits };
}

/**
 * The tick's read (at most one request): nothing without the token (the document is reset), nothing before
 * `next_read_at` or while every path is fresh, else the commits of the path nextPath picks. Never throws.
 */
export async function pollChanges(
  env: ActionsEnv,
  previous: ChangesDoc,
  now: number,
  fetcher: ActionsFetch = (url, init) => globalThis.fetch(url, init),
): Promise<ChangesPoll> {
  const config = actionsConfig(env);
  if (config === null) return { doc: NO_CHANGES, calls: 0, outcome: 'not_configured' };
  const doc: ChangesDoc = previous.configured ? previous : { ...NO_CHANGES, configured: true };
  if (now < doc.next_read_at) return { doc, calls: 0, outcome: 'backoff' };
  const next = nextPath(doc, now);
  if (next === null) return { doc, calls: 0, outcome: 'fresh' };
  const read = await readCommits(config, next.path, now, fetcher);
  if (!read.ok) {
    const failures = doc.consecutive_failures + 1;
    const path = doc.paths[next.path];
    return {
      doc: {
        ...doc,
        paths: {
          ...doc.paths,
          [next.path]: {
            checked_at: path?.checked_at ?? null,
            tried_at: now,
            failures: (path?.failures ?? 0) + 1,
            truncated: path?.truncated ?? false,
          },
        },
        next_read_at: now + backoffMs(failures, read.asked),
        consecutive_failures: failures,
      },
      calls: 1,
      outcome: read.code,
    };
  }
  const truncated = read.commits.length >= CHANGES_PER_PAGE;
  return {
    doc: {
      ...doc,
      paths: { ...doc.paths, [next.path]: { checked_at: now, tried_at: now, failures: 0, truncated } },
      commits: readArea(doc.commits, next.area, read.commits, truncated, now),
      next_read_at: 0,
      consecutive_failures: 0,
    },
    calls: 1,
    outcome: 'ok',
  };
}

export interface InfraChangeEntry {
  readonly at: string;
  readonly commit: string;
  readonly pull_request: number | null;
  readonly areas: readonly ChangesArea[];
  readonly more_areas: readonly ChangesArea[];
}

/** The brief's `infra_changes`. */
export interface InfraChangesView {
  /** ok; unavailable (reads, or one path's, failed lately, or a path is stale, so the list may miss merges); not_configured (no token). */
  readonly status: 'ok' | 'unavailable' | 'not_configured';
  readonly entries: readonly InfraChangeEntry[];
  readonly omitted: number;
  /** A path had more commits than one read lists: older merges of the window may be missing. */
  readonly truncated: boolean;
}

export const NO_CHANGES_VIEW: InfraChangesView = {
  status: 'not_configured',
  entries: [],
  omitted: 0,
  truncated: false,
};

/** The merges at or after `since`, newest first, at most CHANGES_ENTRIES_MAX, and whether the list is complete. */
export function changesView(doc: ChangesDoc, since: number, now: number): InfraChangesView {
  if (!doc.configured) return NO_CHANGES_VIEW;
  const stale = CHANGES_PATHS.some(({ path }) => {
    const checked = doc.paths[path]?.checked_at ?? null;
    return checked === null || now - checked > CHANGES_STALE_MS;
  });
  // Reads of the other paths succeed between a failing path's tries, so that path's own count says it keeps failing.
  const failing =
    doc.consecutive_failures >= CHANGES_UNAVAILABLE_AFTER_FAILURES ||
    CHANGES_PATHS.some(({ path }) => (doc.paths[path]?.failures ?? 0) >= CHANGES_UNAVAILABLE_AFTER_FAILURES);
  const listed = doc.commits.filter((commit) => commit.at >= since && commit.at <= now);
  return {
    status: stale || failing ? 'unavailable' : 'ok',
    entries: listed.slice(0, CHANGES_ENTRIES_MAX).map((commit) => ({
      at: iso(commit.at),
      commit: commit.sha,
      pull_request: commit.pr,
      areas: commit.areas.filter((area) => FIRST_AREAS.has(area)),
      more_areas: [...new Set(commit.areas.filter((area) => !FIRST_AREAS.has(area)).map(told))],
    })),
    omitted: Math.max(listed.length - CHANGES_ENTRIES_MAX, 0),
    truncated: CHANGES_PATHS.some(({ path }) => doc.paths[path]?.truncated === true),
  };
}
