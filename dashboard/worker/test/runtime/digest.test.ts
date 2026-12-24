/**
 * Digest and app-health flows in workerd (docs/design.md §5.1, §5.5): every tick builds the digest's items (the
 * attention strip and the views read them) and sends nothing, so the ops view keeps the retired daily task's fields
 * neutral, also over a document an older release left; an unreachable app becomes an item while the other app is
 * still handled.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ReleaseHistorySchema } from '@ziyixi/proto/dashboard/ui/v1/release_history_pb';
import type { ReleaseHistory } from '@ziyixi/proto/dashboard/ui/v1/release_history_wire';
import { SystemOverviewSchema } from '@ziyixi/proto/dashboard/ui/v1/system_overview_pb';
import type { SystemOverview } from '@ziyixi/proto/dashboard/ui/v1/system_overview_wire';
import type { OpsReportItem } from '@ziyixi/proto/ops/v1/ops_wire';
import { expectWire } from '../wire-conformance.ts';
import { d1Reads, NOW, PATHS, startFlows, type FlowHarness } from './flows.ts';
import { agentPolicy, fixture } from './harness.ts';
import { CHANGES_PATHS, CHANGES_RETENTION_MS, commitsUrl } from '../../src/infra-changes.ts';
import {
  ACTIONS_ENABLED_WORKFLOWS,
  ACTIONS_READS_PER_TICK,
  ACTIONS_WORKFLOWS,
  runsUrl,
  type ActionsWorkflowFile,
} from '../../src/github-actions.ts';
import { jobsUrl } from '../../src/run-jobs.ts';
import jobCases from '../fixtures/run-jobs-cases.json';

let h: FlowHarness | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

/** The ops view's digest fields of the retired daily task, as HomeState writes them now. */
const NEUTRAL = {
  enabled: false,
  last_sent_at: null,
  last_generated_at: null,
  last_receipt: null,
  last_error: null,
  next_due_at: null,
} as const;

/** The SQLite file of HomeState's `state` table under a persisted harness directory. */
async function stateFile(dir: string): Promise<string> {
  for (const file of (await readdir(dir, { recursive: true })).filter((name) => name.endsWith('.sqlite'))) {
    const db = new DatabaseSync(join(dir, file));
    const found = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'state'").get() !== undefined;
    db.close();
    if (found) return join(dir, file);
  }
  throw new Error('no HomeState storage');
}

/** The stored items as `source:code:severity`. */
async function items(harness: FlowHarness): Promise<string[]> {
  return (await harness.snapshot()).digest.items.map((i: OpsReportItem) => `${i.source}:${i.code}:${i.severity}`);
}

describe("the digest's items", () => {
  it('are built on every tick across UTC days, and nothing is sent: Tasks only answers status', async () => {
    h = await startFlows({ bindings: { CANARY_UTC_HOUR: '23' } });
    await h.answer('mail-hero', 'status', { value: await fixture('OpsStatus/mail-hero-degraded.json') });
    for (const at of ['2026-09-29T10:00:00Z', '2026-09-29T23:30:00Z', '2026-09-30T00:00:00Z', '2026-09-30T00:30:00Z'])
      await h.tick(at);
    expect((await items(h)).some((item) => item.startsWith('mail-hero:'))).toBe(true);
    expect(new Set((await h.calls('tasks')).map((call) => call.method))).toEqual(new Set(['status']));
    const digest = (await h.snapshot()).digest;
    expect(digest).toMatchObject(NEUTRAL);
    expect(digest.items.length).toBeGreaterThan(0);
  });

  it('carries quota items with numeric metrics and keeps `since` across ticks', async () => {
    h = await startFlows({ bindings: { CANARY_UTC_HOUR: '23' }, usage: d1Reads(96) });
    await h.tick('2026-09-29T10:00:00Z');
    const quota = (await h.snapshot()).digest.items.find((i) => i.code === 'd1_rows_read_high');
    expect(quota).toMatchObject({ source: 'cloudflare', severity: 'critical', since: '2026-09-29T10:00:00.000Z' });
    expect(quota?.metrics).toMatchObject({ percent: 96, used: 4_800_000, limit: 5_000_000 });
    expect(await items(h)).toContain('dashboard:guard_shed:warning');

    h.analytics.answer = d1Reads(85);
    await h.tick('2026-09-30T00:00:00Z');
    // The severity changed (critical -> warning); the episode's start did not.
    expect((await h.snapshot()).digest.items.find((i) => i.code === 'd1_rows_read_high')).toMatchObject({
      severity: 'warning',
      since: '2026-09-29T10:00:00.000Z',
      metrics: { percent: 85 },
    });
  });

  it("replaces a document an older release left with the day's task fields by the items alone", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'home-dashboard-legacy-digest-'));
    try {
      h = await startFlows({ persist: dir, bindings: { CANARY_UTC_HOUR: '23' } });
      await h.answer('mail-hero', 'status', { value: await fixture('OpsStatus/mail-hero-degraded.json') });
      await h.tick('2026-09-30T00:00:00Z');
      await h.dispose();
      h = undefined;

      const file = await stateFile(dir);
      let db = new DatabaseSync(file);
      const stored = JSON.parse(
        (db.prepare("SELECT doc FROM state WHERE key = 'digest'").get() as { doc: string }).doc,
      ) as { items: OpsReportItem[] };
      expect(Object.keys(stored)).toEqual(['items']);
      // What the release that created the day's task left: the views' day failed after its tries, and the last receipt.
      const day = new Date(NOW).toISOString().slice(0, 10);
      const legacy = {
        ...stored,
        day,
        state: 'failed',
        request: null,
        item_count: 1,
        claimed_at: Date.parse(`${day}T00:00:00Z`),
        attempts: 6,
        task_id: null,
        last_sent_at: Date.parse('2026-09-29T00:00:00Z'),
        last_generated_at: Date.parse('2026-09-29T00:00:00Z'),
        last_receipt: { stored: true, generated_at: '2026-09-29T00:00:00.000Z', item_count: 1 },
        last_error: 'unavailable',
        last_attempt_at: Date.parse(`${day}T00:30:00Z`),
      };
      db.prepare("UPDATE state SET doc = ? WHERE key = 'digest'").run(JSON.stringify(legacy));
      db.close();

      h = await startFlows({ persist: dir, bindings: { CANARY_UTC_HOUR: '23' } });
      await h.answer('mail-hero', 'status', { value: await fixture('OpsStatus/mail-hero-degraded.json') });
      // A view reads the items only: the old document raises no `digest_task_failed` and shows no task.
      const before = await h.snapshot();
      expect(before.digest).toMatchObject(NEUTRAL);
      expect(before.overall.items.map((item) => item.code)).not.toContain('digest_task_failed');
      await h.tick(`${day}T01:00:00Z`);
      expect((await h.snapshot()).digest).toMatchObject(NEUTRAL);
      await h.dispose();
      h = undefined;

      db = new DatabaseSync(file);
      const rewritten = JSON.parse(
        (db.prepare("SELECT doc FROM state WHERE key = 'digest'").get() as { doc: string }).doc,
      ) as object;
      db.close();
      expect(Object.keys(rewritten)).toEqual(['items']);
    } finally {
      await h?.dispose();
      h = undefined;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('app health', () => {
  it('reports an unreachable app after two failed status calls and keeps handling the other', async () => {
    h = await startFlows({ bindings: { CANARY_UTC_HOUR: '23' } });
    await h.tick('2026-09-29T10:00:00Z');
    await h.answer('mail-hero', 'status', { throw: 'The RPC receiver does not implement the method "status"' });
    await h.tick('2026-09-29T10:30:00Z');
    expect(await items(h)).toEqual([]);
    await h.tick('2026-09-29T11:00:00Z');
    const snap = await h.snapshot();
    expect(snap.digest.items.map((i) => `${i.source}:${i.code}:${i.severity}`)).toEqual([
      'mail-hero:app_unreachable:critical',
    ]);
    expect(snap.digest.items[0]?.metrics).toEqual({ consecutive_failures: 2 });

    expect(snap.overall.level).toBe('critical');
    // (These synthetic ticks lie in the past, so the banner also says the ticks stopped.)
    expect(snap.overall.items.filter((item) => item.code !== 'tick_stale')).toEqual([
      { source: 'mail-hero', code: 'app_unreachable', severity: 'critical' },
    ]);
    expect(snap.apps['mail-hero']).toMatchObject({
      reachable: false,
      error: 'unavailable',
      consecutive_failures: 2,
      checked_at: '2026-09-29T11:00:00.000Z',
      status_at: '2026-09-29T10:00:00.000Z',
    });
    expect(snap.apps['mail-hero'].status).not.toBeNull();
    expect(snap.apps.todofy).toMatchObject({ reachable: true, consecutive_failures: 0 });
  });

  it('keeps the source of each banner item, so the same code from both apps stays two entries', async () => {
    h = await startFlows({ bindings: { CANARY_UTC_HOUR: '23' } });
    await h.answer('mail-hero', 'status', { throw: 'unavailable' });
    await h.answer('todofy', 'status', { throw: 'busy' });
    await h.tick(NOW - 40 * 60_000);
    await h.tick(NOW - 5 * 60_000);
    const snap = await h.snapshot();
    expect(snap.overall).toEqual({
      level: 'critical',
      items: [
        { source: 'mail-hero', code: 'app_unreachable', severity: 'critical' },
        { source: 'todofy', code: 'app_unreachable', severity: 'critical' },
      ],
    });
  });

  it('keeps the contract error codes and refuses invalid output', async () => {
    h = await startFlows({ bindings: { CANARY_UTC_HOUR: '23' } });
    await h.answer('mail-hero', 'status', { throw: 'busy' });
    await h.answer('todofy', 'status', { value: await fixture('invalid/OpsStatus/missing-guard.json') });
    await h.tick('2026-09-29T10:00:00Z');
    const snap = await h.snapshot();
    expect(snap.apps['mail-hero']).toMatchObject({ reachable: false, error: 'busy', status: null });
    expect(snap.apps.todofy).toMatchObject({ reachable: false, error: 'invalid_output', status: null });
    // Without any Todofy status: no canary and no guard calls.
    expect(await h.called()).toEqual(['mail-hero.status', 'todofy.status']);
  });

  it('passes on down health and warning/critical signals', async () => {
    h = await startFlows({ bindings: { CANARY_UTC_HOUR: '23' } });
    await h.answer('mail-hero', 'status', { value: await fixture('OpsStatus/mail-hero-maintenance.json') });
    await h.tick('2026-09-29T10:00:00Z');
    expect(await items(h)).toContain('mail-hero:app_down:critical');
    expect(await items(h)).toContain('mail-hero:maintenance_mode:critical');
  });
});

describe('GitHub Actions on main', () => {
  const REPOSITORY = 'example-owner/example-repo';
  const url = (file: ActionsWorkflowFile): string => runsUrl(REPOSITORY, file);
  /** The workflows Home reads, in turn (config/github-workflows.toml): CI first. */
  const files = ACTIONS_WORKFLOWS.map(({ file }) => file);
  /** One completed run a push started on main, as GitHub lists it (synthetic ids and times). */
  const listing = (conclusion: string, id: number, at: string) => () =>
    Response.json({
      total_count: 1,
      workflow_runs: [
        {
          id,
          workflow_id: 7001,
          event: 'push',
          head_branch: 'main',
          status: 'completed',
          conclusion,
          updated_at: at,
          display_title: 'synthetic',
        },
      ],
    });
  const github = (harness: FlowHarness): string[] =>
    harness.outboundLog.filter((sent) => sent.startsWith(`https://api.github.com/repos/${REPOSITORY}/actions/`));

  it('reads nothing without the token', async () => {
    h = await startFlows({ bindings: { CANARY_UTC_HOUR: '23', GITHUB_REPOSITORY: REPOSITORY } });
    await h.tick('2026-09-29T10:00:00Z');
    expect(github(h)).toEqual([]);
    expect((await items(h)).filter((item) => item.includes(':actions_'))).toEqual([]);
  });

  it('reads a few workflows a tick in turn and a failing one on every tick, so its item resolves on the tick after a later success', async () => {
    h = await startFlows({
      bindings: {
        CANARY_UTC_HOUR: '23',
        GITHUB_REPOSITORY: REPOSITORY,
        GITHUB_ACTIONS_TOKEN: 'synthetic_token_0123456789',
      },
    });
    const [ci] = files;
    expect(ci).toBe('ci.yml');
    if (ci === undefined) throw new Error('no workflow');
    h.routes.set(url(ci), listing('failure', 101, '2026-09-29T09:40:00Z'));
    for (const file of files.slice(1)) h.routes.set(url(file), listing('success', 102, '2026-09-29T09:00:00Z'));
    const states = `https://api.github.com/repos/${REPOSITORY}/actions/workflows?per_page=100`;
    h.routes.set(states, () =>
      Response.json({
        total_count: ACTIONS_ENABLED_WORKFLOWS.length,
        workflows: ACTIONS_ENABLED_WORKFLOWS.map((file) => ({ path: `.github/workflows/${file}`, state: 'active' })),
      }),
    );
    const jobs = jobsUrl(REPOSITORY, 101);
    h.routes.set(jobs, () => Response.json(jobCases.cases[2]?.answer));
    // Each tick makes its ACTIONS_READS_PER_TICK reads: the first takes the list's first workflows. The failed run's jobs
    // are asked for right after it, once.
    await h.tick('2026-09-29T10:00:00Z');
    expect(github(h)).toEqual([url(ci), jobs, ...files.slice(1, ACTIONS_READS_PER_TICK).map(url)]);
    expect((await h.snapshot()).digest.items.find((item) => item.code === 'actions_ci_failed')).toEqual({
      source: 'dashboard',
      code: 'actions_ci_failed',
      severity: 'warning',
      since: '2026-09-29T09:40:00.000Z',
      metrics: { failure: 1, run_id: 101, workflow_id: 7001, jobs_failed: 2 },
    });
    // While it fails, ci.yml is read on every tick right after the workflow in turn, and the others go on in turn.
    let seen = github(h).length;
    for (const tick of ['2026-09-29T10:30:00Z', '2026-09-29T11:00:00Z']) {
      await h.tick(tick);
      const sent = github(h).slice(seen);
      seen += sent.length;
      expect(sent).toHaveLength(ACTIONS_READS_PER_TICK);
      expect(sent[1]).toBe(url(ci));
    }
    expect(new Set(github(h))).toEqual(new Set([jobs, ...files.map(url)]));
    expect((await items(h)).filter((item) => item.includes(':actions_'))).toEqual([
      'dashboard:actions_ci_failed:warning',
    ]);
    // A later push fixed it: the very next tick sees the success, not only once ci.yml's turn comes round again; every
    // workflow's runs were read, so that tick lists the workflows' states first.
    h.routes.set(url(ci), listing('success', 103, '2026-09-29T11:10:00Z'));
    await h.tick('2026-09-29T11:30:00Z');
    const after = github(h).slice(seen);
    seen += after.length;
    expect(after.slice(0, 2)).toEqual([states, url(ci)]);
    expect((await items(h)).filter((item) => item.includes(':actions_'))).toEqual([]);
    // Recovered, it waits for its turn again.
    await h.tick('2026-09-29T12:00:00Z');
    const next = github(h).slice(seen);
    expect(next).toHaveLength(ACTIONS_READS_PER_TICK);
    expect(next).not.toContain(url(ci));
    expect((await items(h)).filter((item) => item.includes(':actions_'))).toEqual([]);
  });

  it('names the failed job and step in the item, and a run that got no machine as a wait', async () => {
    h = await startFlows({
      queueProbe: true,
      policy: await agentPolicy(),
      bindings: {
        CANARY_UTC_HOUR: '23',
        GITHUB_REPOSITORY: REPOSITORY,
        GITHUB_ACTIONS_TOKEN: 'synthetic_token_0123456789',
      },
    });
    const [ci, deploy] = files;
    if (ci === undefined || deploy === undefined) throw new Error('no workflows');
    for (const file of files) h.routes.set(url(file), listing('success', 102, '2026-09-29T09:00:00Z'));
    h.routes.set(url(ci), listing('failure', 201, '2026-09-29T09:40:00Z'));
    h.routes.set(url(deploy), listing('failure', 202, '2026-09-29T06:00:00Z'));
    h.routes.set(jobsUrl(REPOSITORY, 201), () => Response.json(jobCases.cases[2]?.answer));
    h.routes.set(jobsUrl(REPOSITORY, 202), () => Response.json(jobCases.cases[0]?.answer));
    await h.tick('2026-09-29T10:00:00Z');
    await h.tick('2026-09-29T10:30:00Z');
    const stored = await (
      await h.queue()
    ).probeSelect<{ code: string; evidence: string }>(
      "SELECT code, evidence FROM ops_items WHERE code LIKE 'actions_%' ORDER BY code",
    );
    expect(stored.map(({ code, evidence }) => ({ code, ...(JSON.parse(evidence) as object) }))).toMatchObject([
      {
        code: 'actions_ci_failed',
        metrics: { failure: 1, run_id: 201, jobs_failed: 2 },
        ids: {
          failed_job: 'Build-and-test',
          failed_step: 'Run-the-tests',
          failed_job_2: 'Gate',
          failed_step_2: 'Read-the-results',
        },
      },
      { code: 'actions_no_runner', metrics: { workflows_waiting: 1, waiting_hours: 4, deploy_waiting_hours: 4 } },
    ]);
  });

  it("reads main's top-level tree once the ops policy is loaded, and keeps only the directories' names", async () => {
    h = await startFlows({
      queueProbe: true,
      policy: await agentPolicy(),
      bindings: {
        CANARY_UTC_HOUR: '23',
        GITHUB_REPOSITORY: REPOSITORY,
        GITHUB_ACTIONS_TOKEN: 'synthetic_token_0123456789',
      },
    });
    // src/repo-layout.ts treeUrl's top level (its module reaches Workers-only types, so the Node suite does not import it).
    const top = `https://api.github.com/repos/${REPOSITORY}/git/trees/main`;
    h.routes.set(top, () =>
      Response.json({
        sha: 'd'.repeat(40),
        tree: [
          { path: 'mail-hero', type: 'tree', sha: 'e'.repeat(40) },
          { path: 'README.md', type: 'blob', sha: 'f'.repeat(40), size: 3 },
        ],
        truncated: false,
      }),
    );
    await h.tick('2026-09-29T10:00:00Z');
    // The release ledger's own tree read (src/release-ledger.ts) is not the layout's.
    const ledger = `https://api.github.com/repos/${REPOSITORY}/git/trees/deploy-state`;
    expect(h.outboundLog.filter((sent) => sent.includes('/git/trees/') && sent !== ledger)).toEqual([top]);
    expect(await (await h.queue()).probeDoc('repo_layout')).toMatchObject({
      configured: true,
      entries: { '': { paths: ['mail-hero'], failures: 0 } },
    });
  });

  it('answers the two weeks of releases and of states from the branch and the ticks', async () => {
    h = await startFlows({
      queueProbe: true,
      bindings: {
        CANARY_UTC_HOUR: '23',
        GITHUB_REPOSITORY: REPOSITORY,
        GITHUB_ACTIONS_TOKEN: 'synthetic_token_0123456789',
      },
    });
    const git = `https://api.github.com/repos/${REPOSITORY}/git`;
    const commit = (source: string, live: string) => ({ source: source.repeat(40), units: { links: live } });
    const serve = (blob: string, commits: unknown[]) => {
      h?.routes.set(`${git}/trees/deploy-state`, () =>
        Response.json({ tree: [{ path: 'history.json', type: 'blob', sha: blob.repeat(40) }] }),
      );
      h?.routes.set(`${git}/blobs/${blob.repeat(40)}`, () => Response.json({ format: 'release-history-v1', commits }));
    };
    serve('a', [commit('1', '2026-09-28T10:00:00Z'), commit('2', '2026-09-27T10:00:00Z')]);
    await h.tick('2026-09-29T10:00:00Z');
    const sources = async () => {
      const answer = await h?.fetch(PATHS.releaseHistory);
      const history = expectWire(ReleaseHistorySchema, (await answer?.text()) ?? '');
      return (JSON.parse(history) as ReleaseHistory).commits.map((each) => each.source[0]);
    };
    // Opening the page reads what the tick has not: the file, once for both questions at a time.
    expect(await Promise.all([sources(), sources()])).toEqual([
      ['1', '2'],
      ['1', '2'],
    ]);
    expect(h.outboundLog.filter((sent) => sent.includes('/git/blobs/'))).toHaveLength(1);
    // A later file replaces the days it changed and drops those it no longer has.
    serve('b', [commit('3', '2026-09-28T11:00:00Z')]);
    await h.tick(new Date(NOW + 30 * 60_000).toISOString());
    await h.tick(new Date(NOW + 60 * 60_000).toISOString());
    expect(await sources()).toEqual(['3']);

    const answer = await h.fetch(PATHS.systemOverview);
    const overview = JSON.parse(expectWire(SystemOverviewSchema, await answer.text())) as SystemOverview;
    expect(overview.entries.length).toBeGreaterThan(5);
    expect(overview.stops.map((stop) => stop.id)).toContain('receive');
    // Another name is not this singleton.
    expect((await h.fetch(`${PATHS.systemOverview}s`)).status).toBe(404);
  });

  it('reads the CI and infrastructure merges one watched path a tick, keeps them for the brief, and reports no item', async () => {
    h = await startFlows({
      queueProbe: true,
      opsAgent: true,
      bindings: {
        CANARY_UTC_HOUR: '23',
        GITHUB_REPOSITORY: REPOSITORY,
        GITHUB_ACTIONS_TOKEN: 'synthetic_token_0123456789',
      },
    });
    const sha = 'c'.repeat(40);
    // One watched path a tick, in CHANGES_PATHS order.
    const ticks = CHANGES_PATHS.map((_, n) =>
      new Date(Date.parse('2026-09-29T10:00:00Z') + n * 30 * 60_000).toISOString(),
    );
    const asked = CHANGES_PATHS.map(({ path }, n) =>
      commitsUrl(REPOSITORY, path, Date.parse(ticks[n] ?? '') - CHANGES_RETENTION_MS),
    );
    for (const sent of asked) h.routes.set(sent, () => Response.json([]));
    h.routes.set(asked[2] ?? '', () =>
      Response.json([
        { sha, commit: { message: 'infra: synthetic (#42)', committer: { date: '2026-09-29T09:10:00Z' } } },
      ]),
    );
    for (const at of ticks) await h.tick(at);
    expect(h.outboundLog.filter((sent) => sent.includes('/commits?'))).toEqual(asked);
    expect(await (await h.queue()).probeDoc('infra_changes')).toMatchObject({
      configured: true,
      consecutive_failures: 0,
      commits: [{ sha, at: Date.parse('2026-09-29T09:10:00Z'), pr: 42, areas: ['infra'] }],
    });
    expect((await items(h)).filter((item) => item.includes('infra'))).toEqual([]);
    // The brief reads the worker's own clock, long after these ticks: its list is connected, but stale, so unavailable
    // (the window and its entries: test/items-brief.test.ts and test/infra-changes.test.ts).
    const brief = await h.ops('OWNER', 'readBrief', { mode: 'full' });
    expect((brief.ok as { infra_changes: unknown }).infra_changes).toEqual({
      status: 'unavailable',
      entries: [],
      omitted: 0,
      truncated: false,
    });
  });
});
