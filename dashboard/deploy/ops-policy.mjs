#!/usr/bin/env node
// The pull request gate of the ops policy (private-check.yml): checks the policy compiled from the pinned private source
// with Home's own parser and registry (its private registration included), before the Settings workflow may write it to
// Home's D1 (push-settings.ts). Bazel bundles this script with Home's parser.
//
//   node tools/ops-policy.mjs --check "$RUNNER_TEMP/ops-policy.json" ["$RUNNER_TEMP/private-catalog.json"]
//
// Nothing is written. Diagnostics are the fixed OPS_POLICY_INVALID; no supplied value is ever printed.
import { readFileSync } from 'node:fs';
import { OPS_POLICY_ERROR, parseOpsPolicy } from '../worker/src/ops-policy.ts';
import { homeCatalog } from '../worker/src/private-catalog.ts';

/** The file's text, which must be nonempty. */
function nonempty(path) {
  const text = readFileSync(path, 'utf8');
  if (!text) throw new Error(OPS_POLICY_ERROR);
  return text;
}

const [option, policy, catalogue, ...extra] = process.argv.slice(2);
if (option !== '--check' || !policy || extra.length) {
  console.error('Usage: ops-policy.mjs --check <policy file> [catalogue file]');
  process.exit(2);
}
try {
  const registry = homeCatalog(catalogue === undefined ? undefined : nonempty(catalogue)).registry;
  await parseOpsPolicy(nonempty(policy), registry);
  console.log("Ops policy checked against Home's parser and registry (values not printed).");
} catch {
  console.error(OPS_POLICY_ERROR);
  process.exitCode = 1;
}
