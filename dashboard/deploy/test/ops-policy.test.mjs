import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

// The bundle the release archive ships (//dashboard:ops_policy_cli), run as the release step and the pull request gate
// run it, on the synthetic compiled policy (worker/test/fixtures/ops-policy.json: none of its values is the private one).
// The release writes the policy gzipped in base64 as the ordered secrets OPS_POLICY_00 to OPS_POLICY_23, at most 4 KiB
// each, every one of them, the unused ones a single space; no secret value it writes or keeps is over Cloudflare's 5 KB.
const NODE_EXECUTABLE = process.env.JS_BINARY__NODE_BINARY ?? process.execPath;
const CLI = fileURLToPath(new URL('../../tools/ops-policy.mjs', import.meta.url));
const POLICY = readFileSync(new URL('../../worker/test/fixtures/ops-policy.json', import.meta.url), 'utf8');
const CATALOG = readFileSync(new URL('../../worker/test/fixtures/private-catalog.json', import.meta.url), 'utf8');
// Synthetic values only.
const SECRETS = { ACCESS_OWNER: 'owner@example.org', CF_ANALYTICS_TOKEN: 'synthetic-analytics-value' };
const VALUES = ['Asia/Tokyo', 'synthetic_refresh', 'synthetic/guarded', 'R-mail-hero-41', ...Object.values(SECRETS)];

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

const CHUNK_NAMES = Array.from({ length: 24 }, (_, index) => `OPS_POLICY_${String(index).padStart(2, '0')}`);
const CHUNK_BYTES = 4096;
const WORKER_SECRET_MAX_BYTES = 5120;

/**
 * An ASCII policy text cut as releases cut it before they compressed it: 4 KiB slices in order, the names left over one
 * space. Home still reads such parts, so a release without a policy file keeps them.
 */
function parts(text) {
  return Object.fromEntries(
    CHUNK_NAMES.map((name, index) => [name, text.slice(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES) || ' ']),
  );
}

/** The release's parts of `file` joined up to the first unused one, base64 decoded and gunzipped. */
function decoded(file) {
  const used = [];
  for (const name of CHUNK_NAMES) {
    if (file[name] === ' ') break;
    used.push(file[name]);
  }
  return gunzipSync(Buffer.from(used.join(''), 'base64')).toString('utf8');
}

/** Asserts that `file` is `secrets` with every part of the policy `text` as the release writes it. */
function written(file, secrets, text) {
  const values = CHUNK_NAMES.map((name) => file[name]);
  assert.deepEqual(Object.fromEntries(Object.entries(file).filter(([name]) => !CHUNK_NAMES.includes(name))), secrets);
  assert.ok(values.every((value) => typeof value === 'string' && Buffer.byteLength(value) <= CHUNK_BYTES));
  assert.ok(values.every((value) => value === ' ' || /^[A-Za-z0-9+/=]+$/.test(value)));
  const used = values.filter((value) => value !== ' ');
  assert.ok(used.length >= 1);
  assert.deepEqual(values.slice(used.length), Array(CHUNK_NAMES.length - used.length).fill(' '));
  assert.equal(decoded(file), text);
}

/**
 * The synthetic policy with `count` synthetic Mail Hero rules more, each with a long hint (canonical, rehashed): one
 * letter repeated, or letters a seeded generator picks, which gzip cannot shrink much.
 */
function padded(count, varied = false) {
  let seed = 7;
  const letter = () => {
    seed = (seed * 48271) % 2147483647;
    return 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'[seed % 52];
  };
  const hint = () => (varied ? Array.from({ length: 480 }, letter).join('') : 'S'.repeat(300));
  const rules = Array.from(
    { length: count },
    (_, n) =>
      `{"app":"mail-hero","disposition":{"hint":"${hint()}","kind":"needs_owner",` +
      `"plan":"code_change"},"id":"R-mail-hero-${String(100 + n)}","security":false,"signals":["synthetic_${String(n)}"],"source":"mail-hero"},`,
  );
  return rehash(POLICY.replace('"rules":[', `"rules":[${rules.join('')}`));
}

function run(args, env = {}) {
  return spawnSync(NODE_EXECUTABLE, [CLI, ...args], { env, encoding: 'utf8' });
}

function attach(raw, secrets = SECRETS, policyFile) {
  const directory = mkdtempSync(join(tmpdir(), 'ops-policy-'));
  try {
    const path = join(directory, 'home-secrets.json');
    writeFileSync(path, JSON.stringify(secrets), { mode: 0o600 });
    const args = [path];
    if (policyFile !== undefined) {
      const policyPath = join(directory, 'ops-policy.json');
      if (policyFile !== null) writeFileSync(policyPath, policyFile, { mode: 0o600 });
      args.push(policyPath);
    }
    const result = run(args, raw === undefined ? {} : { OPS_POLICY: raw });
    return { ...result, file: JSON.parse(readFileSync(path, 'utf8')), mode: statSync(path).mode & 0o777 };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function check(policyFile, catalogFile) {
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
    return run(args);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function quiet(result) {
  for (const value of VALUES) assert.ok(!(result.stdout + result.stderr).includes(value), 'a value was printed');
}

test('a valid policy is added to the owner-only secrets file without printing any value', () => {
  const result = attach(undefined, SECRETS, POLICY);
  assert.equal(result.status, 0, result.stderr);
  written(result.file, SECRETS, POLICY);
  assert.equal(result.mode, 0o600);
  quiet(result);
});

test('a policy over one secret is compressed into parts of at most 4 KiB that join and expand to it', () => {
  // Repeated words shrink: twenty-five times the twenty-four parts' raw bound would once have been refused.
  const repetitive = padded(250);
  assert.ok(Buffer.byteLength(repetitive) > CHUNK_NAMES.length * CHUNK_BYTES);
  const small = attach(undefined, SECRETS, repetitive);
  assert.equal(small.status, 0, small.stderr);
  written(small.file, SECRETS, repetitive);
  const policy = padded(30, true);
  assert.ok(Buffer.byteLength(policy) > WORKER_SECRET_MAX_BYTES);
  const result = attach(undefined, SECRETS, policy);
  assert.equal(result.status, 0, result.stderr);
  written(result.file, SECRETS, policy);
  assert.ok(CHUNK_NAMES.filter((name) => result.file[name] !== ' ').length >= 2);
  // The parts it wrote are what a later release without a policy file finds in the map, and checks the same way.
  const kept = attach(undefined, result.file);
  assert.equal(kept.status, 0, kept.stderr);
  assert.deepEqual(kept.file, result.file);
  // A policy that needs more than the twenty-four parts even compressed is refused.
  const over = attach(undefined, SECRETS, padded(300, true));
  assert.equal(over.status, 1);
  assert.equal(over.stderr.trim(), 'OPS_POLICY_INVALID');
  assert.deepEqual(over.file, SECRETS);
});

test('a smaller policy overwrites every part of a larger one, the unused ones with a space', () => {
  const larger = attach(undefined, SECRETS, padded(30, true));
  assert.equal(larger.status, 0, larger.stderr);
  assert.notEqual(larger.file.OPS_POLICY_01, ' ');
  const result = attach(undefined, larger.file, POLICY);
  assert.equal(result.status, 0, result.stderr);
  written(result.file, SECRETS, POLICY);
  assert.equal(result.file.OPS_POLICY_01, ' ');
});

test('a secrets file with a value over the Worker variable bound is refused before the deploy', () => {
  const big = 'x'.repeat(WORKER_SECRET_MAX_BYTES + 1);
  for (const secrets of [
    { ...SECRETS, PRIVATE_CATALOG: big },
    { ...SECRETS, ACCESS_OWNER_ALIASES: 'é'.repeat(2561) },
  ]) {
    const result = attach(undefined, secrets, POLICY);
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), 'OPS_POLICY_INVALID');
    assert.deepEqual(result.file, secrets);
  }
  // At the bound it is kept.
  const fits = { ...SECRETS, ACCESS_OWNER_ALIASES: 'x'.repeat(WORKER_SECRET_MAX_BYTES) };
  assert.equal(attach(undefined, fits, POLICY).status, 0);
});

test('the selected source file replaces older environment and map values', () => {
  const secrets = {
    ...SECRETS,
    OPS_POLICY_00: '{"invalid":"synthetic-private-value"}',
    OPS_POLICY_01: 'synthetic-stale-part',
  };
  const result = attach('synthetic-invalid-environment', secrets, POLICY);
  assert.equal(result.status, 0, result.stderr);
  written(result.file, SECRETS, POLICY);
  assert.ok(!(result.stdout + result.stderr).includes('synthetic-'));
});

test('a missing, empty or invalid source file fails without using an older policy', () => {
  const secrets = { ...SECRETS, ...parts(POLICY) };
  for (const file of [null, '', ' ', `${POLICY}\n`, '{"invalid":"synthetic-private-value"}']) {
    const result = attach(POLICY, secrets, file);
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), 'OPS_POLICY_INVALID');
    assert.equal(result.stdout, '');
    assert.deepEqual(result.file, secrets);
  }
});

test('no policy leaves the secrets file as it is', () => {
  for (const raw of [undefined, '']) {
    const result = attach(raw);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.file, SECRETS);
    assert.equal(result.stdout + result.stderr, '');
  }
});

test("a policy Home's parser refuses fails the release step before the deploy", () => {
  for (const file of [
    // A changed value without its hash, an operation whose tier is not the app's, an unknown field.
    POLICY.replace('"max_minutes":17', '"max_minutes":18'),
    rehash(POLICY.replace('"tier":"T2","undo":"manual"', '"tier":"T1","undo":"manual"')),
    rehash(POLICY.replace('"version":1}', '"version":1,"zz_synthetic":1}')),
    // A rule of the private app without the private registration that declares it.
    rehash(PRIVATE_RULE),
  ]) {
    const result = attach(undefined, SECRETS, file);
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), 'OPS_POLICY_INVALID');
    assert.equal(result.stdout, '');
    assert.deepEqual(result.file, SECRETS);
    quiet(result);
  }
});

test('the registry includes the private registration attached before it', () => {
  const secrets = { ...SECRETS, PRIVATE_CATALOG: CATALOG };
  const result = attach(undefined, secrets, rehash(PRIVATE_RULE));
  assert.equal(result.status, 0, result.stderr);
  written(result.file, secrets, rehash(PRIVATE_RULE));
  // An invalid registration refuses the policy too, with the policy's own code.
  const broken = attach(undefined, { ...SECRETS, PRIVATE_CATALOG: '{"invalid":true}' }, POLICY);
  assert.equal(broken.status, 1);
  assert.equal(broken.stderr.trim(), 'OPS_POLICY_INVALID');
});

test("only Home's declared secrets file is rewritten", () => {
  for (const secrets of [
    { ACCESS_OWNER: 'owner@example.org' },
    { ...SECRETS, OTHER: 'synthetic-value' },
    { ...SECRETS, ACCESS_OWNER: '' },
    [],
  ]) {
    const result = attach(undefined, secrets, POLICY);
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), 'OPS_POLICY_INVALID');
    assert.deepEqual(result.file, secrets);
  }
});

test('a policy the Worker secrets map carried is deployed as it is, so it is checked the same way', () => {
  // Parts as releases wrote them before they compressed the policy are read too.
  const kept = attach(undefined, { ...SECRETS, ...parts(POLICY) });
  assert.equal(kept.status, 0, kept.stderr);
  assert.deepEqual(kept.file, { ...SECRETS, ...parts(POLICY) });
  // An invalid text, a part after an unused one, a part over 4 KiB.
  for (const carried of [
    { OPS_POLICY_00: '{"invalid":"synthetic-private-value"}' },
    { OPS_POLICY_00: POLICY, OPS_POLICY_01: ' ', OPS_POLICY_02: 'synthetic-stale-part' },
    { OPS_POLICY_00: `${POLICY}${' '.repeat(CHUNK_BYTES)}` },
  ]) {
    const secrets = { ...SECRETS, ...carried };
    const result = attach(undefined, secrets);
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), 'OPS_POLICY_INVALID');
    assert.deepEqual(result.file, secrets);
    assert.ok(!(result.stdout + result.stderr).includes('synthetic'));
  }
});

test('the gate checks a compiled policy and its private registration without writing or printing a value', () => {
  const valid = check(POLICY);
  assert.equal(valid.status, 0, valid.stderr);
  quiet(valid);
  assert.equal(check(rehash(PRIVATE_RULE), CATALOG).status, 0);
  for (const [file, catalog] of [
    [null, undefined],
    ['', undefined],
    [rehash(PRIVATE_RULE), undefined],
    [POLICY, '{"invalid":true}'],
    [POLICY.replace('"lease":{"max_minutes":17}', '"lease":{"max_minutes":17,"extra":1}'), undefined],
  ]) {
    const result = check(file, catalog);
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), 'OPS_POLICY_INVALID');
    assert.equal(result.stdout, '');
  }
  assert.equal(run(['--check']).status, 2);
  assert.equal(run([]).status, 2);
});
