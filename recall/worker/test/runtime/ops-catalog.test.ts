// ops.catalog.v1 in workerd (src/ops-catalog.ts, contracts/ops-v1 IMPLEMENTATION.md 3e): archive_sync_now through the
// real Ops entrypoint (a service binding, as Home calls it), RecallState's alarm passes and a fake Dropbox
// (fake-dropbox.ts). Strict inputs and not_found; the capability; the refusals (not connected, nothing to write, the
// daily limit, a backlog the archive is writing); a run that begins with the next pass and succeeds once it wrote
// everything; one that skips recall's own backoff; one that fails with the pass's code while the archive goes on by
// itself; one that waits for Dropbox's Retry-After; a run over several passes; and the rows its calls read and write.
// runOp does not wait for a running pass: the outbound hook holds the fake Dropbox's upload while a test calls it, so a
// run accepted while a pass after a failure is in flight begins a second after that pass (not at its next alarm), and
// one asked for while a healthy pass writes is refused `busy`. Every day here is a UTC day of the object's own clock,
// except in the last block: there real alarms on the real clock show that runOp itself brings the alarm forward, which
// the manual alarms of the other tests never arm.
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WAKE_MS } from '../../src/limits.ts';
import { batch, uuid, visit } from './data.ts';
import { FakeDropbox } from './fake-dropbox.ts';
import { DAY, HOUR, MINUTE, op, SECOND, sha256, startHarness, type Harness } from './harness.ts';

const at = (iso: string) => Date.parse(iso);
const runId = (n: number) => `op-2026-10-12-${String(n).padStart(8, '0')}`;
const input = (id: string, fields: Record<string, unknown> = {}) => ({ run_id: id, op: 'archive_sync_now', target: null, until: null, reason: 'archive_behind', via: 'agent', ...fields });
const DEVICE = ['5d0c3b52-8a5e-4f8e-9b8e-2d7c1a6f4e10', 'MacBook · 工作'] as const;

/** Connects through the owner API and the callback, as the browser does. */
async function connect(h: Harness, dropbox: FakeDropbox): Promise<void> {
  const { authorizeUrl } = await h.api.connectDropboxBackup({ name: 'dropboxBackup', appKey: dropbox.appKey, requestId: op() });
  const answer = await h.fetch(`/api/dropbox/callback${dropbox.approve(authorizeUrl).query}`);
  expect(answer.headers.get('location')).toBe('/settings?dropbox=connected');
}

const uploads = (dropbox: FakeDropbox) => dropbox.callsTo('/2/files/upload').length;

describe('archive_sync_now through the Ops entrypoint', () => {
  const dropbox = new FakeDropbox();
  let h: Harness;
  const t = at('2026-10-12T08:00:00Z');
  /** Runs before each outbound request reaches the fake Dropbox: holdUpload sets it. */
  let gate: ((request: Request) => Promise<void>) | null = null;
  beforeAll(async () => {
    h = await startHarness({
      outbound: async (request) => {
        await gate?.(request);
        return dropbox.handle(request);
      },
    });
    await h.clock(t);
  });
  afterAll(async () => {
    await h.dispose();
  });

  /** One new visit committed at `now` (a change waiting for the archive). */
  async function change(now: number): Promise<void> {
    await h.clock(now);
    const id = uuid(Math.floor(now / 1000) % 100_000);
    expect((await h.upload(batch([await visit({ id, url: `https://example.com/${id}`, spans: [[now - 2 * MINUTE, now - MINUTE]] })], { sentMs: now }))).status).toBe(200);
  }

  /**
   * Holds the next /2/files/upload until `release()`. `entered(pass)` resolves once the pass waits on it, and fails the
   * test when the pass ends without one.
   */
  function holdUpload(): { entered: (pass: Promise<unknown>) => Promise<void>; release: () => void } {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let enter = (): void => undefined;
    const waiting = new Promise<void>((resolve) => {
      enter = resolve;
    });
    gate = async (request) => {
      if (new URL(request.url).pathname !== '/2/files/upload') return;
      gate = null;
      enter();
      await held;
    };
    const entered = (pass: Promise<unknown>) =>
      Promise.race([
        waiting,
        pass.then(() => {
          throw new Error('the pass ended without an upload');
        }),
      ]);
    return { entered, release };
  }

  it('reports op_catalog, reads its input strictly and refuses while Dropbox is not connected', async () => {
    expect((await h.opsStatus())['capabilities']).toEqual(['op_catalog']);
    await expect(h.opsRunOp(input(runId(1), { via: 'someone' }))).rejects.toThrow('invalid_input');
    await expect(h.opsRunOp({ ...input(runId(1)), extra: 1 })).rejects.toThrow('invalid_input');
    await expect(h.opsGetOpRun('short')).rejects.toThrow('invalid_input');
    await expect(h.opsGetOpRun(runId(1))).rejects.toThrow('not_found');
    const refused = await h.opsRunOp(input(runId(1)));
    expect(refused).toEqual({ run_id: runId(1), op: 'archive_sync_now', state: 'refused', code: 'archive_not_connected', started_at: new Date(t).toISOString(), finished_at: new Date(t).toISOString(), effect_until: null, counters: {} });
    expect(await h.opsGetOpRun(runId(1))).toEqual(refused);
    expect((await h.opsRunOp(input(runId(2), { op: 'pause_capture' })))['code'], 'pause_capture is no operation of this app').toBe('unknown_op');
  });

  it('refuses up_to_date once the archive holds every change', async () => {
    await connect(h, dropbox);
    expect(await h.step(t)).toMatchObject({ archive: 'done' });
    expect(await h.opsRunOp(input(runId(3)))).toMatchObject({ state: 'refused', code: 'up_to_date' });
  });

  it('syncs a waiting change with the next pass, at most once a UTC day, with a few rows', async () => {
    await change(t + HOUR);
    await h.rows();
    const queued = await h.opsRunOp(input(runId(4)));
    const rows = await h.rows();
    expect(queued).toMatchObject({ state: 'queued', code: null, finished_at: null, counters: {} });
    // Its row and three index entries, and the day's usage; a few meta rows and indexed ledger reads.
    expect(rows.written, 'an accepted run').toBeLessThanOrEqual(8);
    expect(rows.read, 'an accepted run').toBeLessThanOrEqual(25);
    expect(await h.opsRunOp(input(runId(4))), 'the same run').toEqual(queued);
    expect(await h.opsGetOpRun(runId(4))).toEqual(queued);
    await h.rows();
    expect(await h.opsGetOpRun(runId(4))).toEqual(queued);
    expect((await h.rows()).read, 'getOpRun reads its row').toBeLessThanOrEqual(4);
    const before = uploads(dropbox);
    expect(await h.step(t + HOUR + SECOND)).toMatchObject({ archive: 'done' });
    expect(uploads(dropbox)).toBeGreaterThan(before);
    expect(await h.opsGetOpRun(runId(4))).toEqual({ ...queued, state: 'succeeded', finished_at: new Date(t + HOUR + SECOND).toISOString(), counters: { passes: 1 } });
    expect((await h.api.getServiceStatus({ name: 'serviceStatus' })).dropboxBackup).toMatchObject({ errorCode: '', pendingCount: 0 });
    await change(t + 2 * HOUR);
    expect(await h.opsRunOp(input(runId(5)))).toMatchObject({ state: 'refused', code: 'daily_cap' });
  });

  it("skips recall's own backoff after failures, and goes on with the archive's backoff counting", async () => {
    const day = t + DAY;
    await change(day);
    dropbox.failNext('/2/files/upload', () => new Response('', { status: 503 }));
    expect(await h.step(day + MINUTE)).toMatchObject({ archive: 'retry', next: day + 2 * MINUTE });
    dropbox.failNext('/2/files/upload', () => new Response('', { status: 503 }));
    expect(await h.step(day + 2 * MINUTE)).toMatchObject({ archive: 'retry', next: day + 4 * MINUTE });
    // Without a run the archive waits for its backoff; the run's pass tries at once.
    expect(await h.step(day + 3 * MINUTE)).toMatchObject({ archive: 'retry', next: day + 4 * MINUTE });
    await h.clock(day + 3 * MINUTE);
    expect(await h.opsRunOp(input(runId(6)))).toMatchObject({ state: 'queued' });
    const before = uploads(dropbox);
    expect(await h.step(day + 3 * MINUTE + SECOND)).toMatchObject({ archive: 'done' });
    expect(uploads(dropbox)).toBeGreaterThan(before);
    expect(await h.opsGetOpRun(runId(6))).toMatchObject({ state: 'succeeded', counters: { passes: 1 } });
  });

  it("fails with the code its pass recorded, and the archive goes on retrying by itself", async () => {
    const day = t + 2 * DAY;
    await change(day);
    expect(await h.opsRunOp(input(runId(7)))).toMatchObject({ state: 'queued' });
    dropbox.failNext('/2/files/upload', () => new Response(JSON.stringify({ error_summary: 'path/insufficient_space/..' }), { status: 409, headers: { 'content-type': 'application/json' } }));
    expect(await h.step(day + MINUTE)).toMatchObject({ archive: 'retry' });
    const failed = await h.opsGetOpRun(runId(7));
    expect(failed).toMatchObject({ state: 'failed', code: 'dropbox_full', finished_at: new Date(day + MINUTE).toISOString(), counters: { passes: 1 } });
    expect(await h.step(day + 2 * MINUTE)).toMatchObject({ archive: 'done' });
    expect(await h.opsGetOpRun(runId(7)), 'a finished run stays as it ended').toEqual(failed);
  });

  it('keeps a wait Dropbox asked for: queued until it ends, with no call before', async () => {
    const day = t + 3 * DAY;
    await change(day);
    dropbox.failNext('/2/files/upload', () => new Response(JSON.stringify({ error_summary: 'too_many_requests/' }), { status: 429, headers: { 'retry-after': '120', 'content-type': 'application/json' } }));
    expect(await h.step(day + MINUTE)).toMatchObject({ archive: 'retry', next: day + MINUTE + 120 * SECOND });
    await h.clock(day + 2 * MINUTE);
    expect(await h.opsRunOp(input(runId(8)))).toMatchObject({ state: 'queued' });
    const calls = dropbox.calls.length;
    expect(await h.step(day + 2 * MINUTE + SECOND), 'no alarm sooner than Dropbox asked').toMatchObject({ archive: 'retry', next: day + MINUTE + 120 * SECOND });
    expect(dropbox.calls.length).toBe(calls);
    expect(await h.opsGetOpRun(runId(8))).toMatchObject({ state: 'queued' });
    expect(await h.step(day + MINUTE + 121 * SECOND)).toMatchObject({ archive: 'done' });
    expect(await h.opsGetOpRun(runId(8))).toMatchObject({ state: 'succeeded', counters: { passes: 1 } });
  });

  it('refuses busy while the archive writes a backlog, and follows a run over several passes', async () => {
    const day = t + 4 * DAY;
    await h.clock(day);
    // A backlog: 40 texts with their blobs in R2, on as many days, more than one pass may write.
    const head = (await h.sql<{ value: string }>(`SELECT value FROM meta WHERE key = 'seq'`))[0]?.value ?? '0';
    const bucket = await h.r2();
    await h.sql(`INSERT INTO pages (id, url, host_key, first_visit_ms, last_visit_ms) VALUES (?, 'https://example.com/backlog', 'com.example.', 0, 0)`, 'b'.repeat(32));
    const rowid = (await h.sql<{ rowid: number }>(`SELECT rowid FROM pages WHERE id = ?`, 'b'.repeat(32)))[0]?.rowid ?? 0;
    for (let i = 0; i < 40; i++) {
      const bytes = gzipSync(`合成正文 ${String(i)}`);
      const path = `2026/09/${uuid(i + 1, 3)}.txt.gz`;
      await bucket.put(`blobs/${path}`, bytes);
      await h.sql(
        `INSERT INTO documents (id, seq, seq_ms, page_rowid, visit, device_id, device_label, capture_ms, url, title, description, blob_path, sha256, stored_bytes, text_bytes, text_sha256)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'https://example.com/backlog', 'B', '', ?, ?, ?, 20, 'unused')`,
        uuid(i + 1, 3), Number(head) + i + 1, day - (i + 1) * DAY, rowid, uuid(i + 1, 4), ...DEVICE, day - (i + 1) * DAY, path, sha256(bytes), bytes.byteLength,
      );
    }
    await h.sql(`UPDATE meta SET value = ? WHERE key = 'seq'`, String(Number(head) + 40));
    expect(await h.step(day + MINUTE)).toMatchObject({ archive: 'more' });
    expect(await h.opsRunOp(input(runId(9)))).toMatchObject({ state: 'refused', code: 'busy' });
    // The archive fails: no backlog runs by itself any more, so a run may start, and follows the passes it takes.
    dropbox.failNext('/2/files/upload', () => new Response('', { status: 503 }));
    expect(await h.step(day + 2 * MINUTE)).toMatchObject({ archive: 'retry' });
    expect(await h.opsRunOp(input(runId(10)))).toMatchObject({ state: 'queued' });
    let passes = 0;
    let result;
    do {
      result = await h.step(day + (3 + passes) * MINUTE);
      passes += 1;
      if (result.archive === 'more') expect(await h.opsGetOpRun(runId(10))).toMatchObject({ state: 'running', finished_at: null });
    } while (result.archive === 'more' && passes < 20);
    expect(result.archive).toBe('done');
    expect(passes).toBeGreaterThan(1);
    expect(await h.opsGetOpRun(runId(10))).toMatchObject({ state: 'succeeded', counters: { passes } });
    expect((await h.api.getServiceStatus({ name: 'serviceStatus' })).dropboxBackup).toMatchObject({ errorCode: '', pendingCount: 0 });
  });

  it('begins a run accepted while a pass after a failure waits on Dropbox a second after that pass', async () => {
    const day = t + 5 * DAY;
    await change(day);
    dropbox.failNext('/2/files/upload', () => new Response('', { status: 503 }));
    expect(await h.step(day + MINUTE)).toMatchObject({ archive: 'retry', next: day + 2 * MINUTE });
    // The retry pass waits on its first upload. Its failure is still recorded, so no backlog refuses the run.
    const retry = day + 2 * MINUTE;
    const { entered, release } = holdUpload();
    const pass = h.step(retry);
    await entered(pass);
    expect(await h.opsRunOp(input(runId(11)))).toMatchObject({ state: 'queued', started_at: new Date(retry).toISOString() });
    release();
    // That pass wrote every change, but the run waits for a pass of its own: the next alarm comes WAKE_MS later.
    expect(await pass).toMatchObject({ archive: 'done', next: retry + WAKE_MS });
    expect(await h.opsGetOpRun(runId(11)), 'a pass that began before it settles nothing').toMatchObject({ state: 'queued' });
    expect(await h.step(retry + WAKE_MS)).toMatchObject({ archive: 'done' });
    expect(await h.opsGetOpRun(runId(11))).toMatchObject({ state: 'succeeded', finished_at: new Date(retry + WAKE_MS).toISOString(), counters: { passes: 1 } });
  });

  it('refuses busy while a healthy pass writes, and brings no alarm forward', async () => {
    const day = t + 6 * DAY;
    await change(day);
    const { entered, release } = holdUpload();
    const pass = h.step(day + MINUTE);
    await entered(pass);
    // The pass committed its scan before the upload: the archive is writing what waits.
    expect(await h.opsRunOp(input(runId(12)))).toMatchObject({ state: 'refused', code: 'busy' });
    release();
    const result = await pass;
    expect(result.archive).toBe('done');
    expect(result.next).toBeGreaterThan(day + MINUTE + WAKE_MS);
    expect(await h.opsRunOp(input(runId(12))), 'the same run').toMatchObject({ state: 'refused', code: 'busy' });
    expect(await h.opsRunOp(input(runId(13)))).toMatchObject({ state: 'refused', code: 'up_to_date' });
  });
});
/** Reads `read` every 100 ms until `done` holds, and fails after `timeoutMs`. */
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** One new visit on the real clock: a change waiting for the archive. */
async function liveChange(h: Harness): Promise<void> {
  const now = Date.now();
  const id = crypto.randomUUID();
  expect((await h.upload(batch([await visit({ id, url: `https://example.com/${id}`, spans: [[now - 2 * MINUTE, now - MINUTE]] })], { sentMs: now }))).status).toBe(200);
}

describe('archive_sync_now with real alarms', () => {
  /** How long a run's pass may take to come: far less than the hour the archive's own pass waits after a change. */
  const SOON_MS = 20 * SECOND;

  it('an accepted run brings the alarm forward and its pass settles it at once; a refused one brings nothing forward', async () => {
    const dropbox = new FakeDropbox();
    const h = await startHarness({ bindings: { DEV_MANUAL_ALARMS: 'false' }, outbound: (request) => dropbox.handle(request) });
    try {
      // The connection's first pass comes a second later, writes state.json and arms the daily run.
      await connect(h, dropbox);
      const armed = await until(() => h.alarmAt(), (alarm) => alarm !== null && alarm > Date.now() + SOON_MS);
      expect((await h.api.getServiceStatus({ name: 'serviceStatus' })).dropboxBackup).toMatchObject({ errorCode: '', pendingCount: 0 });
      expect(await h.opsRunOp(input(runId(21)))).toMatchObject({ state: 'refused', code: 'up_to_date' });
      expect(await h.alarmAt(), 'a refused run').toBe(armed);
      // A change: the archive's own pass would come within the hour.
      await liveChange(h);
      expect(((await h.alarmAt()) ?? 0) - Date.now()).toBeGreaterThan(2 * SOON_MS);
      const asked = Date.now();
      expect(await h.opsRunOp(input(runId(22)))).toMatchObject({ state: 'queued' });
      const run = await until(() => h.opsGetOpRun(runId(22)), (answer) => answer['state'] !== 'queued' && answer['state'] !== 'running', SOON_MS);
      expect(run).toMatchObject({ state: 'succeeded', counters: { passes: 1 } });
      expect(Date.parse(String(run['finished_at'])) - asked, 'its pass came at once').toBeLessThan(SOON_MS);
      expect((await h.api.getServiceStatus({ name: 'serviceStatus' })).dropboxBackup).toMatchObject({ errorCode: '', pendingCount: 0 });
      // The day's run is spent: the next one is refused and the alarm stays at the archive's own hourly pass.
      await liveChange(h);
      const hourly = await h.alarmAt();
      expect(await h.opsRunOp(input(runId(23)))).toMatchObject({ state: 'refused', code: 'daily_cap' });
      expect(await h.alarmAt(), 'a refused run').toBe(hourly);
    } finally {
      await h.dispose();
    }
  });

  it('a run accepted while Dropbox asked to wait leaves the alarm at the end of the wait', async () => {
    const dropbox = new FakeDropbox();
    const h = await startHarness({ bindings: { DEV_MANUAL_ALARMS: 'false' }, outbound: (request) => dropbox.handle(request) });
    const passes = () => h.logs.filter((line) => line.includes('"event":"alarm"')).length;
    try {
      // A change before the connection, whose first pass Dropbox asks to wait two minutes.
      await liveChange(h);
      dropbox.failNext('/2/files/upload', () => new Response(JSON.stringify({ error_summary: 'too_many_requests/' }), { status: 429, headers: { 'retry-after': '120', 'content-type': 'application/json' } }));
      await connect(h, dropbox);
      // The pass armed the alarm for the end of that wait (a status read during the pass may arm the daily run first).
      const { alarm: wait } = await until(
        async () => ({ code: (await h.api.getServiceStatus({ name: 'serviceStatus' })).dropboxBackup?.errorCode, alarm: await h.alarmAt() }),
        ({ code, alarm }) => code === 'dropbox_rate_limited' && alarm !== null && alarm > Date.now() + MINUTE && alarm <= Date.now() + 120 * SECOND,
      );
      const seen = passes();
      expect(await h.opsRunOp(input(runId(24)))).toMatchObject({ state: 'queued' });
      expect(await h.alarmAt()).toBe(wait);
      expect(await h.opsRunOp(input(runId(24))), 'the same run, asked again').toMatchObject({ state: 'queued' });
      expect(await h.alarmAt()).toBe(wait);
      await new Promise((resolve) => setTimeout(resolve, 3 * WAKE_MS));
      expect(passes(), 'no pass before the wait ends').toBe(seen);
      expect(await h.opsGetOpRun(runId(24))).toMatchObject({ state: 'queued' });
    } finally {
      await h.dispose();
    }
  });
});
