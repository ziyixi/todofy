// node --test tools/bundle-size/test/*.test.mjs (the Changes job). Synthetic directories only.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  UI_GUARD_GZIP_BYTES,
  WORKER_GUARD_RAW_BYTES,
  WORKER_LIMIT_RAW_BYTES,
  assetsJsSize,
  checkWorkerBundle,
  jsBudgetProblem,
  uiProblem,
  workerBundleSize,
  workerProblem,
} from '../bundle-size.mjs';

/** A directory with these files (a number is that many incompressible bytes, so gzip is about the raw size). */
function directory(files) {
  const dir = mkdtempSync(join(tmpdir(), 'bundle-size-'));
  for (const [name, bytes] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), typeof bytes === 'number' ? randomBytes(bytes) : bytes);
  }
  return dir;
}

function withDirectory(files, check) {
  const dir = directory(files);
  try {
    check(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs `check` with console.log and console.error captured. */
function captured(check) {
  const lines = { log: [], error: [] };
  const saved = { log: console.log, error: console.error };
  console.log = (line) => lines.log.push(line);
  console.error = (line) => lines.error.push(line);
  try {
    return { result: check(), ...lines };
  } finally {
    Object.assign(console, saved);
  }
}

test('a Worker bundle counts code and bundled prompt text, recursively, but no source map or README', () => {
  withDirectory(
    {
      'index.js': 'export default {}\n'.repeat(100),
      'index.js.map': 5000,
      'README.md': 'x',
      'chunks/a.mjs': 10,
      'b.wasm': 3,
      'priority.txt': 'read by priority',
    },
    (dir) => {
      const size = workerBundleSize(dir);
      assert.deepEqual(size.files, ['b.wasm', 'a.mjs', 'index.js', 'priority.txt']);
      assert.equal(size.raw, 'export default {}\n'.length * 100 + 10 + 3 + 'read by priority'.length);
      assert.ok(size.gzip > 0 && size.gzip < size.raw);
    },
  );
});

test('a UI counts the JavaScript directly in its assets directory only', () => {
  withDirectory({ 'index-a.js': 'const x = 1;\n'.repeat(200), 'index-b.css': 50_000, 'nested/c.js': 50_000 }, (dir) => {
    const size = assetsJsSize(dir);
    assert.deepEqual(size.files, ['index-a.js']);
    assert.equal(size.raw, 'const x = 1;\n'.length * 200);
    assert.ok(size.gzip < size.raw);
  });
});

test('the guards are shared and far from the platform limit', () => {
  assert.equal(WORKER_GUARD_RAW_BYTES, 16 * 1024 * 1024);
  assert.ok(WORKER_GUARD_RAW_BYTES <= WORKER_LIMIT_RAW_BYTES / 4);
  assert.equal(UI_GUARD_GZIP_BYTES, 2 * 1024 * 1024);
});

test('a Worker fails over the shared guard and without a module', () => {
  assert.equal(workerProblem({ raw: WORKER_GUARD_RAW_BYTES, files: ['index.js'] }), null);
  assert.match(workerProblem({ raw: WORKER_GUARD_RAW_BYTES + 1, files: ['index.js'] }) ?? '', /over the guard/);
  assert.match(workerProblem({ raw: 0, files: [] }) ?? '', /no bundled module/);
});

test('a UI fails over the shared guard and without JavaScript', () => {
  assert.equal(uiProblem({ gzip: UI_GUARD_GZIP_BYTES, files: ['a.js'] }), null);
  assert.match(uiProblem({ gzip: UI_GUARD_GZIP_BYTES + 1, files: ['a.js'] }) ?? '', /over the guard/);
  assert.match(uiProblem({ gzip: 0, files: [] }) ?? '', /no JavaScript/);
  assert.equal(jsBudgetProblem({ gzip: 10, files: ['a.js'] }), null);
  assert.match(jsBudgetProblem({ gzip: UI_GUARD_GZIP_BYTES + 1, files: ['a.js'] }) ?? '', /^the UI's JavaScript is /);
});

test('the check prints the sizes and exits 0, 1 over the guard, 2 without a directory', () => {
  withDirectory({ 'index.js': 4096 }, (dir) => {
    const fits = captured(() => checkWorkerBundle('App', dir));
    assert.equal(fits.result, 0);
    assert.match(
      fits.log.join('\n'),
      /^App's Worker bundle: 1 module\(s\), 4\.0 KiB raw, .* gzip \(guard 16384\.0 KiB raw\)\.$/,
    );
  });
  withDirectory({ 'index.js': WORKER_GUARD_RAW_BYTES + 1 }, (dir) => {
    const over = captured(() => checkWorkerBundle('App', dir));
    assert.equal(over.result, 1);
    assert.match(over.error.join('\n'), /^App's Worker bundle is .* over the guard/);
  });
  assert.equal(captured(() => checkWorkerBundle('App', undefined)).result, 2);
});
