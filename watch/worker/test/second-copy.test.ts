/**
 * Watch's second copy (src/second-copy.ts) in Node: a manifest's objects (its tables' parts, then its evidence copies
 * under evidence/, shared), the evidence an earlier manifest named, and the Ops view. test/runtime/second-copy.test.ts
 * copies real backups with the real WatchState in workerd. Synthetic values only.
 */
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { describe, expect, it } from 'vitest';
import { BACKUP_FORMAT, BACKUP_STALE_MS, EVIDENCE_ROOT } from '../src/backup.ts';
import { copyObjects, secondCopyOps, sharedEvidence } from '../src/second-copy.ts';

const NOW = Date.parse('2026-11-28T11:24:00Z');
const PREFIX = 'backups/2026-11-28T112300Z/';
const manifest = {
  format: BACKUP_FORMAT,
  started_at: '2026-11-28T11:23:00Z',
  created_at: '2026-11-28T11:23:05Z',
  schema_version: 1,
  trigger: 'scheduled',
  tables: [
    {
      name: 'watches',
      columns: ['id'],
      rows: 2,
      bytes: 30,
      parts: [{ key: `${PREFIX}watches/00001.ndjson.gz`, rows: 2, bytes: 30, sha256: '0'.repeat(64) }],
    },
    { name: 'snapshots', columns: ['id'], rows: 0, bytes: 0, parts: [] },
  ],
  evidence: {
    root: EVIDENCE_ROOT,
    objects: [
      { key: 'captures/shop/a.json', sha256: '1'.repeat(64), bytes: 120 },
      { key: 'images/b.jpg', sha256: '2'.repeat(64), bytes: 900 },
    ],
    missing: [],
  },
  excluded: {},
};

describe('the objects of a copy', () => {
  it("lists the tables' parts, then the evidence copies under evidence/, shared with other backups", () => {
    expect(copyObjects(JSON.stringify(manifest), PREFIX)).toEqual([
      { key: `${PREFIX}watches/00001.ndjson.gz`, bytes: 30 },
      { key: 'evidence/captures/shop/a.json', bytes: 120, shared: true },
      { key: 'evidence/images/b.jpg', bytes: 900, shared: true },
    ]);
    expect(sharedEvidence(JSON.stringify(manifest))).toEqual(
      new Set(['evidence/captures/shop/a.json', 'evidence/images/b.jpg']),
    );
    // A manifest without evidence (none referenced) has none to copy.
    const bare: Record<string, unknown> = { ...manifest };
    delete bare.evidence;
    expect(copyObjects(JSON.stringify(bare), PREFIX)).toEqual([{ key: `${PREFIX}watches/00001.ndjson.gz`, bytes: 30 }]);
  });

  it('names a manifest that is not a Watch backup, or whose parts or evidence are malformed', () => {
    expect(copyObjects('{', PREFIX)).toBe('manifest_invalid');
    expect(copyObjects(JSON.stringify({ ...manifest, format: 'mailsort-backup-v1' }), PREFIX)).toBe('manifest_invalid');
    expect(copyObjects(JSON.stringify(manifest), 'backups/2026-11-29T112300Z/')).toBe('manifest_invalid');
    expect(
      copyObjects(JSON.stringify({ ...manifest, evidence: { ...manifest.evidence, root: 'other/' } }), PREFIX),
    ).toBe('manifest_invalid');
    expect(
      copyObjects(
        JSON.stringify({ ...manifest, evidence: { ...manifest.evidence, objects: [{ key: 7, bytes: 1 }] } }),
        PREFIX,
      ),
    ).toBe('manifest_invalid');
    expect(sharedEvidence('{')).toEqual(new Set());
  });
});

it('reports the copy to Ops: two counters, and warnings with the severity of a warning; nothing unbound', () => {
  expect(secondCopyOps(null, NOW)).toEqual({ counters: {}, signals: [] });
  const ok = { status: 'ok' as const, copied_at: NOW, backup_at: NOW - 60_000, code: null, since: NOW - DAY };
  expect(secondCopyOps(ok, NOW)).toEqual({
    counters: { second_copy_at_ms: NOW, second_copy_backup_at_ms: NOW - 60_000 },
    signals: [],
  });
  expect(secondCopyOps({ ...ok, status: 'failed', code: 'part_missing' }, NOW).signals).toEqual([
    { code: 'second_copy_failed', severity: Severity.WARNING, metrics: { part_missing: 1 } },
  ]);
  expect(
    secondCopyOps(
      { status: 'waiting', copied_at: null, backup_at: null, code: null, since: NOW - BACKUP_STALE_MS - 1 },
      NOW,
    ).signals,
  ).toEqual([{ code: 'second_copy_stale', severity: Severity.WARNING, metrics: { has_copy: 0 } }]);
});

const DAY = 86_400_000;
