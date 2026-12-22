/**
 * docs/backup.md rehearsed on the real Worker in workerd: a store filled through MCP gets its first backup from Home's
 * status once the bucket is bound; tools/backup-restore.ts downloads and verifies it with wrangler and uploads it into
 * a new environment's bucket; there the owner's call restores it into the new, empty store, which refuses MCP and
 * reports maintenance until it is done, then serves the same Work, re-baselines its business source without replaying
 * it, replays the Watch feed from its restored cursor and backs itself up. Synthetic sources and receivers only.
 */
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Miniflare } from 'miniflare';
import { Webhook } from 'standardwebhooks';
import { afterEach, expect, it } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { toWire } from '@ziyixi/proto/wire-json';
import { TaskSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import {
  ListChangesResponseSchema,
  TaskChangeSchema,
  type TaskChange,
} from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { loadBucket, saveBucket, wranglerThroughFiles } from '../../../../tools/worker-test/wrangler-files.mts';
import { WORK_SEQ_GAP } from '../../src/restore.ts';
import { call, cleanUp, mcp, opsStatus, startWorker, stop, temporary, tool } from './harness.ts';

const TOOL = join(import.meta.dirname, '../../../tools/backup-restore.ts');
const WRANGLER = process.env.BAZEL_WRANGLER
  ? resolve(process.env.TEST_SRCDIR ?? '', process.env.TEST_WORKSPACE ?? '', process.env.BAZEL_WRANGLER)
  : join(import.meta.dirname, '../../node_modules/.bin/wrangler');
const BUCKET = 'personal-mcp-backups';
const secret = `whsec_${btoa('s'.repeat(32))}`;
const callback = { mode: 'webhook', url: 'https://receiver.example.org/callback', secret };
afterEach(cleanUp);

/** Tasks and Watch as their private bindings answer, with heads the test moves; Home quiet. */
function sources() {
  let taskHead = 10;
  const changes: TaskChange[] = [];
  let watchHead = 40;
  const watchEvents: { sequence: number; watch: string }[] = [];
  const reads = { taskBaselines: 0, taskCursors: [] as string[], watchBaselines: 0, watchCursors: [] as string[] };
  return {
    reads,
    advanceTasks() {
      const task = create(TaskSchema, { name: 'tasks/external', id: 'external', etag: '2' });
      changes.push(create(TaskChangeSchema, { cursor: String(++taskHead), name: task.name, task }));
    },
    advanceWatch(watch: string) {
      watchEvents.push({ sequence: ++watchHead, watch });
    },
    tasks: async (request: Request) => {
      const url = new URL(request.url);
      if (request.method === 'POST') {
        const id = url.searchParams.get('task_id') ?? '';
        const body = await request.json<Record<string, unknown>>();
        return Response.json({
          name: `tasks/${id}`,
          id,
          etag: '1',
          title: body.title,
          ...(body.parent_id ? { kind: 'step', parent_id: body.parent_id } : {}),
        });
      }
      expect(url.pathname).toBe('/api/tasks/v1/changes');
      if (url.searchParams.get('baseline') === 'true') {
        reads.taskBaselines++;
        return Response.json(
          toWire(ListChangesResponseSchema, create(ListChangesResponseSchema, { nextPageToken: String(taskHead) })),
        );
      }
      const cursor = url.searchParams.get('page_token') ?? '';
      reads.taskCursors.push(cursor);
      return Response.json(
        toWire(
          ListChangesResponseSchema,
          create(ListChangesResponseSchema, {
            nextPageToken: String(taskHead),
            changes: changes.filter((change) => Number(change.cursor) > Number(cursor)),
          }),
        ),
      );
    },
    watch: (request: Request) => {
      const url = new URL(request.url);
      expect(url.pathname).toBe('/api/v1/watchEvents:poll');
      if (url.searchParams.get('baseline') === 'true') {
        reads.watchBaselines++;
        return Response.json({ cursor: String(watchHead) });
      }
      const cursor = Number(url.searchParams.get('cursor'));
      reads.watchCursors.push(String(cursor));
      const events = watchEvents
        .filter((event) => event.sequence > cursor)
        .map((event) => ({
          sequence: String(event.sequence),
          kind: 'evidence_changed',
          watch: event.watch,
          before_snapshot: `${event.watch}/snapshots/${String(event.sequence - 1).padStart(16, '0')}`,
          after_snapshot: `${event.watch}/snapshots/${String(event.sequence).padStart(16, '0')}`,
          create_time: '2026-10-27T12:00:00Z',
        }));
      return Response.json({ cursor: String(watchHead), events });
    },
  };
}
type Sources = ReturnType<typeof sources>;

function start(root: string, received: unknown[], fixture: Sources, backups: boolean) {
  return startWorker({
    // wrangler's own layout, so `--local --persist-to <root>` reads and writes the same bucket.
    persist: join(root, 'v3'),
    backups,
    services: { TASKS: fixture.tasks, WATCH: fixture.watch },
    bindings: { DEV_AUTH_BYPASS: 'true' },
    outbound: async (request) => {
      const body = await request.text();
      const verified = new Webhook(secret).verify(body, Object.fromEntries(request.headers)) as Record<string, unknown>;
      if (verified.type === 'verification') return Response.json({ challenge: verified.challenge });
      received.push(verified);
      return new Response(null, { status: 204 });
    },
  });
}

type Restore = {
  backup: { status: string; last_key: string } | null;
  restore: {
    phase: string;
    error_code: string;
    verification: { name: string; expected: number; restored: number; ok: boolean }[] | null;
  } | null;
};
function owner(
  mf: Miniflare,
  method = 'GET',
  body?: unknown,
  headers: Record<string, string> = { 'content-type': 'application/json' },
) {
  return mf.dispatchFetch('http://127.0.0.1/owner/restore', {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const ops = (mf: Miniflare) =>
  opsStatus<{
    health: string;
    modes: { maintenance: boolean };
    counters: Record<string, number>;
    signals: { code: string }[];
    last_backup_at: string | null;
  }>(mf);

/** The owner's tool; `files` holds the buckets' parts beside the real wrangler (tools/worker-test/wrangler-files.mts). */
const run = (files: string, ...args: string[]) =>
  spawnSync(
    process.execPath,
    [TOOL, ...args, ...(args[0] === 'verify' ? [] : ['--wrangler', wranglerThroughFiles(files, WRANGLER)])],
    { encoding: 'utf8' },
  );

// The whole rehearsal starts a process for each of the owner's commands: past two minutes on a busy runner.
const LONG = { timeout: 300_000 };

it('backs a filled store up, restores it through the owner call into a new environment and goes on', LONG, async () => {
  const [rootA, rootB, work] = [await temporary(), await temporary(), await temporary()];
  const [filesA, filesB] = [join(work, 'a'), join(work, 'b')];
  const received: unknown[] = [];
  const fixture = sources();
  const watched = 'watches/synthetic-restore';
  const workId = '00000000-0000-4000-8000-000000000301';

  // Before the release that binds the bucket: a store with every kind of record, made through MCP.
  const first = await start(rootA, received, fixture, false);
  for (const [name, args] of [
    ['personal_cloud.test', {}],
    ['task.changed', {}],
    ['work.attention', {}],
  ] as const)
    await call(first, 'events/subscribe', { name, arguments: args, delivery: callback, ttlMs: null, cursor: null });
  await tool(first, 'work_create', {
    request_id: workId,
    title: 'Synthetic restored work',
    goal: 'Keep a synthetic goal',
    scope: 'Synthetic only',
    completion_criteria: 'The synthetic check passes',
    next_action: 'Read the synthetic source',
    links: [
      { type: 'watch', ref: watched },
      { type: 'codex', ref: 'codex://threads/synthetic' },
    ],
  });
  await tool(first, 'work_report', {
    work_id: workId,
    report_id: 'synthetic-report',
    kind: 'progress',
    summary: 'Synthetic progress',
    source: { type: 'codex', ref: 'codex://threads/synthetic' },
  });
  await tool(first, 'work_checkpoint', {
    work_id: workId,
    request_id: crypto.randomUUID(),
    etag: '1',
    changes: { checkpoint: 'Synthetic checkpoint 汉字 “quoted”' },
  });
  await tool(first, 'tasks_create_inbox', {
    request_id: '00000000-0000-4000-8000-000000000302',
    title: 'Synthetic inbox task',
  });
  await tool(first, 'tasks_add_steps', {
    request_id: '00000000-0000-4000-8000-000000000303',
    task_id: 'synthetic-parent',
    steps: [{ title: 'Synthetic step' }],
  });
  await tool(first, 'send_test_event', { request_id: '00000000-0000-4000-8000-000000000304' });
  await expect.poll(() => received.length, { timeout: 15_000 }).toBe(2);
  const before = await tool<Record<string, unknown>>(first, 'work_get', { work_id: workId });
  const status = await tool<{ status: { subscriptions: number; deliveries: Record<string, number> } }>(
    first,
    'connection_status',
    {},
  );
  expect(status.status).toMatchObject({ subscriptions: 3, deliveries: { accepted: 2 } });
  await stop(first);

  // The release that binds it: Home's status starts the first backup at once.
  const second = await start(rootA, received, fixture, true);
  await expect.poll(async () => (await ops(second)).last_backup_at, { timeout: 20_000, interval: 250 }).not.toBeNull();
  const backedUp = await ops(second);
  expect(backedUp.counters.backup_age_seconds).toBeGreaterThanOrEqual(0);
  expect(backedUp.signals).toEqual([]);
  const view = (await (await owner(second)).json()) as Restore;
  expect(view).toMatchObject({ backup: { status: 'ok' }, restore: null });
  const prefix = view.backup?.last_key ?? '';
  await saveBucket(await second.getR2Bucket('BACKUPS'), filesA, BUCKET);
  await stop(second);

  // docs/backup.md: download and verify the newest backup, then upload it into the new environment's bucket.
  const copy = join(work, 'restore');
  const downloaded = run(filesA, 'download', '--out', copy, '--local', '--persist-to', rootA);
  expect(downloaded.status, downloaded.stderr).toBe(0);
  expect(downloaded.stdout).toContain(`backup ${prefix}\n`);
  expect(downloaded.stdout).toMatch(
    /\nPASS work_entries rows=3 parts=1\n[^]*\nPASS kv rows=3 parts=1\ndownload PASS\n$/,
  );
  const verified = run(filesA, 'verify', '--in', copy);
  expect(verified.status, verified.stderr).toBe(0);
  expect(verified.stdout).toContain('PASS work rows=1\n');
  // The push path's tables are not in a backup (docs/backup.md).
  expect(verified.stdout).not.toMatch(/subscriptions|deliveries/);
  const uploaded = run(filesB, 'upload', '--in', copy, '--local', '--persist-to', rootB);
  expect(uploaded.status, uploaded.stderr).toBe(0);
  expect(run(filesB, 'upload', '--in', copy, '--local', '--persist-to', rootB).stderr).toMatch(
    /already holds .* complete/,
  );

  // What changed after the backup: a task change (not replayed) and a Watch change (replayed from the cursor).
  fixture.advanceTasks();
  fixture.advanceWatch(watched);
  const baselines = structuredClone(fixture.reads);
  const restoredAt = received.length;
  const target = await start(rootB, received, fixture, true);
  // Hold one part back, so the restore stays unfinished long enough to look at.
  const bucket = await target.getR2Bucket('BACKUPS');
  expect(await loadBucket(bucket, filesB, BUCKET)).toBeGreaterThan(1);
  const manifest = JSON.parse(await readFile(join(copy, 'manifest.json'), 'utf8')) as {
    tables: { name: string; parts: { key: string }[] }[];
  };
  const held = manifest.tables.find((table) => table.name === 'work_entries')?.parts[0]?.key ?? '';
  await bucket.delete(held);

  expect((await owner(target, 'POST', { backup: prefix }, {})).status).toBe(415);
  const foreign = await target.dispatchFetch('https://mcp.example.org/owner/restore', {
    method: 'POST',
    body: JSON.stringify({ backup: prefix }),
    headers: { 'content-type': 'application/json', origin: 'https://elsewhere.example' },
  });
  expect(foreign.status).toBe(403);
  expect(await (await owner(target, 'POST', { backup: 'latest' })).json()).toMatchObject({ error: 'invalid_backup' });
  const started = await owner(target, 'POST', { backup: prefix });
  expect(started.status).toBe(202);
  await expect
    .poll(async () => ((await (await owner(target)).json()) as Restore).restore?.error_code, { timeout: 10_000 })
    .toBe('part_missing');
  const waiting = await mcp(target, 'tools/call', { name: 'connection_status', arguments: {} });
  expect([waiting.status, await waiting.json()]).toEqual([
    503,
    expect.objectContaining({ error: 'restore_unfinished' }),
  ]);
  expect(await ops(target)).toMatchObject({ health: 'down', modes: { maintenance: true } });
  await bucket.put(held, await readFile(join(copy, 'parts', held)));
  expect((await owner(target, 'POST', { backup: prefix })).status).toBe(202);
  await expect
    .poll(async () => ((await (await owner(target)).json()) as Restore).restore?.phase, { timeout: 10_000 })
    .toBe('done');
  const restored = (await (await owner(target)).json()) as Restore;
  expect(restored.restore?.verification?.every((item) => item.ok)).toBe(true);
  expect(restored.restore?.verification?.find((item) => item.name === 'work_entries')).toMatchObject({
    expected: 3,
    restored: 3,
  });
  // The restore leaves the push path's tables empty: the client subscribes again.
  const empty = await tool<{ status: { subscriptions: number; deliveries: Record<string, number> } }>(
    target,
    'connection_status',
    {},
  );
  expect(empty.status).toMatchObject({ subscriptions: 0, deliveries: {} });
  expect(received.length).toBe(restoredAt);
  for (const [name, args] of [
    ['task.changed', {}],
    ['work.attention', {}],
  ] as const)
    await call(target, 'events/subscribe', { name, arguments: args, delivery: callback, ttlMs: null, cursor: null });

  // The same Work, plus the Watch change replayed once from the restored cursor; the task feed takes a new baseline.
  // Its entry is numbered past the gap (three entries before the backup), so its event ID is new to the receiver.
  const replayed = `work_${workId}_${String(3 + WORK_SEQ_GAP + 1)}`;
  await expect
    .poll(() => received.filter((event) => (event as { eventId?: string }).eventId === replayed), { timeout: 15_000 })
    .toEqual([
      expect.objectContaining({
        name: 'work.attention',
        data: expect.objectContaining({ work_id: workId, source: { type: 'watch', ref: watched } }) as unknown,
      }),
    ]);
  const after = await tool<{
    work: Record<string, unknown>;
    entries: unknown[];
    pending_reports: { report_id: string }[];
  }>(target, 'work_get', { work_id: workId });
  const earlier = before as {
    work: Record<string, unknown>;
    entries: unknown[];
    pending_reports: { report_id: string }[];
  };
  expect(after.entries.slice(1)).toEqual(earlier.entries);
  expect(after.pending_reports.map((report) => report.report_id)).toEqual(['synthetic-report', 'watch:41']);
  // Its etag moved by the gap: an etag the lost store handed out after the backup never matches it.
  expect(after.work.etag).toBe(String(Number(earlier.work.etag) + WORK_SEQ_GAP));
  expect({ ...after.work, last_report_seq: 0, updated_at: '', etag: '' }).toEqual({
    ...earlier.work,
    last_report_seq: 0,
    updated_at: '',
    etag: '',
  });
  const stale = await call(target, 'tools/call', {
    name: 'work_checkpoint',
    arguments: {
      work_id: workId,
      request_id: crypto.randomUUID(),
      etag: earlier.work.etag,
      changes: { checkpoint: 'Synthetic stale checkpoint' },
    },
  });
  expect(stale).toMatchObject({ isError: true });
  expect(fixture.reads.taskBaselines).toBe(baselines.taskBaselines + 1);
  expect(fixture.reads.taskCursors).toEqual(baselines.taskCursors);
  expect(fixture.reads.watchCursors).toEqual([...baselines.watchCursors, '40']);
  expect(fixture.reads.watchBaselines).toBe(baselines.watchBaselines);
  const resumed = await tool<{
    status: {
      subscriptions: number;
      deliveries: Record<string, number>;
      sources: { name: string; error_code: string | null }[];
    };
  }>(target, 'connection_status', {});
  expect(resumed.status.subscriptions).toBe(2);
  expect(resumed.status.sources.map((source) => [source.name, source.error_code])).toEqual([
    ['task.changed', null],
    ['work.watch', null],
  ]);
  // Then the restored store backs itself up, and Home sees it healthy.
  await expect
    .poll(async () => ((await (await owner(target)).json()) as Restore).backup?.last_key, {
      timeout: 20_000,
      interval: 250,
    })
    .not.toBe(prefix);
  expect(await ops(target)).toMatchObject({ health: 'ok', modes: { maintenance: false } });
});

it('a new object restores the newest backup by itself, and answers nothing before', async () => {
  const [rootA, rootB] = [await temporary(), await temporary()];
  const received: unknown[] = [];
  const workId = '00000000-0000-4000-8000-000000000311';
  const lost = await start(rootA, received, sources(), false);
  const [title, goal] = ['Synthetic restored work', 'Keep a synthetic goal'];
  const work = { title, goal, scope: 'Synthetic only', completion_criteria: 'It comes back', next_action: 'Wait' };
  await tool(lost, 'work_create', { request_id: workId, ...work });
  await stop(lost);
  const source = await start(rootA, received, sources(), true);
  await expect.poll(async () => (await ops(source)).last_backup_at, { timeout: 20_000, interval: 250 }).not.toBeNull();

  const target = await start(rootB, received, sources(), true);
  const [from, to] = [await source.getR2Bucket('BACKUPS'), await target.getR2Bucket('BACKUPS')];
  for (const { key } of (await from.list()).objects)
    await to.put(key, new Uint8Array((await (await from.get(key))?.arrayBuffer()) ?? new ArrayBuffer(0)));
  const early = await mcp(target, 'tools/call', { name: 'work_get', arguments: { work_id: workId } });
  expect([early.status, await early.json()]).toEqual([503, { error: 'restore_unfinished' }]);
  await expect
    .poll(async () => ((await (await owner(target)).json()) as Restore).restore?.phase, { timeout: 20_000 })
    .toBe('done');
  expect(await tool(target, 'work_get', { work_id: workId })).toMatchObject({ work: { title, goal } });
});
