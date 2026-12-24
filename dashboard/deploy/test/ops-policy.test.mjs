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
const SPLITS = '{"splits":{"private/demo":["README.md","web"]},"version":1}';
const SIGNALS = JSON.stringify({
  cards: [{ source: 'demo-one', code: 'synthetic_idle', name: '演示', loss: 'nothing', repair: 'self' }],
  version: 1,
});
const VALUES = [
  'Asia/Tokyo',
  'synthetic_refresh',
  'synthetic/guarded',
  'R-mail-hero-41',
  'private/demo',
  'synthetic_idle',
];

/** The policy text with its hash recomputed, as the generator writes it (the sorted keys put `sha256` before `status`). */
function rehash(text) {
  const body = text.replace(/,"sha256":"[0-9a-f]{64}"/, '');
  const sha = createHash('sha256').update(body).digest('hex');
  return body.replace(',"status":', `,"sha256":"${sha}","status":`);
}

/** A rule of the private registration's synthetic app, inserted in canonical form. */
const PRIVATE_RULE = POLICY.replace(
  '"rules":[',
  '"rules":[{"app":"demo-one","disposition":{"hint":"Synthetic: the private app\'s own step.",' +
    '"kind":"needs_owner","plan":"code_change"},"id":"R-demo-one-1","security":false,"signals":["synthetic_private"],"source":"demo-one"},',
);

function run(args) {
  return spawnSync(NODE_EXECUTABLE, [CLI, ...args], { env: {}, encoding: 'utf8' });
}

function check(policyFile, catalogFile, splitsFile, signalsFile) {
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
    if (splitsFile !== undefined) {
      const splitsPath = join(directory, 'fix-splits.json');
      writeFileSync(splitsPath, splitsFile, { mode: 0o600 });
      args.push(splitsPath);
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
  assert.equal(check(rehash(PRIVATE_RULE), CATALOG).status, 0);
  const all = check(rehash(PRIVATE_RULE), CATALOG, SPLITS, SIGNALS);
  assert.equal(all.status, 0, all.stderr);
  quiet(all);
  for (const [file, catalog, code = 'OPS_POLICY_INVALID', splits, signals] of [
    [null, undefined],
    ['', undefined],
    [rehash(PRIVATE_RULE), undefined],
    [POLICY, '{"invalid":true}', 'PRIVATE_CATALOG_INVALID'],
    [POLICY, '', 'PRIVATE_CATALOG_INVALID'],
    [POLICY, CATALOG.padEnd(32 * 1024 + 1), 'PRIVATE_CATALOG_TOO_LARGE'],
    [POLICY, CATALOG, 'FIX_SPLITS_INVALID', ''],
    [POLICY, CATALOG, 'FIX_SPLITS_INVALID', SPLITS.replace('README.md', '../README.md')],
    [POLICY, CATALOG, 'FIX_SPLITS_INVALID', SPLITS.padEnd(256 * 1024 + 1)],
    [POLICY, CATALOG, 'PRIVATE_SIGNALS_INVALID', SPLITS, ''],
    [POLICY, CATALOG, 'PRIVATE_SIGNALS_INVALID', SPLITS, SIGNALS.replace('demo-one', 'mail-hero')],
    // A changed value without its hash, an operation whose tier is not the app's, an unknown field.
    [POLICY.replace('"max_minutes":17', '"max_minutes":18'), undefined],
    [rehash(POLICY.replace('"tier":"T2","undo":"manual"', '"tier":"T1","undo":"manual"')), undefined],
    [rehash(POLICY.replace('"version":1}', '"version":1,"zz_synthetic":1}')), undefined],
    [POLICY.replace('"lease":{"max_minutes":17}', '"lease":{"max_minutes":17,"extra":1}'), undefined],
    [`${POLICY}\n`, undefined],
  ]) {
    const result = check(file, catalog, splits, signals);
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), code);
    assert.equal(result.stdout, '');
    quiet(result);
  }
  assert.equal(run(['--check']).status, 2);
  assert.equal(run([]).status, 2);
  assert.equal(run(['synthetic-secrets.json', 'synthetic-policy.json']).status, 2);
});
