import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { loadBucket, saveBucket, wranglerThroughFiles } from '../wrangler-files.mts';

const root = mkdtempSync(join(tmpdir(), 'wrangler-files-'));
after(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A bucket over a map, listing one key a page. */
function bucket(objects: Map<string, Uint8Array>) {
  return {
    list: ({ cursor = '0' }: { cursor?: string } = {}) => {
      const keys = [...objects.keys()];
      const at = Number(cursor);
      return Promise.resolve({
        objects: keys.slice(at, at + 1).map((key) => ({ key })),
        truncated: at + 1 < keys.length,
        cursor: String(at + 1),
      });
    },
    get: (key: string) => {
      const bytes = objects.get(key);
      return Promise.resolve(bytes && { arrayBuffer: () => Promise.resolve(bytes.slice().buffer) });
    },
    put: (key: string, value: Uint8Array) => Promise.resolve(objects.set(key, new Uint8Array(value))),
  };
}

test('objects go from bucket to bucket through the files; only a manifest reaches the real wrangler', async () => {
  const real = join(root, 'wrangler');
  writeFileSync(real, `#!/bin/sh\necho "$@" >> ${root}/real.log\n`);
  chmodSync(real, 0o755);
  const run = (...args: string[]) => {
    const [command = '', ...prefix] = wranglerThroughFiles(join(root, 'files'), real).split(' ');
    return spawnSync(command, [...prefix, 'r2', 'object', ...args, '--local'], { encoding: 'utf8' });
  };
  const parts = new Map([
    ['backups/1/a.gz', new Uint8Array([0, 255])],
    ['latest.json', new Uint8Array([123, 125])],
  ]);
  await saveBucket(bucket(parts), join(root, 'files'), 'source');
  const got = join(root, 'got');
  for (const key of parts.keys()) {
    const copied = run('get', `source/${key}`, '--file', got);
    assert.equal(copied.status, 0, copied.stderr);
    assert.deepEqual(new Uint8Array(readFileSync(got)), parts.get(key));
    assert.equal(run('put', `target/${key}`, '--file', got, '--content-type', 'application/gzip').status, 0);
  }
  assert.notEqual(run('get', 'source/backups/1/lost.gz', '--file', got).status, 0);
  assert.notEqual(run('delete', 'source/backups/1/a.gz').status, 0);
  assert.equal(run('get', 'source/backups/1/manifest.json', '--file', got).status, 0);
  assert.equal(
    readFileSync(join(root, 'real.log'), 'utf8'),
    `r2 object get source/backups/1/manifest.json --file ${got} --local\n`,
  );
  const loaded = new Map<string, Uint8Array>();
  assert.equal(await loadBucket(bucket(loaded), join(root, 'files'), 'target'), 2);
  assert.deepEqual(loaded, parts);
});
