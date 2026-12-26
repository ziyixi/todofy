/**
 * The daily backup (src/backup.ts) and the restore (src/restore.ts) on the real SubscriptionStore schema, Durable Object
 * SQLite and KV, and R2 in workerd, stepped at fixed clocks through test-store.ts: every table and KV key backed up,
 * restored into an empty object and compared row for row; the step budgets, a failed restore resumed, refusals, the Ops
 * view, the monthly restore drill in its scratch object, the backup waiting for a restore and a retired object. The job,
 * its retries and its retention are @ziyixi/backup-kit's, tested there. Synthetic rows only.
 */
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { newestSlot } from '@ziyixi/worker-jobs';
import { afterEach, expect, it } from 'vitest';
import { CONTINUE_MS, LATEST, MANIFEST, STEP_BYTES, type BackupPart, type BackupState } from '@ziyixi/backup-kit';
import { BACKUP_FORMAT, SCHEMA_VERSION } from '../../src/backup.ts';
import { JOBS } from '../../src/jobs.ts';
import {
  DRILL_OBJECT,
  RESTORE_RETRY_MS,
  RESTORE_STEP_BYTES,
  WORK_SEQ_GAP,
  type DrillRecord,
  type RestoreState,
} from '../../src/restore.ts';
import { cleanUp, json, startStore, type Dump, type Step, type Store } from './harness.ts';

const DAY = 86_400_000;
/** The last 05:23 UTC slot before the run, so Ops sees a backup less than a day old. */
const SLOT = newestSlot(JOBS['personal-mcp-backup'], Date.now()) ?? 0;
afterEach(cleanUp);

interface Manifest {
  format: string;
  trigger: string;
  started_at: string;
  created_at: string;
  schema_version: number;
  tables: {
    name: string;
    sql: string;
    columns: string[];
    max_rowid: number;
    sequence: number | null;
    rows: number;
    bytes: number;
    parts: BackupPart[];
  }[];
  kv: { rows: number; bytes: number; parts: BackupPart[] };
  excluded: { tables: string[]; kv: string[] };
}

/** A part's lines, checked against its SHA-256 and row count. */
async function partLines(bucket: R2Bucket, part: Pick<BackupPart, 'key' | 'rows' | 'sha256'>): Promise<string[]> {
  const object = await bucket.get(part.key);
  if (!object) throw new Error(`Missing ${part.key}`);
  const data = new Uint8Array(await object.arrayBuffer());
  expect(createHash('sha256').update(data).digest('hex'), part.key).toBe(part.sha256);
  expect(object.customMetadata?.sha256).toBe(part.sha256);
  const lines = new TextDecoder().decode(gunzipSync(data)).split('\n').filter(Boolean);
  expect(lines, part.key).toHaveLength(part.rows);
  return lines;
}

/** A dump's rows as a backup holds them: a blob as {"blob": base64}. */
function asBackupRows(rows: unknown[]): unknown[] {
  return rows.map((row) =>
    (row as unknown[]).map((value) =>
      typeof value === 'object' && value !== null && 'bytes' in value
        ? { blob: btoa(String.fromCharCode(...(value.bytes as number[]))) }
        : value,
    ),
  );
}

it('pins the store tables a backup holds; bump SCHEMA_VERSION with any change here', async () => {
  const rt = await startStore();
  expect(SCHEMA_VERSION).toBe(16);
  // Not the push path's subscriptions and deliveries (PUSH_TABLES), nor delivery_totals or assistant_clients.
  expect(await rt.call('fresh', 'tables')).toEqual([
    [
      'agent_inbox',
      [
        'rowid',
        'id',
        'kind',
        'source',
        'title',
        'detail',
        'evidence',
        'dedupe_key',
        'status',
        'note',
        'created_at',
        'updated_at',
        'resolved_at',
      ],
    ],
    ['assistant_terms', ['rowid', 'assistant', 'since', 'until']],
    ['channel_slots', ['rowid', 'channel', 'times', 'changed_at']],
    ['event_sources', ['rowid', 'name', 'state', 'checked_at', 'error_code']],
    ['newsletter_editions', ['rowid', 'issue_date', 'title', 'items_json', 'sent_at', 'received_at']],
    ['newsletter_feedback', ['rowid', 'id', 'kind', 'text', 'issue_date', 'heading', 'created_at', 'removed_at']],
    ['op_runs', ['rowid', 'run_id', 'input', 'op', 'day', 'started_at', 'outcome', 'code', 'finished_at', 'counters']],
    ['own_changes', ['rowid', 'task_id', 'etag']],
    [
      'private_action_confirmations',
      [
        'rowid',
        'request_id',
        'source',
        'notice_id',
        'input_hash',
        'payload_json',
        'state',
        'requested_at',
        'applied_at',
        'result_summary',
      ],
    ],
    [
      'private_action_notices',
      [
        'rowid',
        'source',
        'notice_id',
        'due',
        'status_label',
        'title',
        'summary',
        'items_json',
        'due_at',
        'countdown_days',
        'updated_at',
      ],
    ],
    [
      'private_weekly_cycles',
      ['rowid', 'source', 'cycle', 'state', 'pipeline_state', 'reason', 'late', 'blocker_groups', 'updated_at'],
    ],
    [
      'private_weekly_reports',
      ['rowid', 'source', 'report_id', 'cycle', 'title', 'summary', 'alerts_json', 'published_at', 'updated_at'],
    ],
    ['run_reports', ['rowid', 'run', 'day', 'summary', 'reported_at']],
    [
      'scheduled_runs',
      [
        'rowid',
        'task',
        'due_at',
        'late_at',
        'valid_until',
        'starts',
        'made_up',
        'started_at',
        'finished_at',
        'outcome',
        'code',
        'offered_at',
      ],
    ],
    [
      'scheduled_tasks',
      [
        'rowid',
        'task',
        'trigger_id',
        'channel',
        'name',
        'cron',
        'zone',
        'enabled',
        'make_up',
        'grace_minutes',
        'valid_minutes',
        'evidence',
        'watched_since',
        'settled_to',
        'seen_at',
        'assistant',
        'once_at',
        'valid_default',
      ],
    ],
    ['step_batches', ['rowid', 'request_id', 'input_hash', 'identities']],
    ['task_texts', ['rowid', 'task', 'version', 'text', 'recorded_at', 'assistant']],
    ['task_trials', ['rowid', 'task', 'assistant', 'starts', 'started_at', 'finished_at', 'outcome', 'code']],
    ['test_events', ['rowid', 'id']],
    [
      'work',
      [
        'rowid',
        'id',
        'title',
        'goal',
        'scope',
        'completion_criteria',
        'state',
        'checkpoint',
        'next_action',
        'waiting_for',
        'review_at',
        'result',
        'etag',
        'created_at',
        'updated_at',
        'last_report_seq',
        'handled_through_report_seq',
      ],
    ],
    [
      'work_entries',
      [
        'rowid',
        'seq',
        'work_id',
        'kind',
        'summary',
        'created_at',
        'observed_at',
        'evidence_ref',
        'source_type',
        'source_ref',
        'report_id',
        'request_id',
        'review_json',
        'input_fingerprint',
        'mutation',
        'applied_etag',
      ],
    ],
    ['work_links', ['rowid', 'work_id', 'type', 'ref', 'payload']],
  ]);
  // An empty store (a new object waiting for its restore) writes no backup and keeps no stale clock.
  const step = await rt.call<Step>('fresh', 'backupStep', SLOT);
  expect(step.state ?? null).toBeNull();
  expect(step.due).toBe(SLOT + DAY);
  expect((await rt.bucket.list()).objects).toEqual([]);
});

/** Each step but the last stored at most STEP_BYTES of rows, plus the row that crossed it. */
async function expectBoundedSteps(rt: Store, steps: readonly Step[]): Promise<void> {
  const known = new Set<string>();
  for (const step of steps.slice(0, -1)) {
    const parts = [
      ...(step.state?.job?.kv?.parts ?? []),
      ...(step.state?.job?.tables ?? []).flatMap((table) => table.parts),
    ].filter((part) => !known.has(part.key));
    let bytes = 0;
    let largest = 0;
    for (const part of parts) {
      known.add(part.key);
      for (const line of await partLines(rt.bucket, part)) {
        bytes += line.length + 1;
        largest = Math.max(largest, line.length + 1);
      }
    }
    expect(bytes).toBeLessThanOrEqual(STEP_BYTES + largest);
  }
}

/** Every backed-up table and the KV keys hold the source's rows, with the row counts and the work entries' sequence. */
async function expectBackupRows(rt: Store, manifest: Manifest, source: Dump): Promise<void> {
  for (const table of manifest.tables) {
    expect(table.sql).toMatch(new RegExp(`^CREATE TABLE ${table.name} `));
    const rows: unknown[] = [];
    for (const part of table.parts)
      rows.push(...(await partLines(rt.bucket, part)).map((line) => JSON.parse(line) as unknown));
    expect(rows, table.name).toEqual(asBackupRows(source[table.name] ?? []));
    expect(table.rows).toBe(rows.length);
    expect(table.sequence, table.name).toBe(table.name === 'work_entries' ? 6007 : null);
  }
  expect(manifest.tables.find((table) => table.name === 'work_entries')?.parts.length).toBeGreaterThan(1);
  const kv: unknown[] = [];
  for (const part of manifest.kv.parts)
    kv.push(...(await partLines(rt.bucket, part)).map((line) => JSON.parse(line) as unknown));
  expect(kv).toEqual(source.kv);
  expect(kv.map((entry) => (entry as string[])[0])).toEqual([
    'last_subscription_at',
    'last_subscription_request',
    'last_tool_at',
  ]);
}

/** The target's restore, step by step: each step reads under RESTORE_STEP_BYTES, and the last verifies every table. */
async function restoreInSteps(rt: Store, manifest: Manifest): Promise<void> {
  const partsOf = (state: RestoreState) => state.tables.flatMap((table) => table.parts);
  let previous = 0;
  for (let index = 0; ; index++) {
    expect(index).toBeLessThan(20);
    const step = await rt.call<{ next: number | null; state: RestoreState }>('target', 'restoreStep', SLOT);
    const all = partsOf(step.state);
    const loaded =
      step.state.tables.slice(0, step.state.next.table).reduce((sum, table) => sum + table.parts.length, 0) +
      step.state.next.part;
    let bytes = 0;
    for (const part of all.slice(previous, loaded - 1))
      bytes += (await partLines(rt.bucket, part)).reduce((sum, line) => sum + line.length + 1, 0);
    expect(bytes).toBeLessThan(RESTORE_STEP_BYTES);
    previous = loaded;
    if (step.next === null) {
      expect(step.state.phase).toBe('done');
      expect(step.state.verification?.every((item) => item.ok)).toBe(true);
      expect(step.state.verification?.map((item) => [item.name, item.restored])).toEqual([
        ...manifest.tables.map((table) => [table.name, table.rows]),
        ['kv', 3],
      ]);
      break;
    }
    expect(step.next).toBe(SLOT + CONTINUE_MS);
  }
}

it('backs up every table and KV key in bounded steps, then restores them row for row into an empty object', async () => {
  const rt = await startStore();
  // work_entries big enough that the job takes more than one step.
  await rt.call('owner', 'seed', 2400, 6000);
  // A store restored once and backed up before it numbered a new entry: its sequence is past its last entry.
  await rt.call('owner', 'exec', "UPDATE sqlite_sequence SET seq = 6007 WHERE name = 'work_entries'");
  const source = await rt.call<Dump>('owner', 'dump');
  expect(source.work_entries?.length).toBe(6000);

  // The first step plans and reads; rows written after the plan are not in this backup.
  const first = { ...(await rt.call<Step>('owner', 'backupStep', SLOT)), at: SLOT };
  expect(first.due).toBe(SLOT + CONTINUE_MS);
  const prefix = `backups/${new Date(SLOT).toISOString().slice(0, 19).replaceAll(':', '')}Z/`;
  expect(first.state?.job?.prefix).toBe(prefix);
  await rt.call(
    'owner',
    'exec',
    `INSERT INTO work_entries (seq, work_id, kind, summary, created_at) VALUES (6005, 'late', 'checkpoint', 'Late', '')`,
  );
  const steps = [first, ...(await rt.job('owner', first.due))];
  expect(steps.length).toBeGreaterThan(2);
  await expectBoundedSteps(rt, steps);
  const done = steps.at(-1);
  expect(done?.at).toBe(SLOT + (steps.length - 1) * CONTINUE_MS);
  expect(done?.state).toMatchObject({
    status: 'ok',
    last_backup_at: done?.at,
    last_key: prefix,
    failed_jobs: 0,
    job: null,
    since: SLOT,
  });
  expect(done?.due).toBe(SLOT + DAY);
  expect(await json(rt.bucket, LATEST)).toEqual({ key: prefix });

  const manifest = await json<Manifest>(rt.bucket, `${prefix}${MANIFEST}`);
  expect(manifest).toMatchObject({
    format: BACKUP_FORMAT,
    schema_version: SCHEMA_VERSION,
    started_at: new Date(SLOT).toISOString().replace('.000', ''),
    trigger: 'scheduled',
    excluded: {
      tables: ['delivery_totals', 'subscriptions', 'deliveries', 'assistant_clients', 'assistant_tool_counts'],
      kv: [
        'backup',
        'restore',
        'verify',
        'second_copy',
        'second_copy_pull',
        'own_restore_drill',
        'guard',
        'job:personal-mcp-backup',
      ],
    },
  });
  expect((await rt.bucket.head(`${prefix}${MANIFEST}`))?.customMetadata).toEqual({ trigger: 'scheduled' });
  expect(manifest.tables.map((table) => table.name)).toEqual(
    Object.keys(source).filter(
      (name) =>
        ![
          'delivery_totals',
          'subscriptions',
          'deliveries',
          'assistant_clients',
          'assistant_tool_counts',
          'sqlite_sequence',
          'kv',
        ].includes(name),
    ),
  );
  await expectBackupRows(rt, manifest, source);
  // Not due again before the next slot.
  expect((await rt.call<Step>('owner', 'backupStep', SLOT + DAY - 1)).state?.job).toBeNull();

  // A restore needs an empty store and a complete backup of a schema this release has.
  const refused = async (object: string, backup: unknown) =>
    rt.call<{ status: number; error: string }>(object, 'beginRestore', backup, SLOT);
  expect(await refused('owner', prefix)).toMatchObject({ status: 409, error: 'store_not_empty' });
  expect(await refused('target', '../escape/')).toMatchObject({ status: 400, error: 'invalid_backup' });
  expect(await refused('target', 'backups/2020-01-01T000000Z/')).toMatchObject({
    status: 404,
    error: 'backup_not_found',
  });
  for (const [at, changed] of [
    ['2020-01-02T000000Z', { schema_version: SCHEMA_VERSION + 1 }],
    ['2020-01-03T000000Z', { tables: [{ ...manifest.tables[0], name: 'unknown_table' }] }],
  ] as const) {
    await rt.bucket.put(`backups/${at}/${MANIFEST}`, JSON.stringify({ ...manifest, ...changed }));
    expect(await refused('target', `backups/${at}/`)).toMatchObject({
      status: 422,
      error: 'backup_schema_unsupported',
    });
  }
  // Another request that writes while the manifest is read wins: the store is no longer empty, and nothing starts.
  expect(await rt.call('racer', 'beginRestore', prefix, SLOT, true)).toMatchObject({
    status: 409,
    error: 'store_not_empty',
  });
  expect(await rt.call('racer', 'restoreStep', SLOT)).toEqual({ next: null, state: null });

  // The restore: bounded steps, each part checked and read back, then its verification.
  const started = await rt.call<{ status: number; restore: { phase: string; parts: { total: number } } }>(
    'target',
    'beginRestore',
    prefix,
    SLOT,
  );
  expect(started).toMatchObject({ status: 202, restore: { phase: 'running', parts: { loaded: 0 } } });
  await restoreInSteps(rt, manifest);
  const restored = await rt.call<Dump>('target', 'dump');
  // Every event source is marked to be checked at once; everything else is the source, rowids and blob included.
  expect(restored.event_sources?.map((row) => (row as unknown[]).slice(3))).toEqual([
    [0, 'restored'],
    [0, 'restored'],
    [0, 'restored'],
  ]);
  // New Work entries are numbered past the gap from the backup's sequence, not its last entry, so no Work notice reuses
  // an event ID the lost store may have sent; every etag moves by the gap, so no etag a Dot holds from it matches.
  const etag = manifest.tables.find((table) => table.name === 'work')?.columns.indexOf('etag') ?? -1;
  expect(etag).toBeGreaterThan(0);
  // The push path's tables stay empty: a client subscribes again.
  const expected = {
    ...source,
    subscriptions: [],
    deliveries: [],
    delivery_totals: [],
    event_sources: source.event_sources?.map((row) => [...(row as unknown[]).slice(0, 3), 0, 'restored']),
    work: source.work?.map((row) =>
      (row as unknown[]).map((value, index) => (index === etag ? (value as number) + WORK_SEQ_GAP : value)),
    ),
    sqlite_sequence: source.sqlite_sequence?.map((row) =>
      (row as unknown[])[1] === 'work_entries' ? [(row as unknown[])[0], 'work_entries', 6007 + WORK_SEQ_GAP] : row,
    ),
  };
  expect(restored).toEqual(expected);
  // The restored store backs itself up at once; a second restore finds it filled.
  expect((await rt.call<Step>('target', 'backupStep', SLOT + 1000)).state?.job?.tables).not.toBeNull();
  expect(await refused('target', prefix)).toMatchObject({ status: 409, error: 'store_not_empty' });
});

it('repeats a failed restore step without duplicates, fails after three, refuses other writes, and resumes', async () => {
  const rt = await startStore();
  await rt.call('owner', 'seed', 300, 200);
  const source = await rt.call<Dump>('owner', 'dump');
  const steps = await rt.job('owner', SLOT);
  const prefix = steps.at(-1)?.state?.last_key ?? '';
  expect(await rt.call('target', 'beginRestore', prefix, SLOT)).toMatchObject({ status: 202 });
  // A row in the way of the first part's third (event_sources): the part's first two rows roll back with it.
  const sources = source.event_sources as unknown[][];
  const blocking = sources[2]?.[0] as number;
  await rt.call(
    'target',
    'exec',
    'INSERT INTO event_sources (rowid, name, state, checked_at) VALUES (?, ?, ?, ?)',
    blocking,
    'blocking',
    '{}',
    1,
  );
  const blocked = await rt.call<{ next: number | null; state: RestoreState }>('target', 'restoreStep', SLOT);
  expect(blocked).toMatchObject({
    next: SLOT + RESTORE_RETRY_MS,
    state: { phase: 'running', errors: 1, error_code: 'insert_failed', next: { table: 0, part: 0 } },
  });
  expect(await rt.call('target', 'exec', 'SELECT count(*) AS n FROM event_sources')).toEqual([{ n: 1 }]);
  // While it is unfinished, Ops reports maintenance.
  const ops = await rt.call<{ health: string; modes: { maintenance: boolean }; signals: { code: string }[] }>(
    'target',
    'getOpsStatus',
  );
  expect(ops).toMatchObject({ health: 'down', modes: { maintenance: true } });
  expect(ops.signals.map((signal) => signal.code)).toContain('maintenance_mode');
  await rt.call('target', 'exec', 'DELETE FROM event_sources WHERE rowid = ?', blocking);
  // Two more failed reads fail it; the owner's call with the same backup resumes it, another backup is refused.
  await rt.call('target', 'failReads', 2);
  await rt.call('target', 'restoreStep', SLOT);
  const failed = await rt.call<{ next: number | null; state: RestoreState }>('target', 'restoreStep', SLOT);
  expect(failed).toMatchObject({ next: null, state: { phase: 'failed', errors: 3 } });
  expect(await rt.call('target', 'beginRestore', 'backups/2020-01-01T000000Z/', SLOT)).toMatchObject({
    status: 409,
    error: 'restore_unfinished',
  });
  expect(await rt.call('target', 'beginRestore', prefix, SLOT)).toMatchObject({
    status: 202,
    restore: { phase: 'running' },
  });
  for (let index = 0; ; index++) {
    expect(index).toBeLessThan(20);
    if ((await rt.call<{ next: number | null }>('target', 'restoreStep', SLOT)).next === null) break;
  }
  const restored = await rt.call<Dump>('target', 'dump');
  expect(restored.event_sources?.map((row) => (row as unknown[]).slice(0, 2))).toEqual(
    sources.map((row) => row.slice(0, 2)),
  );
  expect(restored.work_entries).toEqual(source.work_entries);
  expect([restored.subscriptions, restored.deliveries]).toEqual([[], []]);
  const after = await rt.call<{ health: string; modes: { maintenance: boolean } }>('target', 'getOpsStatus');
  expect(after.modes.maintenance).toBe(false);
});

it('refuses to start a scratch restore in the primary store', async () => {
  const { runtime } = await startStore();
  const response = await runtime.dispatchFetch('https://store.internal/owner', {
    method: 'POST',
    body: JSON.stringify({ method: 'drillStart' }),
  });
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: 'not_drill_scratch' });
});

it('drills the newest backup in its scratch object with its own restore, which empties itself, and reports the drill in Ops', async () => {
  const rt = await startStore();
  await rt.call('owner', 'seed', 0, 5);
  const finished = (await rt.job('owner', SLOT)).at(-1)?.at ?? 0;
  expect(finished).toBeGreaterThan(SLOT);
  expect(await rt.call('owner', 'drill')).toBeNull();
  // The store's Alarm starts a drill in the scratch (after the backup's verification, which the job's steps ran).
  for (let run = 0; run < 5 && (await rt.call<DrillRecord | null>('owner', 'drill')) === null; run++)
    await rt.call('owner', 'realAlarm');
  expect(await rt.call<DrillRecord | null>('owner', 'drill')).toMatchObject({
    last: null,
    running: { started_at: expect.any(Number) as number },
  });
  expect(await rt.call<RestoreState | null>(DRILL_OBJECT, 'restore')).toMatchObject({ drill: true, phase: 'running' });
  // The scratch's Alarm runs the restore's steps until it ends, then empties itself but for the drill's state.
  let alarm: number | null = 0;
  for (let run = 0; run < 40 && alarm !== null; run++)
    alarm = (await rt.call<{ alarm: number | null }>(DRILL_OBJECT, 'realAlarm')).alarm;
  expect(alarm).toBeNull();
  const state = await rt.call<RestoreState>(DRILL_OBJECT, 'restore');
  expect(state).toMatchObject({ drill: true, phase: 'done', error_code: '' });
  expect(state.verification?.length).toBeGreaterThan(1);
  expect(state.verification?.every((check) => check.ok)).toBe(true);
  for (const [table, rows] of Object.entries(await rt.call<Dump>(DRILL_OBJECT, 'dump')))
    expect(rows, table).toEqual([]);
  // The store reads it back at its next poll and reports it: the drill's age, no drill signal.
  await rt.call('owner', 'backdateDrill', 5 * 60_000);
  await rt.call('owner', 'realAlarm');
  const record = await rt.call<DrillRecord>('owner', 'drill');
  expect(record).toMatchObject({ running: null, last: { code: '' } });
  expect(record.last?.rows).toBe(state.verification?.reduce((sum, check) => sum + check.restored, 0));
  const ops = await rt.call<{ counters: Record<string, number>; signals: { code: string }[] }>('owner', 'getOpsStatus');
  expect(ops.counters.restore_drill_age_hours).toBe(0);
  expect(ops.signals.map((signal) => signal.code)).not.toContain('restore_drill_failed');
});

it('reports the backup in Ops, and an object the Worker no longer routes to stays quiet', async () => {
  const rt = await startStore();
  await rt.call('owner', 'seed', 5, 5);
  const before = await rt.call<{ counters: Record<string, number>; last_backup_at: string | null; signals: unknown[] }>(
    'owner',
    'getOpsStatus',
  );
  expect(before.counters).not.toHaveProperty('backup_age_seconds');
  expect(before.last_backup_at ?? null).toBeNull();
  const finished = (await rt.job('owner', SLOT)).at(-1)?.at ?? 0;
  const after = await rt.call<{
    counters: Record<string, number>;
    last_backup_at: string;
    signals: { code: string }[];
  }>('owner', 'getOpsStatus');
  expect(after.last_backup_at).toBe(new Date(finished).toISOString());
  expect(
    Math.abs((after.counters.backup_age_seconds ?? 0) - Math.floor((Date.now() - finished) / 1000)),
  ).toBeLessThanOrEqual(2);
  // The seeded failed delivery's warning only: no backup signal.
  expect(after.signals.map((signal) => signal.code)).toEqual(['delivery_failed']);
  await rt.call('retired', 'seed', 5, 5);
  expect(await rt.call('retired', 'realAlarm')).toEqual({ alarm: null, backup: null });
});

it('restores a backup that still holds a retired table, without that table', async () => {
  const rt = await startStore();
  await rt.call('source', 'seed', 5, 5);
  await rt.call('source', 'exec', 'CREATE TABLE agreements (key TEXT PRIMARY KEY, title TEXT NOT NULL)');
  await rt.call('source', 'exec', "INSERT INTO agreements VALUES ('synthetic', 'Synthetic')");
  const prefix = (await rt.job('source', SLOT)).at(-1)?.state?.last_key ?? '';
  const manifest = await json<Manifest>(rt.bucket, `${prefix}${MANIFEST}`);
  expect(manifest.tables.map((table) => table.name)).toContain('agreements');
  expect(await rt.call('target', 'beginRestore', prefix, SLOT)).toMatchObject({ status: 202 });
  await restoreInSteps(rt, { ...manifest, tables: manifest.tables.filter((table) => table.name !== 'agreements') });
  const { agreements, ...kept } = await rt.call<Dump>('source', 'dump');
  const restored = await rt.call<Dump>('target', 'dump');
  expect(agreements).toHaveLength(1);
  expect(Object.keys(restored)).toEqual(Object.keys(kept));
  expect(restored.work_entries).toEqual(kept.work_entries);
});

it('starts no backup while a restore is unfinished, and one at once when it is done', async () => {
  const rt = await startStore();
  await rt.call('source', 'seed', 5, 5);
  const prefix = (await rt.job('source', SLOT)).at(-1)?.state?.last_key ?? '';
  expect(await rt.call('owner', 'beginRestore', prefix, Date.now())).toMatchObject({ status: 202 });
  await rt.call('owner', 'failReads', 1);
  const waiting = await rt.call<{ alarm: number; backup: BackupState | null }>('owner', 'realAlarm');
  expect(waiting.backup).toBeNull();
  expect(waiting.alarm - Date.now()).toBeGreaterThan(RESTORE_RETRY_MS / 2);
  for (let index = 0; (await rt.call<{ phase: string }>('owner', 'restore')).phase === 'running'; index++) {
    expect(index).toBeLessThan(20);
    await rt.call('owner', 'realAlarm');
  }
  expect(await rt.call('owner', 'restore')).toMatchObject({ phase: 'done' });
  const next = await rt.call<{ backup: BackupState | null }>('owner', 'realAlarm');
  expect(next.backup?.since).not.toBeNull();
  expect(next.backup?.job?.prefix ?? next.backup?.last_key).not.toBe(prefix);
});
