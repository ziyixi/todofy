/** Reading a manifest for a copy (src/manifest.ts): its format, and its families' parts under the backup's prefix. */
import { expect, it } from 'vitest';
import { familyParts, manifestJson } from '../src/index.ts';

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
