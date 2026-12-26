/**
 * src/release-ledger.ts and src/releases-view.ts with a fake fetch: what Home asks GitHub (a changed file's blob first,
 * else the deploy-state branch's tree at most every twenty minutes), what it keeps of the ledger (SHAs, run ids, times,
 * codes, names and declared switch values only, never a link), the backoff while reads fail, and how the view judges
 * each unit and the infrastructure. Synthetic repository, commits and runs.
 */
import { describe, expect, it } from 'vitest';
import {
  LEDGER_FILES,
  LEDGER_MAX_RESPONSE_BYTES,
  LEDGER_READ_INTERVAL_MS,
  LEDGER_VIEW_FRESH_MS,
  LEDGER_STALE_MS,
  NO_LEDGER,
  RELEASES_CALLS_PER_TICK,
  RELEASES_CALLS_PER_VIEW,
  VIEW_BUDGET,
  parseChecks,
  parseDesired,
  parseReleases,
  parseVariables,
  pollLedger,
  runIdOf,
  storedLedger,
  type LedgerDoc,
  type LedgerUnit,
} from '../src/release-ledger.ts';
import { caughtUp, desiredState, infraState, ledgerStatus, releasesView, unitState } from '../src/releases-view.ts';
import type { ActionsFetch } from '../src/github-actions.ts';

const NOW = Date.parse('2026-12-15T12:00:00Z');
const MIN = 60_000;
const HOUR = 3_600_000;
const ENV = { GITHUB_REPOSITORY: 'example-owner/example-repo', GITHUB_ACTIONS_TOKEN: 'synthetic_token_0123456789' };
const RUN = 'https://github.com/example-owner/example-repo/actions/runs';

const sha = (n: number): string => n.toString(16).padStart(40, '0');
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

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

/** A tree answer as GitHub gives it, with fields Home must never keep. */
const tree = (blobs: Partial<Record<string, string>>): Record<string, unknown> => ({
  sha: sha(900),
  url: 'https://api.github.com/x',
  truncated: false,
  tree: [
    { path: 'README.md', type: 'blob', sha: sha(901), url: 'https://api.github.com/x' },
    ...Object.entries(blobs).map(([path, blob]) => ({ path, type: 'blob', sha: blob, size: 10, url: 'https://x' })),
  ],
});

const CHECKS = {
  format: 'deploy-state-v1',
  ci: {
    source: sha(1),
    event: 'push',
    conclusion: 'success',
    finished_at: '2026-12-15T10:00:00Z',
    run: `${RUN}/4100`,
    deploy_jobs: { links: 'success', tasks: 'failure', watch: 'skipped', 'BAD UNIT': 'success' },
  },
  ci_pending: { source: sha(2), started_at: '2026-12-15T11:00:00Z', run: `${RUN}/4200` },
  reconcile: {
    source: sha(1),
    event: 'workflow_run',
    conclusion: 'failure',
    finished_at: '2026-12-15T10:30:00Z',
    run: `${RUN}/4300`,
    infrastructure: 'failure',
    comparison: 'failure',
  },
  infra_apply: null,
  infra_auto_apply: {
    source: sha(1),
    event: 'workflow_run',
    conclusion: 'neutral',
    finished_at: '2026-12-15T10:40:00Z',
    run: 'https://example.com/elsewhere',
  },
};

const RELEASES = {
  format: 'deploy-state-v1',
  units: {
    links: {
      source: sha(1),
      verified_at: '2026-12-15T09:55:00Z',
      run: `${RUN}/4100/job/7`,
      kind: 'worker',
      versions: {},
    },
    tasks: { source: sha(3), verified_at: '2026-12-14T09:00:00Z', run: `${RUN}/3900`, kind: 'worker' },
    watch: { source: sha(3), verified_at: '2026-12-14T09:00:00Z', run: `${RUN}/3900`, kind: 'worker' },
    platform: {
      source: sha(3),
      verified_at: '2026-12-14T08:00:00Z',
      run: `${RUN}/3800`,
      kind: 'vps',
      release: 'r-1',
      unverified: { source: sha(1), state: 'in_progress', created_at: '2026-12-15T10:01:00Z' },
    },
    'codex-gateway': { state: 'none' },
    private: { kind: 'private', source: sha(3), verified_at: '2026-12-14T07:00:00Z' },
    'Not A Unit': { source: sha(1) },
  },
};

/** desired.json as Deploy's record writes it (tools/deploy-state/desired.py), with fields Home must never keep. */
const DESIRED = {
  format: 'deploy-desired-v1',
  controller: 'on',
  green: { id: 4100, run: `${RUN}/4100`, source: sha(1), tree: sha(950) },
  dispatch: 4000,
  units: { links: { kind: 'worker', source: sha(1), run: `${RUN}/4100` } },
  holds: [],
  convergence: {
    links: { state: 'converged', desired: sha(1), observed: sha(1) },
    tasks: { state: 'converged', desired: sha(3), observed: sha(3) },
    watch: { state: 'due', desired: sha(1), observed: sha(3) },
    mailsort: {
      state: 'failed',
      desired: sha(1),
      observed: sha(3),
      failures: 2,
      failed_at: '2026-12-15T10:17:00Z',
      retry_at: '2026-12-15T12:07:00Z',
    },
    platform: { state: 'due', desired: sha(1), observed: sha(3) },
    'codex-gateway': { state: 'unknown', desired: sha(1), observed: null },
    website: { state: 'held', desired: sha(3), observed: sha(3) },
    extension: { state: 'untracked', desired: sha(1), observed: null },
    ui: { state: 'something new', desired: 'not a sha', observed: sha(3) },
    'Not A Unit': { state: 'due', desired: sha(1) },
  },
};

const VARIABLES = {
  format: 'deploy-state-v1',
  variables: {
    VPS_DEPLOY_ENABLED: { scope: 'repository', value: 'true', state: 'match' },
    TODOFY_PROCESSING_PAUSED: { scope: 'repository', value: 'true', state: 'drift', expected: 'false' },
    PUBLIC_KEYS_EXAMPLE: { scope: 'repository', sha256: 'ab'.repeat(32), state: 'match' },
    ODD_VALUE: { scope: 'repository', value: 'has spaces and /slashes', state: 'match' },
    'lower-case': { scope: 'repository', value: 'x', state: 'match' },
  },
};

const ledger = (overrides: Partial<LedgerDoc> = {}): LedgerDoc => ({
  ...NO_LEDGER,
  configured: true,
  branch: true,
  checked_at: NOW - MIN,
  tree_at: NOW - MIN,
  files: {
    'checks.json': { listed: sha(11), read: sha(11) },
    'desired.json': { listed: sha(14), read: sha(14) },
    'releases.json': { listed: sha(12), read: sha(12) },
    'variables.json': { listed: sha(13), read: sha(13) },
    'history.json': { listed: sha(15), read: sha(15) },
  },
  checks: parseChecks(CHECKS),
  desired: parseDesired(DESIRED),
  units: parseReleases(RELEASES),
  variables: parseVariables(VARIABLES),
  ...overrides,
});

describe('reading the ledger', () => {
  it('reads nothing without the token, and resets the document', async () => {
    const { fetch, calls } = fake(() => json({}));
    const poll = await pollLedger({}, ledger(), NOW, fetch);
    expect(poll).toEqual({ doc: NO_LEDGER, calls: 0, outcome: 'not_configured' });
    expect(calls).toHaveLength(0);
  });

  it("reads the branch's tree, then each changed file's blob, checks first, one request per tick", async () => {
    expect(RELEASES_CALLS_PER_TICK).toBe(1);
    const { fetch, calls } = fake(
      () =>
        json(
          tree({
            'checks.json': sha(21),
            'desired.json': sha(24),
            'releases.json': sha(22),
            'variables.json': sha(13),
            'history.json': sha(15),
          }),
        ),
      () => json(CHECKS),
      () => json(DESIRED),
      () => json(RELEASES),
    );
    const start = ledger({ tree_at: NOW - LEDGER_READ_INTERVAL_MS, checks: null, desired: null, units: null });
    const first = await pollLedger(ENV, start, NOW, fetch);
    expect(first).toMatchObject({ calls: 1, outcome: 'tree' });
    expect(calls[0]?.url).toBe('https://api.github.com/repos/example-owner/example-repo/git/trees/deploy-state');
    expect(calls[0]?.init.redirect).toBe('manual');
    expect(first.doc.files['checks.json']).toEqual({ listed: sha(21), read: sha(11) });
    expect(ledgerStatus(first.doc, NOW)).toBe('reading');

    const second = await pollLedger(ENV, first.doc, NOW + 30 * MIN, fetch);
    expect(second).toMatchObject({ calls: 1, outcome: 'checks.json' });
    expect(calls[1]?.url).toBe(`https://api.github.com/repos/example-owner/example-repo/git/blobs/${sha(21)}`);
    expect(new Headers(calls[1]?.init.headers).get('accept')).toBe('application/vnd.github.raw+json');
    expect(second.doc.checks?.ci?.run_id).toBe('4100');

    const desired = await pollLedger(ENV, second.doc, NOW + 45 * MIN, fetch);
    expect(desired).toMatchObject({ calls: 1, outcome: 'desired.json' });
    expect(desired.doc.desired?.units.watch).toEqual({ source: sha(1), verdict: 'due' });

    const third = await pollLedger(ENV, desired.doc, NOW + 60 * MIN, fetch);
    expect(third).toMatchObject({ calls: 1, outcome: 'releases.json' });
    expect(ledgerStatus(third.doc, NOW + 60 * MIN)).toBe('ok');
    // Every listed file read: the tree is next, once its last read is twenty minutes old.
    const fresh = { ...third.doc, tree_at: NOW + 60 * MIN };
    expect(await pollLedger(ENV, fresh, NOW + 70 * MIN, fetch)).toMatchObject({ calls: 0, outcome: 'fresh' });
    expect(calls).toHaveLength(4);
    // The answers' links and other text are never kept.
    expect(JSON.stringify(third.doc)).not.toMatch(/https?:|example-owner|neutral|r-1|versions|observed|holds/);
  });

  it('reads the tree and every changed file at once when 发布 opens, and stops at the first failure', async () => {
    expect(RELEASES_CALLS_PER_VIEW).toBe(LEDGER_FILES.length + 1);
    const { fetch, calls } = fake(
      () =>
        json(
          tree({
            'checks.json': sha(21),
            'desired.json': sha(24),
            'releases.json': sha(22),
            'variables.json': sha(13),
            'history.json': sha(15),
          }),
        ),
      () => json(CHECKS),
      () => json(DESIRED),
      () => json(RELEASES),
    );
    // The tick read the tree five minutes ago and left files unread: opening the page reads the tree again first.
    const behind = ledger({
      tree_at: NOW - 5 * MIN,
      files: { ...ledger().files, 'checks.json': { listed: sha(31), read: sha(11) } },
    });
    const poll = await pollLedger(ENV, behind, NOW, fetch, VIEW_BUDGET);
    // variables.json kept its blob, so it is not read again.
    expect(poll).toMatchObject({ calls: 4, outcome: 'tree+checks.json+desired.json+releases.json' });
    expect(calls.map((call) => call.url.split('/git/')[1])).toEqual([
      'trees/deploy-state',
      `blobs/${sha(21)}`,
      `blobs/${sha(24)}`,
      `blobs/${sha(22)}`,
    ]);
    expect(ledgerStatus(poll.doc, NOW)).toBe('ok');
    // Within LEDGER_VIEW_FRESH_MS of that read, opening it again reads nothing.
    const again = await pollLedger(ENV, poll.doc, NOW + LEDGER_VIEW_FRESH_MS - 1, fetch, VIEW_BUDGET);
    expect(again).toMatchObject({ calls: 0, outcome: 'fresh' });
    const broken = fake(
      () => json(tree({ 'checks.json': sha(41), 'releases.json': sha(42) })),
      () => new Response('{"message":"x"}', { status: 502 }),
    );
    const failed = await pollLedger(ENV, ledger({ tree_at: null }), NOW, broken.fetch, VIEW_BUDGET);
    expect(failed).toMatchObject({ calls: 2, outcome: 'tree+http_502' });
    expect(broken.calls).toHaveLength(2);
  });

  it("hands on the two weeks' history without keeping it in its own document", async () => {
    const commits = [{ source: sha(1), merged_at: null, checked_at: null, units: { links: '2026-12-15T10:00:00Z' } }];
    const { fetch } = fake(() => json({ format: 'release-history-v1', commits }));
    const changed = ledger({ files: { ...ledger().files, 'history.json': { listed: sha(25), read: sha(15) } } });
    const poll = await pollLedger(ENV, changed, NOW, fetch);
    expect(poll).toMatchObject({ calls: 1, outcome: 'history.json' });
    expect(Object.keys(poll.history ?? {})).toEqual(['2026-12-15']);
    expect(poll.doc).toEqual({
      ...changed,
      checked_at: NOW,
      files: { ...changed.files, 'history.json': { listed: sha(25), read: sha(25) } },
    });
  });

  it('says the branch is missing on a 404, and reads it again later', async () => {
    const { fetch } = fake(() => json({ message: 'Not Found' }, 404));
    const poll = await pollLedger(ENV, { ...NO_LEDGER, configured: true }, NOW, fetch);
    expect(poll).toMatchObject({ calls: 1, outcome: 'missing' });
    expect(poll.doc.branch).toBe(false);
    expect(ledgerStatus(poll.doc, NOW)).toBe('missing');
    expect(await pollLedger(ENV, poll.doc, NOW + LEDGER_READ_INTERVAL_MS - 1, fetch)).toMatchObject({ calls: 0 });
    expect(await pollLedger(ENV, poll.doc, NOW + LEDGER_READ_INTERVAL_MS, fetch)).toMatchObject({ calls: 1 });
  });

  it('backs off while reads fail, keeps what it read, and turns unavailable after two failures', async () => {
    const { fetch } = fake(() => new Response('{"message":"x","documentation_url":"https://x"}', { status: 502 }));
    const start = ledger({ tree_at: null });
    const first = await pollLedger(ENV, start, NOW, fetch);
    expect(first).toMatchObject({ calls: 1, outcome: 'http_502' });
    expect(first.doc.units).toEqual(start.units);
    expect(first.doc.next_read_at).toBe(NOW + 30 * MIN);
    expect(await pollLedger(ENV, first.doc, NOW + 29 * MIN, fetch)).toMatchObject({ calls: 0, outcome: 'backoff' });
    const second = await pollLedger(ENV, first.doc, NOW + 30 * MIN, fetch);
    expect(second.doc.next_read_at).toBe(NOW + 90 * MIN);
    expect(ledgerStatus(second.doc, NOW + 30 * MIN)).toBe('unavailable');
  });

  it('refuses an answer that is too large or not the file it should be', async () => {
    const big = () =>
      new Response('x', { status: 200, headers: { 'content-length': String(LEDGER_MAX_RESPONSE_BYTES + 1) } });
    const changed = ledger({ files: { ...ledger().files, 'checks.json': { listed: sha(31), read: sha(11) } } });
    expect(await pollLedger(ENV, changed, NOW, fake(big).fetch)).toMatchObject({ outcome: 'too_large' });
    const wrong = await pollLedger(ENV, changed, NOW, fake(() => json({ format: 'other' })).fetch);
    expect(wrong).toMatchObject({ outcome: 'invalid_file' });
    expect(wrong.doc.files['checks.json'].read).toBe(sha(11));
  });

  it('reads a stored document of another version as none', () => {
    expect(storedLedger({ version: 2 })).toEqual(NO_LEDGER);
    expect(storedLedger(null)).toEqual(NO_LEDGER);
    expect(storedLedger(ledger())).toEqual(ledger());
  });

  it('reads a document stored before desired.json was read as one that has yet to read it', () => {
    const { desired: _desired, ...older } = ledger();
    const { 'desired.json': _file, ...files } = older.files;
    const stored = storedLedger({ ...older, files });
    expect(stored.desired).toBeNull();
    expect(stored.files['desired.json']).toEqual({ listed: null, read: null });
    expect(ledgerStatus(stored, NOW)).toBe('ok');
  });
});

describe('what is kept of the files', () => {
  it('keeps a run id from a run or job link, never the link', () => {
    expect(runIdOf(`${RUN}/4100`)).toBe('4100');
    expect(runIdOf(`${RUN}/4100/job/7`)).toBe('4100');
    expect(runIdOf('https://example.com/actions/runs/4100')).toBeNull();
    expect(runIdOf(4100)).toBeNull();
  });

  it('keeps known units and variables by their name shapes, and declared values only', () => {
    const units = parseReleases(RELEASES);
    expect(Object.keys(units ?? {})).toEqual(['codex-gateway', 'links', 'platform', 'private', 'tasks', 'watch']);
    expect(units?.['codex-gateway']).toEqual({
      kind: 'unknown',
      source: null,
      verified_at: null,
      run_id: null,
      unverified: null,
    });
    expect(units?.platform?.unverified).toEqual({
      source: sha(1),
      state: 'in_progress',
      at: Date.parse('2026-12-15T10:01:00Z'),
    });
    const variables = parseVariables(VARIABLES);
    expect(Object.keys(variables ?? {})).toEqual([
      'ODD_VALUE',
      'PUBLIC_KEYS_EXAMPLE',
      'TODOFY_PROCESSING_PAUSED',
      'VPS_DEPLOY_ENABLED',
    ]);
    expect(variables?.ODD_VALUE?.value).toBeNull();
    expect(variables?.PUBLIC_KEYS_EXAMPLE).toEqual({
      drift: false,
      value: null,
      expected: null,
      digest_only: true,
    });
    expect(variables?.TODOFY_PROCESSING_PAUSED).toEqual({
      drift: true,
      value: 'true',
      expected: 'false',
      digest_only: false,
    });
    expect(parseChecks(CHECKS)?.ci?.deploy_jobs).toEqual({ links: 'success', tasks: 'failure', watch: 'skipped' });
    const desired = parseDesired(DESIRED);
    expect(desired).toMatchObject({ controller: true, source: sha(1), run_id: '4100' });
    expect(Object.keys(desired?.units ?? {})).toEqual([
      'codex-gateway',
      'extension',
      'links',
      'mailsort',
      'platform',
      'tasks',
      'ui',
      'watch',
      'website',
    ]);
    expect(desired?.units.ui).toEqual({ source: null, verdict: 'other' });
    // Only the verdict and when the failed release started: the counts and retry time stay on the branch.
    expect(desired?.units.mailsort).toEqual({
      source: sha(1),
      verdict: 'failed',
      failed_at: Date.parse('2026-12-15T10:17:00Z'),
    });
    expect(parseDesired({ ...DESIRED, controller: 'off' })?.controller).toBe(false);
    expect(parseDesired({ ...DESIRED, format: 'deploy-state-v1' })).toBeNull();
    expect(parseDesired({ ...DESIRED, convergence: [] })).toBeNull();
    expect(parseChecks(CHECKS)?.infra_auto_apply).toEqual({
      source: sha(1),
      conclusion: 'other',
      at: Date.parse('2026-12-15T10:40:00Z'),
      run_id: null,
    });
  });
});

describe('the view', () => {
  const ci = parseChecks(CHECKS)?.ci ?? null;
  const unit = (overrides: Partial<LedgerUnit>): LedgerUnit => ({
    kind: 'worker',
    source: sha(3),
    verified_at: NOW - HOUR,
    run_id: '1',
    unverified: null,
    ...overrides,
  });

  it("judges each unit against main's newest decided CI run", () => {
    const ciAt = Date.parse('2026-12-15T10:00:00Z');
    expect(unitState('tasks', unit({}), ci)).toEqual({ state: 'stuck', since: ciAt });
    // A failed deploy job after a verified release of that commit: it runs what main asks.
    expect(unitState('tasks', unit({ source: sha(1) }), ci)).toEqual({ state: 'in_sync', since: null });
    expect(unitState('links', unit({ source: sha(1) }), ci)).toEqual({ state: 'in_sync', since: null });
    // The deploy job succeeded, the ledger still names the older release.
    expect(unitState('links', unit({}), ci)).toEqual({ state: 'converging', since: ciAt });
    // Not selected by the run: it keeps its release.
    expect(unitState('watch', unit({}), ci)).toEqual({ state: 'in_sync', since: null });
    const receipt = { source: sha(1), at: NOW - MIN };
    expect(unitState('platform', unit({ unverified: { ...receipt, state: 'in_progress' } }), ci)).toEqual({
      state: 'converging',
      since: NOW - MIN,
    });
    expect(unitState('platform', unit({ unverified: { ...receipt, state: 'failed' } }), ci)).toEqual({
      state: 'stuck',
      since: NOW - MIN,
    });
    expect(unitState('codex-gateway', unit({ source: null, verified_at: null }), ci)).toEqual({
      state: 'unknown',
      since: null,
    });
    expect(unitState('tasks', unit({}), null)).toEqual({ state: 'in_sync', since: null });
  });

  it('judges each unit against the desired state Deploy releases toward', () => {
    const desired = parseDesired(DESIRED);
    // Due: Deploy releases it until it runs what main asks.
    expect(unitState('watch', unit({}), null, desired)).toEqual({ state: 'converging', since: null });
    expect(unitState('tasks', unit({}), null, desired)).toEqual({ state: 'in_sync', since: null });
    expect(unitState('website', unit({}), null, desired)).toEqual({ state: 'in_sync', since: null });
    // A failed receipt is stuck whatever the desired state says.
    const failed = { source: sha(1), state: 'failed' as const, at: NOW - MIN };
    expect(unitState('watch', unit({ unverified: failed }), null, desired)).toEqual({
      state: 'stuck',
      since: NOW - MIN,
    });
    // Its release of the desired commit failed and its Workers went back: stuck since that run, receipt or not.
    expect(unitState('mailsort', unit({}), null, desired)).toEqual({
      state: 'stuck',
      since: Date.parse('2026-12-15T10:17:00Z'),
    });
    expect(desiredState(desired)).toEqual({ controller: true, source: sha(1), run_id: '4100', converged: 3, units: 8 });
    // infra/ is one of Deploy's units but no release: it shows as the infrastructure's own state.
    const infra = { state: 'due', desired: sha(1), observed: sha(3) };
    const applying = parseDesired({ ...DESIRED, convergence: { ...DESIRED.convergence, infra } });
    expect(applying?.units.infra?.verdict).toBe('due');
    expect(desiredState(applying)).toMatchObject({ converged: 3, units: 8 });
    expect(desiredState(null)).toBeNull();
  });

  it("counts a due unit whose receipt has since reached the desired commit as converged, as Deploy's next record will", () => {
    const desired = parseDesired(DESIRED);
    // Deploy judged it due before its release landed; releases.json now names the desired commit.
    const landed = unit({ source: sha(1), verified_at: NOW - MIN });
    expect(unitState('watch', landed, null, desired)).toEqual({ state: 'in_sync', since: null });
    expect(desiredState(desired, { watch: landed })).toMatchObject({ converged: 4, units: 8 });
    // Still releasing the commit it runs: converging until the receipt is verified.
    const releasing = unit({ source: sha(1), unverified: { source: sha(1), state: 'in_progress', at: NOW - MIN } });
    expect(unitState('watch', releasing, null, desired)).toEqual({ state: 'converging', since: NOW - MIN });
    expect(desiredState(desired, { watch: releasing })).toMatchObject({ converged: 3 });
    // After a dispatch the same commit must be released again: a receipt verified before it has not caught up.
    const dispatched = parseDesired({
      ...DESIRED,
      units: { ...DESIRED.units, watch: { kind: 'worker', source: sha(1), after: '2026-12-15T11:00:00Z' } },
    });
    expect(dispatched?.units.watch).toEqual({
      source: sha(1),
      verdict: 'due',
      after: Date.parse('2026-12-15T11:00:00Z'),
    });
    const before = unit({ source: sha(1), verified_at: Date.parse('2026-12-15T10:59:00Z') });
    expect(unitState('watch', before, null, dispatched)).toEqual({ state: 'converging', since: null });
    expect(desiredState(dispatched, { watch: before })).toMatchObject({ converged: 3 });
    const after = unit({ source: sha(1), verified_at: Date.parse('2026-12-15T11:05:00Z') });
    expect(unitState('watch', after, null, dispatched)).toEqual({ state: 'in_sync', since: null });
  });

  it('tells drift from a reconcile that reached no verdict', () => {
    const doc = ledger();
    expect(infraState(doc).state).toBe('no_verdict');
    const judged = (infrastructure: 'success' | 'failure', comparison: 'success' | 'failure') =>
      infraState(
        ledger({ checks: parseChecks({ ...CHECKS, reconcile: { ...CHECKS.reconcile, infrastructure, comparison } }) }),
      ).state;
    expect(judged('failure', 'success')).toBe('drift');
    expect(judged('success', 'success')).toBe('in_sync');
    expect(infraState({ ...doc, checks: null }).state).toBe('unknown');
  });

  it('lists stuck units first and drifted switches first, with the repository for links', () => {
    const view = releasesView(ledger(), 'example-owner/example-repo', NOW);
    expect(view.ledger).toEqual({
      status: 'ok',
      checked_at: '2026-12-15T11:59:00.000Z',
      repository_url: 'https://github.com/example-owner/example-repo',
    });
    expect(view.units.map((row) => `${row.unit}:${row.state}`)).toEqual([
      'tasks:stuck',
      'platform:converging',
      'watch:converging',
      'codex-gateway:unknown',
      'links:in_sync',
      'private:in_sync',
    ]);
    expect(view.units.map((row) => row.desired ?? null)).toEqual([sha(3), sha(1), sha(1), sha(1), sha(1), null]);
    expect('desired' in (view.units.find((row) => row.unit === 'private') ?? {})).toBe(false);
    expect('desired' in releasesView({ ...ledger(), desired: null }, null, NOW)).toBe(false);
    expect(view.desired).toMatchObject({ controller: true, converged: 3, units: 8 });
    expect(view.ci).toMatchObject({ run_id: '4100', selected: 2, released: 1 });
    expect(view.ci_pending).toEqual({ source: sha(2), started_at: '2026-12-15T11:00:00.000Z', run_id: '4200' });
    expect(view.switches[0]).toMatchObject({ name: 'TODOFY_PROCESSING_PAUSED', drift: true });
    expect(ledgerStatus(ledger(), NOW + LEDGER_STALE_MS + MIN)).toBe('unavailable');
    expect(releasesView({ ...NO_LEDGER }, null, NOW).ledger.status).toBe('not_configured');
  });

  it('unblinds salted private sub-units, opaque holds and private workflows via the private catalogue', () => {
    const idAlpha = '0123456789abcdef';
    const idBeta = 'fedcba9876543210';
    const idGamma = '1122334455667788';
    const wfId = 'abcdef0123456789';
    const parsedReleases = parseReleases({
      format: 'deploy-state-v1',
      units: {
        links: RELEASES.units.links,
        private: {
          kind: 'private',
          source: sha(1),
          verified_at: '2026-12-15T11:30:00Z',
          private_units: {
            [idAlpha]: {
              source: sha(3),
              desired: sha(1),
              verified_at: '2026-12-14T09:00:00Z',
              run_id: '4100',
              action: 'held',
              reason: 'hold',
              hold_until: '2026-12-17T00:00:00Z',
              duration_s: 0,
            },
            [idBeta]: {
              source: sha(1),
              desired: sha(1),
              verified_at: '2026-12-15T11:25:00Z',
              run_id: '4101',
              action: 'released',
              reason: 'changed',
              duration_s: 34,
            },
            [idGamma]: {
              source: sha(3),
              desired: sha(1),
              verified_at: '2026-12-14T08:00:00Z',
              run_id: '4090',
              action: 'unchanged',
              reason: 'unchanged',
              duration_s: 0,
            },
          },
          private_workflows: {
            [wfId]: { conclusion: 'success', at: '2026-12-10T00:00:00Z' },
          },
        },
      },
    });
    const parsedDesired = parseDesired({
      ...DESIRED,
      holds: [{ unit: `private:${idGamma}`, until: '2026-12-18T00:00:00Z', why: 'maintenance window' }],
    });
    const view = releasesView(
      ledger({ units: parsedReleases, desired: parsedDesired }),
      'example-owner/example-repo',
      NOW,
      {
        releaseUnits: [
          { id: idAlpha, entry: 'demo-alpha' },
          { id: idBeta, entry: 'demo-beta' },
        ],
        privateWorkflows: [{ id: wfId, name: 'private_demo_cleanup', overdue_hours: 24 }],
      },
    );
    expect(view.units.find((row) => row.unit === 'private')).toBeUndefined();
    expect(view.units.find((row) => row.unit === 'demo-alpha')).toMatchObject({
      kind: 'private',
      state: 'in_sync',
      source: sha(3),
      desired: sha(1),
      defer_reason: 'hold',
      hold_until: '2026-12-17T00:00:00.000Z',
      last_action: 'held',
      last_reason: 'hold',
    });
    expect(view.units.find((row) => row.unit === 'demo-beta')).toMatchObject({
      kind: 'private',
      state: 'in_sync',
      source: sha(1),
      last_duration_seconds: 34,
      last_action: 'released',
      last_reason: 'changed',
    });
    // Unmapped opaque unit falls back to stable 8-hex short code and honors the active config/deploy.toml hold.
    expect(view.units.find((row) => row.unit === `private-${idGamma.slice(0, 8)}`)).toMatchObject({
      kind: 'private',
      state: 'in_sync',
      defer_reason: 'hold',
      hold_until: '2026-12-18T00:00:00.000Z',
      last_action: 'held',
    });
    expect(view.private_workflows).toEqual([
      {
        workflow: 'private_demo_cleanup',
        state: 'overdue',
        conclusion: 'success',
        finished_at: '2026-12-10T00:00:00.000Z',
        overdue_hours: 24,
      },
    ]);
  });

  it('keeps a private application the newest release left unchanged, in sync while the lane is stuck', () => {
    const row = (action: string, reason: string, source: string) => ({ source, desired: sha(2), action, reason });
    const units = parseReleases({
      format: 'deploy-state-v1',
      units: {
        private: {
          kind: 'private',
          source: sha(1),
          verified_at: '2026-12-15T11:30:00Z',
          unverified: { source: sha(4), state: 'failure', created_at: '2026-12-15T11:40:00Z' },
          private_units: {
            '0123456789abcdef': row('released', 'changed', sha(2)),
            '1122334455667788': row('unchanged', 'unchanged', sha(3)),
            // Only recognized actions reach the release view.
            '8877665544332211': row('skipped', 'unchanged', sha(3)),
            '7777777777777777': row('unknown', 'x', sha(3)),
            fedcba9876543210: row('deferred', 'busy', sha(3)),
          },
        },
      },
    });
    const { private: lane } = units ?? {};
    expect(lane && unitState('private', lane, null)).toMatchObject({ state: 'stuck' });
    const rows = releasesView(ledger({ units, desired: null }), null, NOW).units;
    expect(rows).toMatchObject([
      { unit: 'private-01234567', state: 'in_sync', source: sha(2), desired: sha(2), last_action: 'released' },
      { unit: 'private-11223344', state: 'in_sync', source: sha(3), last_action: 'unchanged' },
      { unit: 'private-fedcba98', source: sha(3), last_action: 'deferred', defer_reason: 'busy' },
    ]);
    expect(caughtUp(lane, { source: sha(1), verdict: 'due' })).toBe(false);
    // It runs what its inputs ask for: no later commit is asked of it, and none is held back.
    expect(rows[1]).not.toHaveProperty('desired');
    expect(rows[1]).not.toHaveProperty('defer_reason');
  });

  it('shows a private workflow overdue only by a receipt written after its bound, unknown while an older one stands', () => {
    const wfId = 'abcdef0123456789';
    const state = (released: string) => {
      const units = parseReleases({
        format: 'deploy-state-v1',
        units: {
          private: {
            kind: 'private',
            source: sha(1),
            // The lane's last run, which released nothing: no receipt of its own.
            verified_at: '2026-12-15T11:30:00Z',
            private_units: {
              '0123456789abcdef': { source: sha(1), verified_at: released, action: 'released', reason: 'changed' },
            },
            private_workflows: { [wfId]: { conclusion: 'success', at: '2026-12-10T00:00:00Z' } },
          },
        },
      });
      return releasesView(ledger({ units }), null, NOW, {
        privateWorkflows: [{ id: wfId, name: 'private_demo_cleanup', overdue_hours: 48 }],
      }).private_workflows?.map((row) => row.state);
    };
    expect(state('2026-12-11T00:00:00Z')).toEqual(['unknown']);
    expect(state('2026-12-14T00:00:00Z')).toEqual(['overdue']);
  });
});
