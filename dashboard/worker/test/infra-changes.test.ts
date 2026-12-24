/**
 * src/infra-changes.ts with a fake fetch: what Home asks GitHub (one watched path per tick, at most every two hours each,
 * the one tried least recently, so a failing path waits behind the others), what it keeps of an answer (SHA, time, pull request number and areas only), how areas
 * follow the reads, the retention, the brief's view, and the backoff while reads fail. Synthetic repository and commits.
 */
import { describe, expect, it } from 'vitest';
import {
  CHANGES_CALLS_PER_TICK,
  CHANGES_ENTRIES_MAX,
  CHANGES_MAX_RESPONSE_BYTES,
  CHANGES_PATHS,
  CHANGES_PER_PAGE,
  CHANGES_READ_INTERVAL_MS,
  CHANGES_RETENTION_MS,
  NO_CHANGES,
  changesView,
  pollChanges,
  pullRequestOf,
  readArea,
  storedChanges,
  type ChangesDoc,
} from '../src/infra-changes.ts';
import type { ActionsFetch } from '../src/github-actions.ts';

const NOW = Date.parse('2026-10-01T12:00:00Z');
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ENV = { GITHUB_REPOSITORY: 'example-owner/example-repo', GITHUB_ACTIONS_TOKEN: 'synthetic_token_0123456789' };

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

function fake(...answers: (() => Response)[]): { fetch: ActionsFetch; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: (url, init) => {
      calls.push({ url, init });
      const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
      return answer === undefined ? Promise.reject(new Error('no answer')) : Promise.resolve(answer());
    },
  };
}

const sha = (n: number): string => n.toString(16).padStart(40, '0');
/** A listed commit as GitHub answers it, with the fields Home must never keep. */
function commit(
  n: number,
  at: number,
  message = `ci: a synthetic change (#${String(200 + n)})\n\nA body that names #999.`,
): Record<string, unknown> {
  return {
    sha: sha(n),
    url: 'https://api.github.com/repos/example-owner/example-repo/commits/x',
    html_url: 'https://github.com/x',
    commit: {
      message,
      author: { name: 'Synthetic Author', email: 'author@example.com', date: new Date(at).toISOString() },
      committer: { name: 'GitHub', email: 'noreply@example.com', date: new Date(at).toISOString() },
    },
    author: { login: 'synthetic-login' },
    parents: [{ sha: sha(1000 + n) }],
  };
}
const ok = (rows: unknown[]) => () => new Response(JSON.stringify(rows), { status: 200 });

/** Read every watched path once, in order, each answering `rows[path]` (default none). */
async function readAll(
  rows: Partial<Record<string, unknown[]>> = {},
  start: ChangesDoc = NO_CHANGES,
  at = NOW,
): Promise<ChangesDoc> {
  let doc = start;
  for (const { path } of CHANGES_PATHS) {
    const result = await pollChanges(ENV, doc, at, fake(ok(rows[path] ?? [])).fetch);
    expect(result.outcome).toBe('ok');
    doc = result.doc;
  }
  return doc;
}

describe('the watched paths', () => {
  it('hold every directory a VPS release is made of', () => {
    const watched = (directory: string) =>
      CHANGES_PATHS.some(({ path }) => directory === path || directory.startsWith(`${path}/`));
    for (const directory of ['platform/flux', 'platform/k3s', 'platform/go', 'tools/flux-release'])
      expect(watched(directory), directory).toBe(true);
  });
});

describe('the reads', () => {
  it('make none without the token, and drop what an earlier token read', async () => {
    const { fetch, calls } = fake(ok([]));
    const configured = await readAll({ '.github/workflows': [commit(1, NOW - HOUR)] });
    for (const env of [
      {},
      { GITHUB_REPOSITORY: ENV.GITHUB_REPOSITORY },
      { ...ENV, GITHUB_ACTIONS_TOKEN: 'not a token' },
    ]) {
      const result = await pollChanges(env, configured, NOW, fetch);
      expect(result).toEqual({ doc: NO_CHANGES, calls: 0, outcome: 'not_configured' });
    }
    expect(calls).toEqual([]);
    expect(changesView(NO_CHANGES, NOW - DAY, NOW)).toEqual({
      status: 'not_configured',
      entries: [],
      omitted: 0,
      truncated: false,
    });
  });

  it("ask for one path's commits on main since the retention, without following redirects", async () => {
    expect(CHANGES_CALLS_PER_TICK).toBe(1);
    const { fetch, calls } = fake(ok([]));
    const result = await pollChanges(ENV, NO_CHANGES, NOW, fetch);
    expect(result.calls).toBe(1);
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]?.url ?? '');
    expect(`${url.origin}${url.pathname}`).toBe('https://api.github.com/repos/example-owner/example-repo/commits');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      sha: 'main',
      path: '.github/workflows',
      since: new Date(NOW - CHANGES_RETENTION_MS).toISOString(),
      per_page: String(CHANGES_PER_PAGE),
    });
    expect(calls[0]?.init).toMatchObject({ method: 'GET', redirect: 'manual' });
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe(`Bearer ${ENV.GITHUB_ACTIONS_TOKEN}`);
  });

  it('read the least recently read path in turn, each at most every two hours', async () => {
    let doc: ChangesDoc = NO_CHANGES;
    const asked: string[] = [];
    for (let tick = 0; tick < CHANGES_PATHS.length; tick += 1) {
      const { fetch, calls } = fake(ok([]));
      doc = (await pollChanges(ENV, doc, NOW + tick * 30 * MIN, fetch)).doc;
      asked.push(new URL(calls[0]?.url ?? '').searchParams.get('path') ?? '');
    }
    expect(asked).toEqual(CHANGES_PATHS.map((entry) => entry.path));
    const { fetch, calls } = fake(ok([]));
    expect(await pollChanges(ENV, doc, NOW + CHANGES_READ_INTERVAL_MS - 1, fetch)).toMatchObject({
      calls: 0,
      outcome: 'fresh',
    });
    expect(calls).toEqual([]);
    const again = fake(ok([]));
    await pollChanges(ENV, doc, NOW + CHANGES_READ_INTERVAL_MS, again.fetch);
    expect(new URL(again.calls[0]?.url ?? '').searchParams.get('path')).toBe(CHANGES_PATHS[0].path);
  });

  it('keep only the SHA, the time, the pull request number and the areas', async () => {
    const doc = await readAll({
      '.github/workflows': [commit(1, NOW - HOUR)],
      infra: [commit(1, NOW - HOUR), commit(2, NOW - 2 * HOUR, 'Merge pull request #77 from synthetic/branch')],
    });
    expect(doc.commits).toEqual([
      { sha: sha(1), at: NOW - HOUR, pr: 201, areas: ['workflows', 'infra'] },
      { sha: sha(2), at: NOW - 2 * HOUR, pr: 77, areas: ['infra'] },
    ]);
    const stored = JSON.stringify(doc);
    for (const text of [
      'synthetic change',
      'Synthetic Author',
      'author@example.com',
      'synthetic-login',
      'https://',
      '#999',
      sha(1001),
    ])
      expect(stored).not.toContain(text);
  });

  it('move an area to exactly the listed commits, keeping older ones a full page did not reach, within the retention', () => {
    const before = [
      { sha: sha(1), at: NOW - HOUR, pr: 1, areas: ['workflows', 'infra'] as const },
      { sha: sha(2), at: NOW - 3 * DAY, pr: 2, areas: ['workflows'] as const },
      { sha: sha(3), at: NOW - CHANGES_RETENTION_MS - 1, pr: 3, areas: ['infra'] as const },
    ];
    // A read of the workflows that no longer lists either: commit 1 keeps only infra, commit 2 goes, commit 3 is too old.
    expect(readArea(before, 'workflows', [], false, NOW)).toEqual([
      { sha: sha(1), at: NOW - HOUR, pr: 1, areas: ['infra'] },
    ]);
    // A full page listing only commit 1: commit 2 is older than the page reached, so it keeps its area.
    expect(
      readArea(before, 'workflows', [{ sha: sha(1), at: NOW - HOUR, pr: 1 }], true, NOW).map((entry) => entry.sha),
    ).toEqual([sha(1), sha(2)]);
  });

  it('take the pull request from the first line only', () => {
    expect(pullRequestOf('ci: change (#241)')).toBe(241);
    expect(pullRequestOf('ci: change (#241)  \n\nbody')).toBe(241);
    expect(pullRequestOf('Merge pull request #12 from owner/branch\n\ntitle')).toBe(12);
    expect(pullRequestOf('ci: direct push\n\n(#5)')).toBeNull();
    expect(pullRequestOf('ci: (#0)')).toBeNull();
    expect(pullRequestOf(undefined)).toBeNull();
  });

  it('back off after a failure, as the Actions reads do, and say unavailable from the second one', async () => {
    const read = await readAll();
    const failing = fake(() => new Response('{}', { status: 500 }));
    const later = NOW + CHANGES_READ_INTERVAL_MS;
    const first = await pollChanges(ENV, read, later, failing.fetch);
    expect(first).toMatchObject({
      calls: 1,
      outcome: 'http_500',
      doc: { consecutive_failures: 1, next_read_at: later + 30 * MIN },
    });
    expect(changesView(first.doc, NOW - DAY, later).status).toBe('ok');
    expect(await pollChanges(ENV, first.doc, later + MIN, failing.fetch)).toMatchObject({
      calls: 0,
      outcome: 'backoff',
    });
    const second = await pollChanges(ENV, first.doc, later + 30 * MIN, failing.fetch);
    expect(second.doc.consecutive_failures).toBe(2);
    expect(changesView(second.doc, NOW - DAY, later + 30 * MIN).status).toBe('unavailable');
    const limited = await pollChanges(
      ENV,
      read,
      later,
      fake(() => new Response('', { status: 429, headers: { 'retry-after': '7200' } })).fetch,
    );
    expect(limited).toMatchObject({ outcome: 'rate_limited', doc: { next_read_at: later + 2 * HOUR } });
  });

  it('read a full page of long squash merge messages, as GitHub lists them', async () => {
    // Each listed commit carries its pull request's description: a page of the workflows measured about 330 KiB.
    const body = (n: number) =>
      `ci: a synthetic change (#${String(200 + n)})\n\n${'A long synthetic description. '.repeat(240)}`;
    const rows = Array.from({ length: CHANGES_PER_PAGE }, (_unused, n) =>
      commit(n + 1, NOW - (n + 1) * MIN, body(n + 1)),
    );
    const size = JSON.stringify(rows).length;
    expect(size).toBeGreaterThan(330 * 1024);
    expect(size).toBeLessThan(CHANGES_MAX_RESPONSE_BYTES);
    const result = await pollChanges(ENV, NO_CHANGES, NOW, fake(ok(rows)).fetch);
    expect(result.outcome).toBe('ok');
    expect(result.doc.commits).toHaveLength(CHANGES_PER_PAGE);
    expect(result.doc.paths['.github/workflows']).toMatchObject({ checked_at: NOW, truncated: true });
  });

  it('let a path whose reads keep failing wait behind the others, not hold them back, and say unavailable', async () => {
    const asked: string[] = [];
    const statuses: string[] = [];
    // Every path reads once; then the workflows fail every time while the other paths answer one merge each.
    let doc = await readAll();
    let at = NOW + CHANGES_READ_INTERVAL_MS;
    for (let tick = 0; tick < CHANGES_PATHS.length + 2; tick += 1) {
      const { fetch, calls } = fake(() => {
        const path = new URL(calls[0]?.url ?? '').searchParams.get('path') ?? '';
        const index = CHANGES_PATHS.findIndex((entry) => entry.path === path);
        return index === 0 ? new Response('{}', { status: 500 }) : ok([commit(index, at - MIN)])();
      });
      const result = await pollChanges(ENV, doc, at, fetch);
      if (result.calls === 1) asked.push(new URL(calls[0]?.url ?? '').searchParams.get('path') ?? '');
      doc = result.doc;
      statuses.push(changesView(doc, NOW - DAY, at).status);
      at = Math.max(at + 30 * MIN, doc.next_read_at);
    }
    const paths = CHANGES_PATHS.map((entry) => entry.path);
    expect(asked).toEqual([...paths, '.github/workflows', '.github/actions']);
    // The other paths' reads reset the run of failures, but the workflows' own count still says unavailable from its second failure.
    expect(statuses).toEqual([...paths.map(() => 'ok'), 'unavailable', 'unavailable']);
    expect(doc.paths['.github/workflows']).toMatchObject({ checked_at: NOW, failures: 2 });
    // Newest first: the actions read again last, then every other path's one merge in reverse reading order.
    expect(doc.commits.map((entry) => entry.areas[0])).toEqual([
      'actions',
      ...CHANGES_PATHS.slice(2)
        .map((entry) => entry.area)
        .reverse(),
    ]);
    // Once its read succeeds again (its turn comes within a few ticks), the list is ok.
    for (let tick = 0; tick < CHANGES_PATHS.length && (doc.paths['.github/workflows']?.failures ?? 0) > 0; tick += 1) {
      doc = (await pollChanges(ENV, doc, at, fake(ok([])).fetch)).doc;
      at += 30 * MIN;
    }
    expect(doc.paths['.github/workflows']).toMatchObject({ failures: 0 });
    expect(changesView(doc, NOW - DAY, at).status).toBe('ok');
    // A document stored before the tries were kept reads its paths by their last successful read.
    const stored = storedChanges({
      version: 1,
      configured: true,
      paths: { '.github/workflows': { checked_at: NOW, truncated: false } },
      commits: [],
      next_read_at: 0,
      consecutive_failures: 0,
    });
    const next = fake(ok([]));
    await pollChanges(ENV, stored, NOW + MIN, next.fetch);
    expect(new URL(next.calls[0]?.url ?? '').searchParams.get('path')).toBe('.github/actions');
  });

  it('refuse an answer that is too large or not a listing', async () => {
    const large = await pollChanges(
      ENV,
      NO_CHANGES,
      NOW,
      fake(() => new Response('x'.repeat(CHANGES_MAX_RESPONSE_BYTES + 1), { status: 200 })).fetch,
    );
    expect(large.outcome).toBe('too_large');
    const many = await pollChanges(
      ENV,
      NO_CHANGES,
      NOW,
      fake(ok(Array.from({ length: CHANGES_PER_PAGE + 1 }, (_unused, n) => commit(n, NOW)))).fetch,
    );
    expect(many.outcome).toBe('invalid_response');
    expect(
      (await pollChanges(ENV, NO_CHANGES, NOW, fake(() => new Response('{}', { status: 200 })).fetch)).outcome,
    ).toBe('invalid_response');
  });

  it('read back a stored document, and anything else as none', () => {
    expect(storedChanges(undefined)).toEqual(NO_CHANGES);
    expect(storedChanges({ version: 2 })).toEqual(NO_CHANGES);
    expect(storedChanges({ version: 1, configured: true })).toEqual({ ...NO_CHANGES, configured: true });
  });
});

describe("the brief's view", () => {
  it('lists the window newest first, at most the bound, and says whether a path may be missing merges', async () => {
    const rows = Array.from({ length: CHANGES_ENTRIES_MAX + 2 }, (_unused, n) => commit(n + 1, NOW - (n + 1) * MIN));
    const doc = await readAll({ '.github/actions': rows, platform: [commit(500, NOW - 2 * DAY)] });
    const view = changesView(doc, NOW - DAY, NOW);
    expect(view).toMatchObject({ status: 'ok', omitted: 2, truncated: false });
    expect(view.entries).toHaveLength(CHANGES_ENTRIES_MAX);
    expect(view.entries[0]).toEqual({
      at: new Date(NOW - MIN).toISOString(),
      commit: sha(1),
      pull_request: 201,
      areas: ['actions'],
      more_areas: [],
    });
    expect(changesView(doc, NOW - 3 * DAY, NOW).entries.at(-1)?.areas).toEqual(['actions']);
    const full = await readAll({
      infra: Array.from({ length: CHANGES_PER_PAGE }, (_unused, n) => commit(n + 1, NOW - (n + 1) * MIN)),
    });
    expect(changesView(full, NOW - DAY, NOW).truncated).toBe(true);
  });

  it('says release once for a merge that changed either release tool or both', async () => {
    const [both, vps] = [commit(1, NOW - MIN), commit(2, NOW - 2 * MIN)];
    const doc = await readAll({ 'tools/cloud-release': [both], 'tools/flux-release': [both, vps] });
    expect(changesView(doc, NOW - DAY, NOW).entries.map((entry) => entry.more_areas)).toEqual([
      ['release'],
      ['release'],
    ]);
  });

  it('says unavailable while a path is unread or stale', async () => {
    const one = (await pollChanges(ENV, NO_CHANGES, NOW, fake(ok([])).fetch)).doc;
    expect(changesView(one, NOW - DAY, NOW).status).toBe('unavailable');
    const all = await readAll();
    expect(changesView(all, NOW - DAY, NOW + 12 * HOUR).status).toBe('ok');
    expect(changesView(all, NOW - DAY, NOW + 12 * HOUR + 1).status).toBe('unavailable');
  });
});
