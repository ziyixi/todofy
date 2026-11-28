// ops.catalog.v1 in workerd (src/ops-catalog.ts, contracts/ops-v1 IMPLEMENTATION.md 3e): archive_sync_now through the
// real Ops entrypoint (a service binding, as Home calls it), RecallState's alarm passes and a fake Dropbox
// (fake-dropbox.ts). Strict inputs and not_found; the capability; the refusals (not connected, nothing to write, the
// daily limit, a backlog the archive is writing); a run that begins with the next pass and succeeds once it wrote
// everything; one that skips recall's own backoff; one that fails with the pass's code while the archive goes on by
// itself; one that waits for Dropbox's Retry-After; a run over several passes; and the rows its calls read and write.
// Every day here is a UTC day of the object's own clock.
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
  beforeAll(async () => {
    h = await startHarness({ outbound: (request) => dropbox.handle(request) });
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
});
