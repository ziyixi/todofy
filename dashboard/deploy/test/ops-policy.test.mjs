import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The bundle //dashboard:ops_policy_cli, run as the pull request gate runs it, on the synthetic compiled policy
// (worker/test/fixtures/ops-policy.json: none of its values is the private one).
const NODE_EXECUTABLE = process.env.JS_BINARY__NODE_BINARY ?? process.execPath;
const CLI = fileURLToPath(new URL('../../tools/ops-policy.mjs', import.meta.url));
const POLICY = readFileSync(new URL('../../worker/test/fixtures/ops-policy.json', import.meta.url), 'utf8');
const CATALOG = readFileSync(new URL('../../worker/test/fixtures/private-catalog.json', import.meta.url), 'utf8');
const SIGNALS = JSON.stringify({
  cards: [{ source: 'demo-one', code: 'synthetic_idle', name: '演示', loss: 'nothing', repair: 'self' }],
  version: 1,
});
const VALUES = ['Asia/Tokyo', 'synthetic_refresh', 'synthetic/guarded', 'synthetic_idle'];

/** The policy text with its hash recomputed, as the generator writes it (the sorted keys put `sha256` before `status`). */
function rehash(text) {
  const body = text.replace(/,"sha256":"[0-9a-f]{64}"/, '');
  const sha = createHash('sha256').update(body).digest('hex');
  return body.replace(',"status":', `,"sha256":"${sha}","status":`);
}

/** An operation that answers a signal of the private registration's synthetic app, which Home knows only from it. */
const PRIVATE_SOURCE = POLICY.replace('"source":"mail-hero"', '"source":"demo-one"');

function run(args) {
  return spawnSync(NODE_EXECUTABLE, [CLI, ...args], { env: {}, encoding: 'utf8' });
}

function check(policyFile, catalogFile, signalsFile) {
  const directory = mkdtempSync(join(tmpdir(), 'ops-policy-check-'));
  try {
    const policyPath = join(directory, 'ops-policy.json');
    if (policyFile !== null) writeFileSync(policyPath, policyFile, { mode: 0o600 });
    const args = ['--check', policyPath];
    if (catalogFile !== undefined) {
      const catalogPath = join(directory, 'private-catalog.json');
      writeFileSync(catalogPath, catalogFile, { mode: 0o600 });
      args.push(catalogPath);
    }
    if (signalsFile !== undefined) {
      const signalsPath = join(directory, 'private-signals.json');
      writeFileSync(signalsPath, signalsFile, { mode: 0o600 });
      args.push(signalsPath);
    }
    return run(args);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function quiet(result) {
  for (const value of VALUES) assert.ok(!(result.stdout + result.stderr).includes(value), 'a value was printed');
}

test('the gate checks a compiled policy and its private registration without writing or printing a value', () => {
  const valid = check(POLICY);
  assert.equal(valid.status, 0, valid.stderr);
  quiet(valid);
  assert.equal(check(rehash(PRIVATE_SOURCE), CATALOG).status, 0);
  const all = check(rehash(PRIVATE_SOURCE), CATALOG, SIGNALS);
  assert.equal(all.status, 0, all.stderr);
  quiet(all);
  for (const [file, catalog, code = 'OPS_POLICY_INVALID', signals] of [
    [null, undefined],
    ['', undefined],
    [rehash(PRIVATE_SOURCE), undefined],
    [POLICY, '{"invalid":true}', 'PRIVATE_CATALOG_INVALID'],
    [POLICY, '', 'PRIVATE_CATALOG_INVALID'],
    [POLICY, CATALOG.padEnd(32 * 1024 + 1), 'PRIVATE_CATALOG_TOO_LARGE'],
    [POLICY, CATALOG, 'PRIVATE_SIGNALS_INVALID', ''],
    [POLICY, CATALOG, 'PRIVATE_SIGNALS_INVALID', SIGNALS.replace('demo-one', 'mail-hero')],
    // A changed value without its hash, an operation whose tier is not the app's, an unknown field.
    [POLICY.replace('"shelve_max_days":6', '"shelve_max_days":7'), undefined],
    [rehash(POLICY.replace('"tier":"T2","undo":"manual"', '"tier":"T1","undo":"manual"')), undefined],
    [rehash(POLICY.replace('"version":1}', '"version":1,"zz_synthetic":1}')), undefined],
    [
      rehash(
        POLICY.replace('"fix_run":{"item_lock_max_minutes":95', '"fix_run":{"extra":1,"item_lock_max_minutes":95'),
      ),
      undefined,
    ],
    [`${POLICY}\n`, undefined],
  ]) {
    const result = check(file, catalog, signals);
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), code);
    assert.equal(result.stdout, '');
    quiet(result);
  }
  assert.equal(run(['--check']).status, 2);
  assert.equal(run([]).status, 2);
  assert.equal(run(['synthetic-secrets.json', 'synthetic-policy.json']).status, 2);
});
