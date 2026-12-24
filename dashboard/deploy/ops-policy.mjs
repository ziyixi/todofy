#!/usr/bin/env node
// The pull request gate of what Home reads of the pinned private source (private-check.yml), with Home's own parsers and
// before anything is published: the compiled ops policy with the registry (its private registration included), the
// private apps' split directories and the cards of their errors, which the Settings workflow writes to Home's D1
// (push-settings.ts). Bazel bundles
// this script with Home's parsers.
//
//   node tools/ops-policy.mjs --check "$RUNNER_TEMP/ops-policy.json" \
//     ["$RUNNER_TEMP/private-catalog.json" ["$RUNNER_TEMP/fix-splits.json" ["$RUNNER_TEMP/private-signals.json"]]]
//
// Nothing is written. Diagnostics are the fixed codes below; no supplied value is ever printed.
import { readFileSync } from 'node:fs';
import { FIX_SPLITS_ERROR, parseFixSplits } from '../worker/src/fix-splits.ts';
import { OPS_POLICY_ERROR, parseOpsPolicy } from '../worker/src/ops-policy.ts';
import { homeCatalog, PRIVATE_CATALOG_ERROR, PRIVATE_CATALOG_TOO_LARGE } from '../worker/src/private-catalog.ts';
import { PRIVATE_SIGNALS_ERROR, withPrivateSignals } from '../worker/src/private-signals.ts';

/** `parse` of the file's text, which must be nonempty; any failure but one of `codes` is the first of them. */
async function checked(path, parse, ...codes) {
  try {
    const text = readFileSync(path, 'utf8');
    if (!text) throw new Error(codes[0]);
    return await parse(text);
  } catch (error) {
    throw new Error(codes.includes(error.message) ? error.message : codes[0], { cause: error });
  }
}

const [option, policy, catalogue, splits, signals, ...extra] = process.argv.slice(2);
if (option !== '--check' || !policy || extra.length) {
  console.error('Usage: ops-policy.mjs --check <policy file> [catalogue file [fix splits file [signals file]]]');
  process.exit(2);
}
try {
  const { registry } =
    catalogue === undefined
      ? homeCatalog()
      : await checked(catalogue, homeCatalog, PRIVATE_CATALOG_ERROR, PRIVATE_CATALOG_TOO_LARGE);
  await checked(policy, (text) => parseOpsPolicy(text, registry), OPS_POLICY_ERROR);
  if (splits !== undefined) await checked(splits, parseFixSplits, FIX_SPLITS_ERROR);
  if (signals !== undefined)
    await checked(signals, (text) => withPrivateSignals(registry, text), PRIVATE_SIGNALS_ERROR);
  console.log("Ops policy checked against Home's parser and registry (values not printed).");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
