#!/usr/bin/env node
// Home validates the ops policy compiled from its selected private source before deployment, with its own parser and
// registry (the private registration the previous step attached included), and adds it to the secrets map compressed
// (gzip in base64) as the ordered parts OPS_POLICY_00 to OPS_POLICY_23 (Cloudflare caps each variable at 5 KB), every
// one of them so that no older part survives the deploy, replacing any older value. Bazel bundles this script with Home's parser into the
// checked release archive.
//
//   node ../.compiled/tools/ops-policy.mjs "$RUNNER_TEMP/home-secrets.json" "$RUNNER_TEMP/ops-policy.json"
//   node tools/ops-policy.mjs --check "$RUNNER_TEMP/ops-policy.json" ["$RUNNER_TEMP/private-catalog.json"]
//
// The second form only checks (the pull request gate): nothing is written. Diagnostics are the fixed
// OPS_POLICY_INVALID; no supplied value or secret is ever printed.
import { readFileSync, writeFileSync } from 'node:fs';
import home from '../../tools/cloud-config/secrets/home.json' with { type: 'json' };
import {
  decodeOpsPolicy,
  encodeOpsPolicy,
  joinOpsPolicy,
  OPS_POLICY_CHUNK_NAMES,
  OPS_POLICY_ERROR,
  parseOpsPolicy,
  splitOpsPolicy,
} from '../worker/src/ops-policy.ts';
import { homeCatalog, joinPrivateCatalog } from '../worker/src/private-catalog.ts';
import { fitsWorkerSecret } from './worker-secret-size.mjs';

/** Home's materialized secrets with the policy added, or null when there is none to add. */
async function attach(secrets, raw) {
  // The registration the previous step wrote in its parts.
  const registry = homeCatalog(
    secrets !== null && typeof secrets === 'object' ? joinPrivateCatalog(secrets) : undefined,
  ).registry;
  if (raw === undefined || raw === '') {
    const carried = secrets !== null && typeof secrets === 'object' ? joinOpsPolicy(secrets) : undefined;
    if (carried !== undefined) await parseOpsPolicy(await decodeOpsPolicy(carried), registry);
    return null;
  }
  await parseOpsPolicy(raw, registry);
  // Only the file deploy-vars.mjs wrote for Home: its declared names, each a value one Worker secret holds.
  const { required, optional } = home;
  const valid =
    secrets !== null &&
    typeof secrets === 'object' &&
    !Array.isArray(secrets) &&
    required.every((name) => Object.hasOwn(secrets, name)) &&
    Object.entries(secrets).every(
      ([name, value]) => (required.includes(name) || optional.includes(name)) && fitsWorkerSecret(value),
    );
  if (!valid) throw new Error(OPS_POLICY_ERROR);
  const parts = splitOpsPolicy(await encodeOpsPolicy(raw));
  if (!Object.values(parts).every(fitsWorkerSecret)) throw new Error(OPS_POLICY_ERROR);
  const others = Object.fromEntries(Object.entries(secrets).filter(([name]) => !OPS_POLICY_CHUNK_NAMES.includes(name)));
  return { ...others, ...parts };
}

/** The file's text, which must be nonempty. */
function nonempty(path) {
  const text = readFileSync(path, 'utf8');
  if (!text) throw new Error(OPS_POLICY_ERROR);
  return text;
}

const args = process.argv.slice(2);
const check = args[0] === '--check';
const [first, second, ...extra] = check ? args.slice(1) : args;
if (!first || extra.length) {
  console.error(
    'Usage: ops-policy.mjs <secrets file> [policy file] | ops-policy.mjs --check <policy file> [catalogue file]',
  );
  process.exit(2);
}
try {
  if (check) {
    const catalogue = second === undefined ? undefined : nonempty(second);
    const raw = nonempty(first);
    await parseOpsPolicy(raw, homeCatalog(catalogue).registry);
    // As the release cuts it: a policy that needs more Worker secrets than Home has fails here, not in the release.
    if (!Object.values(splitOpsPolicy(await encodeOpsPolicy(raw))).every(fitsWorkerSecret))
      throw new Error(OPS_POLICY_ERROR);
    console.log("Ops policy checked against Home's parser, registry and secret split (values not printed).");
  } else {
    const raw = second === undefined ? process.env.OPS_POLICY : nonempty(second);
    const secrets = await attach(JSON.parse(readFileSync(first, 'utf8')), raw);
    if (secrets) {
      // Rewriting the owner-only file in place keeps its mode.
      writeFileSync(first, JSON.stringify(secrets, null, 2) + '\n');
      console.log('Ops policy added to the Worker secrets file (values not printed).');
    }
  }
} catch {
  console.error(OPS_POLICY_ERROR);
  process.exitCode = 1;
}
