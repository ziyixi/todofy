/**
 * The links app's second copy (src/second-copy.ts) in Node: a manifest's objects table by table, a whole copy over the
 * object's KV, a bucket in memory and an in-memory BackupObjects (a bounded number a step, a lost answer found by its
 * metadata, an existing key, a different one refused), held while a job runs, nothing unbound, and the Ops view
 * (src/ops-status.ts). test/runtime/second-copy.test.ts runs it from the real Alarm in workerd. Synthetic values only.
 */
import { COPY_KEY, OBJECTS_PER_STEP, PULL_KEY, type CopyState, type PullState } from '@ziyixi/backup-copy';
import { FakeBackupObjects, MemoryKv } from '@ziyixi/backup-copy/testing';
import { describe, expect, it } from 'vitest';
import { BACKUP_ROOT, BACKUP_STALE_MS, MANIFEST } from '@ziyixi/backup-kit';
import { BACKUP_FORMAT } from '../src/backup.ts';
import { linksStatus } from '../src/ops-status.ts';
import { copyObjects, runSecondCopy, secondCopyDue, secondCopyFacts } from '../src/second-copy.ts';

const NOW = Date.parse('2026-11-28T05:26:00Z');
const PREFIX = 'backups/2026-11-28T052500Z/';
const NEWEST = { prefix: PREFIX, backup_at: NOW };

function backup(parts: number) {
  const objects = new Map<string, Uint8Array>();
  const keys: string[] = [];
  const entries = Array.from({ length: parts }, (_, index) => {
    const key = `${PREFIX}links/${String(index + 1).padStart(5, '0')}.ndjson.gz`;
    const data = new TextEncoder().encode(`synthetic ${key}\n`);
    objects.set(key, data);
    keys.push(key);
    return { key, rows: 1, bytes: data.byteLength, sha256: '0'.repeat(64) };
  });
  const manifest = {
    format: BACKUP_FORMAT,
    started_at: '2026-11-28T05:25:00Z',
    created_at: '2026-11-28T05:25:30Z',
    links: {
      schema_version: '0001.sql',
      change_mark: { start: null, end: null },
      tables: [
        { name: 'links', columns: ['key'], key: ['key'], rows: parts, bytes: 0, parts: entries },
        { name: 'tags', columns: [], key: [], rows: 0, bytes: 0, parts: [] },
      ],
    },
  };
  objects.set(PREFIX + MANIFEST, new TextEncoder().encode(JSON.stringify(manifest)));
  keys.push(PREFIX + MANIFEST);
  const bucket = {
    get: (key: string) => {
      const data = objects.get(key);
      return Promise.resolve(
        data === undefined
          ? null
          : {
              size: data.byteLength,
              etag: 'e',
              body: new Blob([data.slice()]).stream(),
              arrayBuffer: () => Promise.resolve(data.slice().buffer),
              text: () => Promise.resolve(new TextDecoder().decode(data)),
            },
      );
    },
    head: (key: string) => {
      const data = objects.get(key);
      return Promise.resolve(data === undefined ? null : { size: data.byteLength, etag: 'e' });
    },
  } as unknown as R2Bucket;
  return { manifest, keys, bucket };
}

async function drive(
  env: Parameters<typeof runSecondCopy>[0],
  kv: MemoryKv,
  copies: FakeBackupObjects,
  at: number,
): Promise<number[]> {
  const perStep: number[] = [];
  for (let due = await runSecondCopy(env, kv, NEWEST, at, false); Number.isFinite(due);) {
    const before = copies.calls.length;
    due = await runSecondCopy(env, kv, NEWEST, due, false);
    perStep.push(copies.calls.length - before);
  }
  return perStep;
}

describe('the copy', () => {
  it("lists a manifest's parts table by table, and names what is wrong with one", () => {
    const { manifest, keys } = backup(3);
    const listed = copyObjects(JSON.stringify(manifest), PREFIX);
    if (typeof listed === 'string') throw new Error(listed);
    expect(listed.map((object) => object.key)).toEqual(keys.slice(0, -1));
    expect(copyObjects('{', PREFIX)).toBe('manifest_invalid');
    expect(copyObjects(JSON.stringify({ ...manifest, links: null }), PREFIX)).toBe('manifest_invalid');
    expect(copyObjects(JSON.stringify({ ...manifest, format: 'tasks-d1-backup-v1' }), PREFIX)).toBe('manifest_invalid');
    expect(copyObjects(JSON.stringify(manifest), 'backups/2026-11-29T052500Z/')).toBe('manifest_invalid');
  });

  it('copies a bounded number a step and the manifest last; held and unbound do nothing', async () => {
    const { keys, bucket } = backup(14);
    const kv = new MemoryKv();
    const copies = new FakeBackupObjects();
    expect(await runSecondCopy({ BACKUPS: bucket }, kv, NEWEST, NOW, false)).toBe(Infinity);
    expect(kv.values.size).toBe(0);
    expect(secondCopyFacts({ BACKUPS: bucket }, kv, NEWEST).status).toBe('not_configured');
    const env = { BACKUPS: bucket, BACKUP_COPIES: copies };
    expect(await runSecondCopy(env, kv, NEWEST, NOW, true)).toBe(Infinity);
    expect(secondCopyDue(env, kv, NEWEST, true)).toBe(Infinity);
    // The pull-back's check lists the namespace once, before the copy starts its job (a step that calls nothing).
    expect(await drive(env, kv, copies, NOW)).toEqual([0, OBJECTS_PER_STEP, keys.length - OBJECTS_PER_STEP]);
    expect(copies.calls.map((call) => call.key)).toEqual([BACKUP_ROOT, ...keys]);
    expect(kv.get<PullState>(PULL_KEY)).toMatchObject({ phase: 'done', outcome: 'none' });
    expect(secondCopyFacts(env, kv, NEWEST)).toMatchObject({ status: 'ok', backup_at: NOW, code: null, since: NOW });
  });

  it('finds a lost answer by its metadata, takes an existing key as copied, and refuses a different one', async () => {
    const { keys, bucket } = backup(3);
    const kv = new MemoryKv();
    const copies = new FakeBackupObjects();
    const [first = '', second = '', , manifest = ''] = keys;
    await copies.preload(second, Uint8Array.from(new TextEncoder().encode(`synthetic ${second}\n`)));
    await copies.preload(manifest, Uint8Array.from(new TextEncoder().encode('{"synthetic": "other"}')));
    copies.fault = { create: 1, land: true };
    await drive({ BACKUPS: bucket, BACKUP_COPIES: copies }, kv, copies, NOW);
    expect(copies.calls.filter((call) => call.key === first).map((call) => call.method)).toEqual(['create', 'stat']);
    expect(copies.calls.filter((call) => call.key === second).map((call) => call.method)).toEqual(['create', 'stat']);
    expect(kv.get<CopyState>(COPY_KEY)).toMatchObject({
      job: null,
      copied: null,
      failed: { prefix: PREFIX, code: 'copy_conflict' },
    });
  });
});

describe('Ops', () => {
  const backupFacts = { status: 'ok' as const, last_backup_at: NOW, last_key: PREFIX, since: NOW - 10 * 86_400_000 };
  it('reports the copy: two counters, second_copy_failed and second_copy_stale; nothing unbound', () => {
    const ok = { status: 'ok' as const, copied_at: NOW + 5000, backup_at: NOW, code: null, since: NOW - 86_400_000 };
    const status = linksStatus({
      now: NOW + 60_000,
      host: 's.example.com',
      database: true,
      backup: backupFacts,
      copy: ok,
    });
    expect(status.counters).toMatchObject({ second_copy_at_ms: NOW + 5000, second_copy_backup_at_ms: NOW });
    expect(status.signals).toEqual([]);
    const failed = linksStatus({
      now: NOW + BACKUP_STALE_MS + 1000,
      host: 's.example.com',
      database: true,
      backup: { ...backupFacts, last_backup_at: NOW + BACKUP_STALE_MS },
      copy: { ...ok, status: 'failed', code: 'caller_not_allowed' },
    });
    expect(failed.health).toBe('degraded');
    expect(failed.signals.map((signal) => [signal.code, signal.severity, signal.metrics])).toEqual([
      ['second_copy_failed', 'warning', { caller_not_allowed: 1 }],
      ['second_copy_stale', 'warning', { age_seconds: BACKUP_STALE_MS / 1000 + 1, has_copy: 1 }],
    ]);
    const unbound = linksStatus({
      now: NOW,
      host: 's.example.com',
      database: true,
      backup: backupFacts,
      copy: { status: 'not_configured', copied_at: null, backup_at: null, code: null, since: null },
    });
    expect(Object.keys(unbound.counters).filter((name) => name.startsWith('second_copy'))).toEqual([]);
    expect(linksStatus({ now: NOW, host: 's.example.com', database: true, backup: backupFacts })).toEqual(unbound);
  });
});
