/**
 * ops.catalog.v1 in workerd, with real D1, R2 and the SQLite RouterEngine: backup_now through the Ops service binding
 * as Home calls it, run by RouterEngine's Alarm to its end. The manual copy, its cleanup of the other manual copies,
 * the cleared backup_stale, idempotency and the refusals; a daily job that advances keeps it out, a stalled one lets it
 * run first and continues after it. test/ops-catalog.test.ts covers the ledger's rules in Node. The monthly restore drill
 * the same Alarm runs after a daily copy: a pass into the scratch table made from D1's own schema, and a copy that lost a
 * body reported as restore_drill_failed (test/backup.test.ts covers each finding in Node).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gunzipSync } from 'node:zlib';
import { parseStatus } from '@ziyixi/proto/rpc-status';
import { machineToken, startHarness, origin, present } from './runtime-harness.ts';
import { manualPrefix, newBackup, type BackupComplete } from '../src/backup.ts';

type Harness = Awaited<ReturnType<typeof startHarness>>;
interface Run {
  run_id: string;
  op: string;
  state: string;
  code: string | null;
  started_at: string;
  finished_at: string | null;
  counters: Record<string, number>;
}
interface Status {
  capabilities: string[];
  last_backup_at: string | null;
  signals: { code: string }[];
  counters: Record<string, number>;
}

const gemini = 'gemini-3.5-flash-lite';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const input = (runId: string, fields: Record<string, unknown> = {}) => ({
  run_id: runId,
  op: 'backup_now',
  target: null,
  until: null,
  reason: 'backup_stale',
  via: 'agent',
  ...fields,
});

/** Home's calls through the probe's Ops binding: the HTTP status and the decoded answer. */
async function ops(h: Harness, path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
  const probe = await h.mf.getWorker('router-ops-probe');
  const response = await probe.fetch(
    origin + path,
    body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) },
  );
  return { status: response.status, body: await response.json() };
}
/** An op answer: the run, or the rejection's code. */
interface RunAnswer {
  status: number;
  body: Run & { error?: string };
}
const status = async (h: Harness) => (await ops(h, '/')).body as Status;
const runOp = async (h: Harness, value: unknown) => (await ops(h, '/run-op', value)) as RunAnswer;
const getOpRun = async (h: Harness, runId: unknown) => (await ops(h, '/op-run', { run_id: runId })) as RunAnswer;
async function hook(h: Harness, path: string, body: unknown): Promise<void> {
  const response = await h.mf.dispatchFetch(origin + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(204);
}
async function settled(h: Harness, runId: string): Promise<Run> {
  await expect
    .poll(async () => (await getOpRun(h, runId)).body.state, { timeout: 20000, interval: 200 })
    .toMatch(/^(succeeded|failed)$/);
  return (await getOpRun(h, runId)).body;
}
async function keys(h: Harness, prefix: string): Promise<string[]> {
  return (await h.backups.list({ prefix })).objects.map((object) => object.key).sort();
}

describe('backup_now through the Ops binding, run by the RouterEngine Alarm', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => {
    await h.dispose();
  });

  it('copies the request log under manual/, clears backup_stale and keeps only the newest manual copy', async () => {
    const answer = await h.models.generate({ model: gemini, input: 'Synthetic manual backup input' });
    // An older manual copy, and a daily one that the cleanup never touches.
    for (const key of [
      'manual/2026-01-02T030405Z/complete.json',
      'manual/2026-01-02T030405Z/requests/00000.ndjson.gz',
      'daily/2026-01-02/complete.json',
    ])
      await h.backups.put(key, '{}');
    await hook(h, '/__test/set-backup-time', { time: Date.now() - 27 * HOUR });
    const before = await status(h);
    expect(before.capabilities).toEqual(['op_catalog']);
    expect(before).toMatchObject({ health: 'degraded', modes: { maintenance: false } });
    expect(before.signals.map((signal) => signal.code)).not.toContain('maintenance_mode');
    expect(before.signals.map((signal) => signal.code)).toContain('backup_stale');

    const runId = 'op-2026-10-14-1d2e3f40';
    const queued = await runOp(h, input(runId));
    expect(queued.status).toBe(200);
    expect(queued.body).toMatchObject({
      run_id: runId,
      op: 'backup_now',
      state: 'queued',
      code: null,
      finished_at: null,
      counters: {},
    });
    const done = await settled(h, runId);
    expect(done).toMatchObject({ state: 'succeeded', code: null, counters: { requests: 1, bodies: 1 } });
    expect(done.counters.body_bytes).toBeGreaterThan(0);
    expect(Object.keys(done.counters)).toEqual(['requests', 'bodies', 'body_bytes']);

    const prefix = manualPrefix(Date.parse(done.started_at));
    const marker = await h.backups.get(`${prefix}complete.json`);
    expect((await marker?.json()) as BackupComplete).toMatchObject({ requests: 1, bodies: 1, page_count: 1 });
    const page = await h.backups.get(`${prefix}requests/00000.ndjson.gz`);
    expect(new TextDecoder().decode(gunzipSync(new Uint8Array(await present(page).arrayBuffer())))).toContain(
      answer.name.slice(9),
    );
    const copy = await h.backups.get(`${prefix}bodies/requests/console/${answer.name.slice(9)}.json`);
    expect(await present(copy).text()).toContain('Synthetic manual backup input');
    // The cleanup runs after the run ended: the older manual copy goes, the daily ones stay.
    await expect
      .poll(async () => (await keys(h, 'manual/')).every((key) => key.startsWith(prefix)), {
        timeout: 10000,
        interval: 200,
      })
      .toBe(true);
    expect(await keys(h, 'daily/2026-01-02/')).toEqual(['daily/2026-01-02/complete.json']);
    expect(await keys(h, `daily/${new Date().toISOString().slice(0, 10)}/`), 'no daily copy was started').toEqual([]);

    // The manual copy is the last complete backup Ops reports.
    const after = await status(h);
    expect(after.signals.map((signal) => signal.code)).not.toContain('backup_stale');
    expect(Date.parse(present(after.last_backup_at))).toBe(Date.parse(present(done.finished_at)));

    // Idempotent per run_id; another input is refused and leaves the run as it was.
    expect((await runOp(h, input(runId))).body).toEqual(done);
    const reused = (await runOp(h, input(runId, { via: 'owner_home' }))).body;
    expect([reused.state, reused.code]).toEqual(['refused', 'run_id_reused']);
    expect((await getOpRun(h, runId)).body).toEqual(done);
    // Once a UTC day; past midnight the copy just made is still recent.
    const next = (await runOp(h, input('op-2026-10-14-1d2e3f41'))).body;
    expect([next.state, next.code]).toEqual([
      'refused',
      next.started_at.slice(0, 10) === done.started_at.slice(0, 10) ? 'daily_cap' : 'recent_backup',
    ]);

    expect(await getOpRun(h, 'op-2026-10-14-00000000')).toEqual({ status: 400, body: { error: 'not_found' } });
    expect(await getOpRun(h, 'Not a run')).toEqual({ status: 400, body: { error: 'invalid_input' } });
    expect(await runOp(h, input('op-2026-10-14-1d2e3f42', { reason: 'Free text' }))).toEqual({
      status: 400,
      body: { error: 'invalid_input' },
    });
    expect(JSON.stringify([done, after])).not.toContain('Synthetic manual backup input');
  }, 45000);
});

describe('backup_now beside the daily job', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => {
    await h.dispose();
  });

  it('is refused after a recent backup and while a daily job advances; a stalled one lets it run first and continues after it', async () => {
    await hook(h, '/__test/set-backup-time', { time: Date.now() - HOUR });
    const recent = (await runOp(h, input('op-2026-10-14-2a3b4c50'))).body;
    expect([recent.state, recent.code]).toEqual(['refused', 'recent_backup']);

    await hook(h, '/__test/set-backup-time', { time: Date.now() - 27 * HOUR });
    const yesterday = Date.now() - DAY;
    await hook(h, '/__test/set-daily-cursor', { started: yesterday, stepped: Date.now() - 1000 });
    const busy = (await runOp(h, input('op-2026-10-14-2a3b4c51'))).body;
    expect([busy.state, busy.code]).toEqual(['refused', 'busy']);

    // The daily job's Alarm retries ended a while ago: the manual copy runs first, then the daily job continues.
    await hook(h, '/__test/set-daily-cursor', { started: yesterday, stepped: Date.now() - 16 * MINUTE });
    const runId = 'op-2026-10-14-2a3b4c52';
    expect((await runOp(h, input(runId))).body.state).toBe('queued');
    const done = await settled(h, runId);
    expect(done).toMatchObject({ state: 'succeeded', counters: { requests: 0, bodies: 0, body_bytes: 0 } });
    const daily = newBackup(yesterday).prefix;
    await expect
      .poll(
        async () => {
          const marker = await h.backups.get(`${daily}complete.json`);
          return marker ? ((await marker.json()) as BackupComplete) : null;
        },
        { timeout: 15000, interval: 200 },
      )
      .toMatchObject({ requests: 0, bodies: 0 });
    const marker = (await present(await h.backups.get(`${daily}complete.json`)).json()) as BackupComplete;
    expect(marker.started_ms, 'the daily job kept its own start').toBe(yesterday);
    expect(marker.completed_ms).toBeGreaterThanOrEqual(Date.parse(present(done.finished_at)));
    expect(await keys(h, manualPrefix(Date.parse(done.started_at)))).toContain(
      `${manualPrefix(Date.parse(done.started_at))}complete.json`,
    );
  }, 45000);
});

it('is refused in maintenance, where a restore runs, and the refusal is read back', async () => {
  const h = await startHarness({ maintenance: true });
  try {
    await hook(h, '/__test/set-backup-time', { time: Date.now() - 27 * HOUR });
    const observed = await status(h);
    expect(observed).toMatchObject({ health: 'down', modes: { maintenance: true } });
    expect(observed.signals[0]).toEqual({ code: 'maintenance_mode', severity: 'critical', metrics: {} });
    expect(observed.signals.map((signal) => signal.code)).toContain('backup_stale');
    const refused = (await runOp(h, input('op-2026-10-14-3b4c5d60'))).body;
    expect([refused.state, refused.code]).toEqual(['refused', 'maintenance']);
    expect((await getOpRun(h, 'op-2026-10-14-3b4c5d60')).body).toEqual(refused);
    expect(await keys(h, 'manual/')).toEqual([]);
  } finally {
    await h.dispose();
  }
}, 30000);

describe('pause_background_callers through the Ops binding', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => {
    await h.dispose();
  });
  const generate = '/api/model/v1/generations:generate';
  const pause = (runId: string, until: number) => ({
    run_id: runId,
    op: 'pause_background_callers',
    target: null,
    until: new Date(until).toISOString(),
    reason: 'model_spend_high',
    via: 'owner_home',
  });
  const reason = async (response: { status: number; json(): Promise<unknown> }) =>
    parseStatus(response.status, await response.json())?.reason;

  it("refuses the background callers new calls until its end, the owner's console goes on, and an until at or before now ends it", async () => {
    const held = await runOp(h, pause('op-2026-11-28-0000c001', Date.now() + 2 * HOUR));
    expect([held.body.state, held.body.code, held.body.counters]).toEqual(['succeeded', null, {}]);
    const paused = (await ops(h, '/')).body as {
      health: string;
      signals: { code: string; severity: string; metrics: Record<string, number> }[];
    };
    const signal = paused.signals.find((item) => item.code === 'op_paused');
    expect(signal?.severity).toBe('info');
    expect(signal?.metrics.seconds_left).toBeGreaterThan(7000);
    expect(paused.health, 'an info signal never degrades').toBe('ok');

    for (const app of ['todofy', 'mailsort']) {
      const response = await h.caller(app, generate, { model: gemini, input: 'Synthetic paused input' });
      expect(response.status, app).toBe(503);
      expect(Number(response.headers.get('retry-after')), app).toBeGreaterThan(7000);
      expect(await reason(response), app).toBe('MODEL_MAINTENANCE');
    }
    // The private callers' stateless route reads the pause from the engine, at most once a minute per isolate.
    for (const app of ['private-app', 'private-jobs']) {
      const privateCall = await h.caller(app, generate, { model: 'claude-haiku-5-5', input: 'Synthetic paused input' });
      expect([privateCall.status, await reason(privateCall)], app).toEqual([503, 'MODEL_MAINTENANCE']);
    }
    const newsletter = await h.mf.dispatchFetch(origin + generate, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${machineToken}` },
      body: JSON.stringify({ model: 'gpt-5.3-codex', input: 'Synthetic paused input' }),
    });
    expect([newsletter.status, await reason(newsletter)]).toEqual([503, 'MODEL_MAINTENANCE']);
    // Awaiting a submitted batch turn finishes work already under way, so the pause lets it through.
    const awaited = await h.mf.dispatchFetch(`${origin}/api/model/v1/conversations/${crypto.randomUUID()}:awaitTurn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${machineToken}` },
      body: '{}',
    });
    expect(await reason(awaited)).toBe('CONVERSATION_CLOSED');
    // The owner's console is interactive: it goes on.
    expect((await h.models.generate({ model: gemini, input: 'Synthetic owner input' })).output).toBeTruthy();

    const end = await runOp(h, pause('op-2026-11-28-0000c002', Date.now() - 1000));
    expect([end.body.state, end.body.counters]).toEqual(['succeeded', { ended: 1 }]);
    expect((await status(h)).signals.map((item) => item.code)).not.toContain('op_paused');
    const again = await h.caller('todofy', generate, { model: gemini, input: 'Synthetic resumed input' });
    expect(again.status).toBe(200);
    const tooFar = await runOp(h, pause('op-2026-11-28-0000c003', Date.now() + 25 * HOUR));
    expect([tooFar.body.state, tooFar.body.code]).toEqual(['refused', 'until_too_far']);
  });
});

describe('the restore drill after a daily copy', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => {
    await h.dispose();
  });

  it('restores the newest daily copy into a scratch table and passes, then reports a copy that lost a body', async () => {
    const answer = await h.models.generate({ model: gemini, input: 'Synthetic drill input' });
    // The daily cron starts the day's copy and arms the drill, which runs once the copy and its prune are done.
    await hook(h, '/__test/cleanup', {});
    await expect
      .poll(async () => (await status(h)).counters.restore_drill_age_hours, { timeout: 20000, interval: 200 })
      .toBe(0);
    const passed = await status(h);
    expect(passed.signals.map((signal) => signal.code)).not.toContain('restore_drill_failed');
    expect(passed.signals.map((signal) => signal.code)).not.toContain('restore_drill_stale');

    const prefix = newBackup(Date.now()).prefix;
    const body = `${prefix}bodies/requests/console/${answer.name.slice(9)}.json`;
    expect(await h.backups.head(body)).not.toBeNull();
    await h.backups.delete(body);
    await hook(h, '/__test/drill-due', {});
    await expect
      .poll(async () => (await status(h)).signals.map((signal) => signal.code), { timeout: 20000, interval: 200 })
      .toContain('restore_drill_failed');
    expect(JSON.stringify(await status(h))).not.toContain('Synthetic drill input');
  }, 45000);
});
