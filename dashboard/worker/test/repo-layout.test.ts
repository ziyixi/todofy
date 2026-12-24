/**
 * src/repo-layout.ts with a fake fetch: what Home asks GitHub (main's top level, then each app directory that holds a
 * guarded path, one tree per tick, each at most every six hours or again once the policy changed), what it keeps of an
 * answer (names and the split only), how a directory is split around the guarded paths, and the fix scope the agent's
 * item read carries. Synthetic repository, directories and guarded paths.
 */
import { describe, expect, it } from 'vitest';
import {
  ACTIONS_DISABLED_CODE,
  ACTIONS_NO_RUNNER_CODE,
  ACTIONS_OVERDUE_CODE,
  ACTIONS_UNAVAILABLE_CODE,
  ACTIONS_WORKFLOWS,
  type ActionsFetch,
} from '../src/github-actions.ts';
import type { OpsPolicy } from '../src/ops-policy.ts';
import {
  LAYOUT_CALLS_PER_TICK,
  LAYOUT_PATHS_MAX,
  LAYOUT_READ_INTERVAL_MS,
  LAYOUT_STALE_MS,
  NO_LAYOUT,
  TOP,
  actionsFixScope,
  fixScopeOf,
  listedTree,
  pollLayout,
  PRIVATE_SCOPE_PATHS_MAX,
  privateFixScope,
  scopeKnown,
  splitDirs,
  splitTree,
  storedLayout,
  treeUrl,
  type LayoutDoc,
} from '../src/repo-layout.ts';

const NOW = Date.parse('2026-12-13T12:00:00Z');
const MIN = 60_000;
const HOUR = 3_600_000;
const ENV = { GITHUB_REPOSITORY: 'example-owner/example-repo', GITHUB_ACTIONS_TOKEN: 'synthetic_token_0123456789' };

/** The parts of a policy the layout reads: its hash, the guarded paths and the rules' sources. */
function policyOf(guarded: string[], sources = ['alpha', 'beta', 'gamma', 'delta'], sha = 'a'): OpsPolicy {
  return {
    sha256: sha.repeat(64),
    policy: { home_only: { guarded_paths: guarded } },
    rules: sources.map((source) => ({ source })),
  } as unknown as OpsPolicy;
}

// alpha holds two guarded files, beta none, gamma is guarded whole, delta has a guarded directory deeper down.
const GUARDED = [
  'alpha/worker/src/gate.ts',
  'alpha/worker/src/state.ts',
  'gamma/**',
  'delta/lib/keys/**',
  '**/deploy/**',
];
const POLICY = policyOf(GUARDED);

/** A trees answer row as GitHub writes it, with the fields Home must never keep. */
const row = (path: string, type: 'blob' | 'tree' | 'commit' = 'blob') => ({
  path,
  mode: type === 'tree' ? '040000' : '100644',
  type,
  sha: '0'.repeat(40),
  size: 12,
  url: 'https://api.github.com/repos/example-owner/example-repo/git/blobs/x',
});
const TOP_ROWS = [
  row('README.md'),
  row('alpha', 'tree'),
  row('beta', 'tree'),
  row('gamma', 'tree'),
  row('delta', 'tree'),
];
const TOP_ROWS_MORE = [...TOP_ROWS, row('epsilon', 'tree'), row('private', 'commit')];
const ALPHA_ROWS = [
  row('README.md'),
  row('deploy', 'tree'),
  row('deploy/release.sh'),
  row('docs', 'tree'),
  row('docs/design.md'),
  row('worker', 'tree'),
  row('worker/package.json'),
  row('worker/src', 'tree'),
  row('worker/src/backup.ts'),
  row('worker/src/drill.ts'),
  row('worker/src/gate.ts'),
  row('worker/src/state.ts'),
  row('worker/src/odd name.ts'),
  row('worker/test', 'tree'),
  row('worker/test/drill.test.ts'),
];
const DELTA_ROWS = [
  row('lib', 'tree'),
  row('lib/keys', 'tree'),
  row('lib/keys/sign.py'),
  row('lib/fetch.py'),
  row('tests', 'tree'),
];

const ok = (body: unknown) => () => new Response(JSON.stringify(body), { status: 200 });
const tree = (rows: unknown[], truncated = false) => ok({ sha: '1'.repeat(40), url: 'x', tree: rows, truncated });
const status = (code: number) => () => new Response('{"message":"x"}', { status: code });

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

/** Polls once per tick from `start`, each tick answering by the URL's tree; returns the document and the trees read. */
async function ticks(
  count: number,
  start: LayoutDoc = NO_LAYOUT,
  at = NOW,
  policy: OpsPolicy = POLICY,
  top: unknown[] = TOP_ROWS,
): Promise<{ doc: LayoutDoc; read: string[] }> {
  let doc = start;
  const read: string[] = [];
  for (let tick = 0; tick < count; tick += 1) {
    const answers: Record<string, () => Response> = {
      [treeUrl(ENV.GITHUB_REPOSITORY, TOP)]: tree(top),
      [treeUrl(ENV.GITHUB_REPOSITORY, 'alpha')]: tree(ALPHA_ROWS),
      [treeUrl(ENV.GITHUB_REPOSITORY, 'delta')]: tree(DELTA_ROWS),
    };
    const fetch: ActionsFetch = (url) => {
      read.push(url);
      return Promise.resolve((answers[url] ?? status(404))());
    };
    doc = (await pollLayout(ENV, doc, policy, at + tick * 30 * MIN, fetch)).doc;
  }
  return { doc, read: read.map((url) => new URL(url).pathname.split('/git/trees/')[1] ?? '') };
}

describe('the split', () => {
  const children = new Map([
    ['alpha', ['alpha/README.md', 'alpha/docs', 'alpha/worker']],
    ['alpha/worker', ['alpha/worker/src', 'alpha/worker/test']],
    ['alpha/worker/src', ['alpha/worker/src/state.ts', 'alpha/worker/src/gate.ts', 'alpha/worker/src/drill.ts']],
  ]);

  it('keeps a directory whole that holds no guarded path, and drops one guarded whole', () => {
    expect(splitTree(POLICY, 'beta', children)).toEqual(['beta']);
    expect(splitTree(POLICY, 'gamma', children)).toEqual([]);
  });

  it('splits a directory down to the guarded files, leaving them out', () => {
    expect(splitTree(POLICY, 'alpha', children)).toEqual([
      'alpha/README.md',
      'alpha/docs',
      'alpha/worker/src/drill.ts',
      'alpha/worker/test',
    ]);
  });

  it('splits only top-level directories named like an item source that hold a guarded path', () => {
    const doc: LayoutDoc = {
      ...NO_LAYOUT,
      configured: true,
      entries: {
        [TOP]: {
          checked_at: NOW,
          tried_at: NOW,
          failures: 0,
          paths: ['alpha', 'beta', 'delta', 'gamma'],
          truncated: false,
          policy: '',
        },
      },
    };
    expect(splitDirs(POLICY, doc)).toEqual(['alpha', 'delta']);
    expect(splitDirs(policyOf(GUARDED, ['beta', 'delta']), doc)).toEqual(['delta']);
  });
});

describe('the reads', () => {
  it('make none without the token, and none without a policy', async () => {
    const { fetch, calls } = fake(tree(TOP_ROWS));
    const { doc } = await ticks(1);
    for (const env of [
      {},
      { GITHUB_REPOSITORY: ENV.GITHUB_REPOSITORY },
      { ...ENV, GITHUB_ACTIONS_TOKEN: 'not a token' },
    ])
      expect(await pollLayout(env, doc, POLICY, NOW, fetch)).toEqual({
        doc: NO_LAYOUT,
        calls: 0,
        outcome: 'not_configured',
      });
    expect(await pollLayout(ENV, doc, null, NOW, fetch)).toEqual({ doc, calls: 0, outcome: 'no_policy' });
    expect(calls).toEqual([]);
  });

  it("ask for main's top level first, then each split directory's whole tree, without following redirects", async () => {
    expect(LAYOUT_CALLS_PER_TICK).toBe(1);
    const { fetch, calls } = fake(tree(TOP_ROWS));
    const result = await pollLayout(ENV, NO_LAYOUT, POLICY, NOW, fetch);
    expect(result).toMatchObject({ calls: 1, outcome: 'ok' });
    expect(calls[0]?.url).toBe('https://api.github.com/repos/example-owner/example-repo/git/trees/main');
    expect(calls[0]?.init).toMatchObject({ method: 'GET', redirect: 'manual' });
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe(`Bearer ${ENV.GITHUB_ACTIONS_TOKEN}`);
    expect(treeUrl(ENV.GITHUB_REPOSITORY, 'alpha')).toBe(
      'https://api.github.com/repos/example-owner/example-repo/git/trees/main%3Aalpha?recursive=1',
    );
    const { read } = await ticks(4);
    expect(read).toEqual(['main', 'main%3Aalpha', 'main%3Adelta']);
  });

  it('keep only names and the split, never a SHA, a size or a URL', async () => {
    const { doc } = await ticks(3);
    expect(doc.entries).toEqual({
      [TOP]: {
        checked_at: NOW,
        tried_at: NOW,
        failures: 0,
        paths: ['alpha', 'beta', 'delta', 'gamma'],
        truncated: false,
        policy: '',
      },
      alpha: {
        checked_at: NOW + 30 * MIN,
        tried_at: NOW + 30 * MIN,
        failures: 0,
        // alpha/deploy is guarded whole (**/deploy/**), so it is left out as well.
        paths: [
          'alpha/README.md',
          'alpha/docs',
          'alpha/worker/package.json',
          'alpha/worker/src/backup.ts',
          'alpha/worker/src/drill.ts',
          'alpha/worker/test',
        ],
        truncated: false,
        policy: POLICY.sha256,
      },
      delta: {
        checked_at: NOW + 60 * MIN,
        tried_at: NOW + 60 * MIN,
        failures: 0,
        paths: ['delta/lib/fetch.py', 'delta/tests'],
        truncated: false,
        policy: POLICY.sha256,
      },
    });
    expect(JSON.stringify(doc)).not.toMatch(/sha|size|url|https/);
    // A path a scope cannot name is passed over; a submodule (commit) is a file.
    expect(
      listedTree({ tree: [row('a b.ts'), row('../x'), row('sub', 'commit'), { path: 'x', type: 'other' }] }),
    ).toEqual({
      rows: [{ path: 'sub', dir: false }],
      truncated: false,
    });
    expect(listedTree({ tree: 'x' })).toBeNull();
  });

  it('read each tree again after six hours, and a split directory at once when the policy changed', async () => {
    const { doc } = await ticks(3);
    const fresh = await ticks(1, doc, NOW + 2 * HOUR);
    expect(fresh.read).toEqual([]);
    const later = await ticks(1, doc, NOW + LAYOUT_READ_INTERVAL_MS);
    expect(later.read).toEqual(['main']);
    const changed = await ticks(2, doc, NOW + 2 * HOUR, policyOf(GUARDED, undefined, 'b'));
    expect(changed.read).toEqual(['main%3Aalpha', 'main%3Adelta']);
  });

  it('note a directory main lacks, and stop keeping one no longer split', async () => {
    const { doc } = await ticks(3, NO_LAYOUT, NOW, POLICY, TOP_ROWS_MORE);
    const withEpsilon = policyOf([...GUARDED, 'epsilon/x.ts'], ['alpha', 'beta', 'gamma', 'delta', 'epsilon']);
    const gone = await pollLayout(ENV, doc, withEpsilon, NOW + 2 * HOUR, fake(status(404)).fetch);
    expect(gone.outcome).toBe('absent');
    expect(gone.doc.entries.epsilon).toMatchObject({ checked_at: NOW + 2 * HOUR, paths: null });
    expect(fixScopeOf(withEpsilon, gone.doc, 'epsilon', NOW + 2 * HOUR)).toBeNull();
    const unsplit = await pollLayout(ENV, doc, policyOf(['gamma/**']), NOW + 2 * HOUR, fake(tree(TOP_ROWS)).fetch);
    expect(Object.keys(unsplit.doc.entries)).toEqual([TOP]);
  });

  it('wait after a failed read, longer each time, as GitHub asks', async () => {
    const first = await pollLayout(ENV, NO_LAYOUT, POLICY, NOW, fake(status(500)).fetch);
    expect(first).toMatchObject({ calls: 1, outcome: 'http_500' });
    expect(first.doc.entries[TOP]).toMatchObject({ checked_at: null, tried_at: NOW, failures: 1, paths: null });
    expect(await pollLayout(ENV, first.doc, POLICY, NOW + 10 * MIN, fake(tree(TOP_ROWS)).fetch)).toMatchObject({
      calls: 0,
      outcome: 'backoff',
    });
    const limited = () => new Response('', { status: 403, headers: { 'retry-after': '7200' } });
    const second = await pollLayout(ENV, first.doc, POLICY, first.doc.next_read_at, fake(limited).fetch);
    expect(second).toMatchObject({ outcome: 'rate_limited', doc: { consecutive_failures: 2 } });
    expect(second.doc.next_read_at).toBeGreaterThanOrEqual(first.doc.next_read_at + 2 * HOUR);
    const missing = await pollLayout(ENV, NO_LAYOUT, POLICY, NOW, fake(status(404)).fetch);
    expect(missing.outcome).toBe('http_404');
    const odd = await pollLayout(ENV, NO_LAYOUT, POLICY, NOW, fake(() => new Response('[', { status: 200 })).fetch);
    expect(odd.outcome).toBe('invalid_response');
    const recovered = await pollLayout(ENV, second.doc, POLICY, second.doc.next_read_at, fake(tree(TOP_ROWS)).fetch);
    expect(recovered).toMatchObject({ outcome: 'ok', doc: { next_read_at: 0, consecutive_failures: 0 } });
  });

  it('keep at most LAYOUT_PATHS_MAX paths of a split, and say so', async () => {
    const many = [
      row('worker/src', 'tree'),
      row('worker/src/gate.ts'),
      ...Array.from({ length: 140 }, (_, n) => row(`worker/src/f${String(n).padStart(3, '0')}.ts`)),
    ];
    const { doc } = await ticks(1);
    const split = await pollLayout(ENV, doc, POLICY, NOW + 30 * MIN, fake(tree(many)).fetch);
    expect(split.doc.entries.alpha?.paths).toHaveLength(LAYOUT_PATHS_MAX);
    expect(split.doc.entries.alpha?.truncated).toBe(true);
  });

  it('read a stored document of another shape as none', () => {
    expect(storedLayout(undefined)).toEqual(NO_LAYOUT);
    expect(storedLayout({ version: 2 })).toEqual(NO_LAYOUT);
  });
});

describe('the fix scope', () => {
  it('names the directory whole, nothing for one guarded whole, or the split', async () => {
    const { doc } = await ticks(3);
    const at = NOW + HOUR;
    expect(fixScopeOf(POLICY, doc, 'beta', at)).toEqual({ root: 'beta', paths: ['beta'], truncated: false });
    expect(fixScopeOf(POLICY, doc, 'gamma', at)).toEqual({ root: 'gamma', paths: [], truncated: false });
    expect(fixScopeOf(POLICY, doc, 'delta', at)).toEqual({
      root: 'delta',
      paths: ['delta/lib/fetch.py', 'delta/tests'],
      truncated: false,
    });
  });

  it('is unknown without a policy, a fresh layout, a split, or a directory of the app’s name', async () => {
    const { doc } = await ticks(1);
    expect(fixScopeOf(null, doc, 'beta', NOW)).toBeNull();
    expect(fixScopeOf(POLICY, NO_LAYOUT, 'beta', NOW)).toBeNull();
    expect(fixScopeOf(POLICY, doc, 'cloud', NOW)).toBeNull();
    expect(fixScopeOf(POLICY, doc, 'alpha', NOW)).toBeNull();
    expect(fixScopeOf(POLICY, doc, 'beta', NOW + LAYOUT_STALE_MS + 1)).toBeNull();
  });

  it('leaves out a path a newer guarded path touches until the next read splits it again', async () => {
    const { doc } = await ticks(3);
    const newer = policyOf([...GUARDED, 'alpha/worker/test/drill.test.ts'], undefined, 'c');
    expect(fixScopeOf(newer, doc, 'alpha', NOW + HOUR)?.paths).not.toContain('alpha/worker/test');
    expect(fixScopeOf(newer, doc, 'alpha', NOW + HOUR)?.paths).toContain('alpha/worker/src/drill.ts');
  });

  it("names a workflow item's workflow file, and the workflows' directory for the schedule and state warnings", () => {
    // Guarded (.github/**): nothing Home approves itself, so the fix run reads the run and explains or hands it on.
    for (const { file, code } of ACTIONS_WORKFLOWS)
      expect(actionsFixScope(code)).toEqual({ root: `.github/workflows/${file}`, paths: [], truncated: false });
    for (const code of [ACTIONS_NO_RUNNER_CODE, ACTIONS_OVERDUE_CODE, ACTIONS_DISABLED_CODE])
      expect(actionsFixScope(code)).toEqual({ root: '.github/workflows', paths: [], truncated: false });
    // Reads that fail are Home's own: its directory's scope as before.
    expect(actionsFixScope(ACTIONS_UNAVAILABLE_CODE)).toBeNull();
    expect(actionsFixScope('backup_missing')).toBeNull();
  });

  it("names a private entry's app directory whole, nothing when guarded whole, else the pushed split", () => {
    const whole = policyOf([...GUARDED, 'private/**']);
    const touched = policyOf(['private/demo/gateway/src/worker.mjs']);
    const split = ['private/demo/README.md', 'private/demo/gateway/src/query.mjs', 'private/demo/web'];
    const scope = (policy: OpsPolicy | null, root: string, given?: readonly string[]) =>
      privateFixScope(policy, root, given);
    expect(scope(POLICY, 'private/demo')).toEqual({ root: 'private/demo', paths: ['private/demo'], truncated: false });
    expect(scope(whole, 'private/demo', split)).toEqual({ root: 'private/demo', paths: [], truncated: false });
    // No tree of the private repository is read: without the pushed split nothing is approved by the policy.
    expect(scope(touched, 'private/demo')).toEqual({ root: 'private/demo', paths: [], truncated: false });
    expect(scope(touched, 'private/demo', split)).toEqual({ root: 'private/demo', paths: split, truncated: false });
    // The split is whole; the answer lists what its message holds and says that there is more.
    const long = Array.from({ length: PRIVATE_SCOPE_PATHS_MAX + 1 }, (_, index) => `private/demo/m${String(index)}.py`);
    expect(scope(touched, 'private/demo', long)).toEqual({
      root: 'private/demo',
      paths: long.slice(0, PRIVATE_SCOPE_PATHS_MAX),
      truncated: true,
    });
    // A split is checked against the policy now: a path a newer guarded entry touches is left out.
    const newer = policyOf(['private/demo/gateway/src/worker.mjs', 'private/demo/web/src/api.ts']);
    expect(scope(newer, 'private/demo', split)?.paths).toEqual([
      'private/demo/README.md',
      'private/demo/gateway/src/query.mjs',
    ]);
    expect(scope(null, 'private/demo', split)).toBeNull();
  });

  it('knows a scope under a top-level directory of the last fresh read or a private app directory, and judges none without one', async () => {
    const { doc } = await ticks(1);
    const known = (scope: string[], at = NOW) => scopeKnown(doc, scope, ['private/demo'], at);
    expect(known(['beta', 'alpha/worker/src/drill.ts', 'private/demo', 'private/demo/gateway/src'])).toBe(true);
    // An entry's id, a root file, another private directory: no code a fix run could change there.
    expect(known(['beta-ops'])).toBe(false);
    expect(known(['README.md'])).toBe(false);
    expect(known(['private/other'])).toBe(false);
    expect(known(['private/demo-two'])).toBe(false);
    expect(known(['beta-ops'], NOW + LAYOUT_STALE_MS + 1)).toBe(true);
    expect(scopeKnown(NO_LAYOUT, ['beta-ops'], [], NOW)).toBe(true);
  });
});
