/**
 * Personal MCP's second copy (src/second-copy.ts) in Node: a manifest's objects (its tables' parts, then the KV keys')
 * and what Ops reports. test/runtime/second-copy.test.ts copies a real backup in workerd, holds the copy while a backup
 * job runs and does nothing without the binding. Synthetic values only.
 */
import { createHash } from 'node:crypto';
import { COPY_KEY, PULL_KEY } from '@ziyixi/backup-copy';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { expect, it, vi } from 'vitest';
import { BACKUP_FORMAT, BACKUP_STALE_MS, SECOND_COPY_KEY, SECOND_COPY_PULL_KEY, STATE_KEYS } from '../src/backup.ts';
import { buildOpsStatus } from '../src/ops.ts';
import { copyObjects, secondCopyOps } from '../src/second-copy.ts';

// ops.ts's entrypoint class, which these tests never construct.
vi.mock('cloudflare:workers', () => ({
  WorkerEntrypoint: class {
    env: unknown;
    constructor(_ctx?: unknown, env?: unknown) {
      this.env = env;
    }
  },
}));

const NOW = Date.parse('2026-11-28T12:00:00Z');
const PREFIX = 'backups/2026-11-28T052300Z/';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/** A manifest of three tables of one part each and one KV part, and its parts' keys in order. */
function backup() {
  const part = (key: string) => ({ key, rows: 1, bytes: 17, sha256: sha(key) });
  const parts = ['t00', 't01', 't02'].map((table) => part(`${PREFIX}tables/${table}/00001.ndjson.gz`));
  const kv = part(`${PREFIX}kv/00001.ndjson.gz`);
  const document = {
    format: BACKUP_FORMAT,
    schema_version: 2,
    trigger: 'scheduled',
    tables: parts.map((entry, index) => ({ name: `t${String(index)}`, rows: 1, bytes: entry.bytes, parts: [entry] })),
    kv: { rows: 1, bytes: kv.bytes, parts: [kv] },
  };
  return { keys: [...parts, kv].map((entry) => entry.key), document };
}

it("lists a manifest's table parts, then its KV part, and names what is wrong with one", () => {
  const { document, keys } = backup();
  const listed = copyObjects(JSON.stringify(document), PREFIX);
  if (typeof listed === 'string') throw new Error(listed);
  expect(listed.map((object) => object.key)).toEqual(keys);
  expect(copyObjects('[', PREFIX)).toBe('manifest_invalid');
  expect(copyObjects(JSON.stringify({ ...document, format: 'other' }), PREFIX)).toBe('manifest_invalid');
  const many = Array.from({ length: 10_001 }, (_, index) => ({
    key: `${PREFIX}tables/a/${String(index)}`,
    rows: 0,
    bytes: 0,
    sha256: '0'.repeat(64),
  }));
  expect(copyObjects(JSON.stringify({ ...document, tables: [{ rows: 0, bytes: 0, parts: many }] }), PREFIX)).toBe(
    'too_many_objects',
  );
  // Its state is the store's own: no backup holds it and no restore writes it.
  expect(SECOND_COPY_KEY).toBe(COPY_KEY);
  expect(STATE_KEYS).toContain(SECOND_COPY_KEY);
  expect(SECOND_COPY_PULL_KEY).toBe(PULL_KEY);
  expect(STATE_KEYS).toContain(SECOND_COPY_PULL_KEY);
});

it('reports the copy to Ops: two counters, and warnings with the severity of a warning', () => {
  expect(secondCopyOps(null, NOW)).toEqual({ counters: {}, signals: [] });
  const ok = { status: 'ok' as const, copied_at: NOW - 1000, backup_at: NOW - 2000, code: null, since: NOW - 5000 };
  expect(secondCopyOps(ok, NOW)).toEqual({
    counters: { second_copy_at_ms: NOW - 1000, second_copy_backup_at_ms: NOW - 2000 },
    signals: [],
  });
  expect(secondCopyOps(ok, NOW - 2000 + BACKUP_STALE_MS + 1000).signals).toEqual([
    {
      code: 'second_copy_stale',
      severity: Severity.WARNING,
      metrics: { age_seconds: BACKUP_STALE_MS / 1000 + 1, has_copy: 1 },
    },
  ]);
  const failed = { ...ok, status: 'failed' as const, code: 'quota_exceeded' };
  const status = buildOpsStatus(
    {
      stage: 'work_memory',
      build_sha: 'synthetic',
      subscriptions: 0,
      deliveries: {},
      last_delivery: null,
      sources: [],
      work: { open: 0, waiting: 0, pending_reports: 0 },
      last_tool_at: null,
      last_subscription_at: null,
      last_subscription_request: null,
      backup: null,
      restore: null,
      drill: null,
      verify: null,
      meaning: 'synthetic',
      second_copy: failed,
      guard: null,
    },
    NOW,
  );
  expect(status).toMatchObject({
    health: 'degraded',
    counters: { second_copy_at_ms: NOW - 1000, second_copy_backup_at_ms: NOW - 2000 },
  });
  expect(status.signals).toMatchObject([
    { code: 'second_copy_failed', severity: 'warning', metrics: { quota_exceeded: 1 } },
  ]);
});
