/**
 * Reading a manifest for a copy (src/manifest.ts): its format, its families' parts under the backup's prefix, and the
 * parts an app's backup-kit verification read.
 */
import { expect, it } from 'vitest';
import { evidenceSource, familyParts, isCount, isRecord, manifestJson, partObjects } from '../src/index.ts';

const PREFIX = 'backups/2026-11-28T100000Z/';

it('reads JSON of the format only', () => {
  expect(manifestJson('{"format":"app-backup-v1","tables":[]}', 'app-backup-v1')).toEqual({
    format: 'app-backup-v1',
    tables: [],
  });
  expect(manifestJson('{"format":"other"}', 'app-backup-v1')).toBeNull();
  expect(manifestJson('[1]', 'app-backup-v1')).toBeNull();
  expect(manifestJson('{', 'app-backup-v1')).toBeNull();
});

it("lists each family's parts in order, and refuses a part that is not this backup's", () => {
  const families = [
    {
      name: 'a',
      parts: [
        { key: `${PREFIX}a/00001.ndjson.gz`, bytes: 10, rows: 1 },
        { key: `${PREFIX}a/00002.ndjson.gz`, bytes: 0 },
      ],
    },
    { name: 'b', parts: [] },
    { name: 'c', parts: [{ key: `${PREFIX}c/00001.ndjson.gz`, bytes: 7 }] },
  ];
  expect(familyParts(families, PREFIX)).toEqual([
    { key: `${PREFIX}a/00001.ndjson.gz`, bytes: 10 },
    { key: `${PREFIX}a/00002.ndjson.gz`, bytes: 0 },
    { key: `${PREFIX}c/00001.ndjson.gz`, bytes: 7 },
  ]);
  for (const broken of [
    'tables',
    [{ name: 'a' }],
    [{ parts: [{ key: 'latest.json', bytes: 1 }] }],
    [{ parts: [{ key: `${PREFIX}x`, bytes: -1 }] }],
    [{ parts: [{ key: `${PREFIX}x`, bytes: 1.5 }] }],
    [{ parts: [null] }],
  ])
    expect(familyParts(broken, PREFIX), JSON.stringify(broken)).toBe('manifest_invalid');
});

it("takes a verification's parts as the objects in order, with only their keys and sizes, and keeps its codes", () => {
  const parts = [
    { key: `${PREFIX}a/00001.ndjson.gz`, bytes: 10, rows: 1, sha256: '0'.repeat(64) },
    { key: `${PREFIX}b/00001.ndjson.gz`, bytes: 0, rows: 0, sha256: '1'.repeat(64) },
  ];
  expect(partObjects(parts)).toEqual([
    { key: `${PREFIX}a/00001.ndjson.gz`, bytes: 10 },
    { key: `${PREFIX}b/00001.ndjson.gz`, bytes: 0 },
  ]);
  expect(partObjects([])).toEqual([]);
  expect(partObjects('too_many_parts')).toBe('too_many_objects');
  expect(partObjects('manifest_invalid')).toBe('manifest_invalid');
});

it('guards a JSON object and a count', () => {
  expect([{}, { a: 1 }, []].every(isRecord)).toBe(true);
  expect([null, undefined, 'x', 1].some(isRecord)).toBe(false);
  expect([0, 1, Number.MAX_SAFE_INTEGER].every(isCount)).toBe(true);
  expect([-1, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 1].some(isCount)).toBe(false);
});

it("adds the evidence files a manifest names after its tables' parts, shared with other backups", () => {
  const source = evidenceSource('app-backup-v1');
  const manifest = {
    format: 'app-backup-v1',
    tables: [{ name: 'days', parts: [{ key: `${PREFIX}days/00001.ndjson.gz`, bytes: 10 }] }],
    evidence: { root: 'evidence/', objects: [{ key: 'days/1.gz', bytes: 5 }], missing: [] },
  };
  expect(source.objects(JSON.stringify(manifest), PREFIX)).toEqual([
    { key: `${PREFIX}days/00001.ndjson.gz`, bytes: 10 },
    { key: 'evidence/days/1.gz', bytes: 5, shared: true },
  ]);
  expect(source.shared(JSON.stringify(manifest))).toEqual(new Set(['evidence/days/1.gz']));
  const bare = JSON.stringify({ ...manifest, evidence: undefined });
  expect(source.objects(bare, PREFIX)).toHaveLength(1);
  expect(source.shared(bare)).toEqual(new Set());
  for (const evidence of [
    null,
    { root: 'other/', objects: [] },
    { root: 'evidence/', objects: [{ key: 1, bytes: 1 }] },
  ]) {
    expect(source.objects(JSON.stringify({ ...manifest, evidence }), PREFIX)).toBe('manifest_invalid');
    expect(source.shared(JSON.stringify({ ...manifest, evidence }))).toEqual(new Set());
  }
});
