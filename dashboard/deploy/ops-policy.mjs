#!/usr/bin/env node
// Home validates the ops policy compiled from its selected private source before deployment, with its own parser and
// registry (the private registration the previous step attached included), and adds it to the secrets map as
// OPS_POLICY, replacing any older value. Bazel bundles this script with Home's parser into the checked release archive.
//
//   node ../.compiled/tools/ops-policy.mjs "$RUNNER_TEMP/home-secrets.json" "$RUNNER_TEMP/ops-policy.json"
//   node tools/ops-policy.mjs --check "$RUNNER_TEMP/ops-policy.json" ["$RUNNER_TEMP/private-catalog.json"]
//
// The second form only checks (the pull request gate): nothing is written. Diagnostics are the fixed
// OPS_POLICY_INVALID; no supplied value or secret is ever printed.
import { readFileSync, writeFileSync } from 'node:fs'
import specs from '../../tools/cloud-config/worker-secrets.json' with { type: 'json' }
import { OPS_POLICY_ERROR, parseOpsPolicy } from '../worker/src/ops-policy.ts'
import { homeCatalog } from '../worker/src/private-catalog.ts'

/** Home's materialized secrets with the policy added, or null when there is none to add. */
async function attach(secrets, raw) {
  const registry = homeCatalog(secrets?.PRIVATE_CATALOG).registry
  if (raw === undefined || raw === '') {
    if (secrets?.OPS_POLICY !== undefined) await parseOpsPolicy(secrets.OPS_POLICY, registry)
    return null
  }
  await parseOpsPolicy(raw, registry)
  // Only the file deploy-vars.mjs wrote for Home: its declared names, each a nonempty string.
  const { required, optional } = specs.home
  const valid = secrets !== null && typeof secrets === 'object' && !Array.isArray(secrets)
    && required.every((name) => Object.hasOwn(secrets, name))
    && Object.entries(secrets).every(([name, value]) => (required.includes(name) || optional.includes(name))
      && typeof value === 'string' && value.length > 0 && value.length <= 65536 && !value.includes('\0'))
  if (!valid) throw new Error(OPS_POLICY_ERROR)
  return { ...secrets, OPS_POLICY: raw }
}

/** The file's text, which must be nonempty. */
function nonempty(path) {
  const text = readFileSync(path, 'utf8')
  if (!text) throw new Error(OPS_POLICY_ERROR)
  return text
}

const args = process.argv.slice(2)
const check = args[0] === '--check'
const [first, second, ...extra] = check ? args.slice(1) : args
if (!first || extra.length) {
  console.error('Usage: ops-policy.mjs <secrets file> [policy file] | ops-policy.mjs --check <policy file> [catalogue file]')
  process.exit(2)
}
try {
  if (check) {
    const catalogue = second === undefined ? undefined : nonempty(second)
    await parseOpsPolicy(nonempty(first), homeCatalog(catalogue).registry)
    console.log('Ops policy checked against Home\'s parser and registry (values not printed).')
  } else {
    const raw = second === undefined ? process.env.OPS_POLICY : nonempty(second)
    const secrets = await attach(JSON.parse(readFileSync(first, 'utf8')), raw)
    if (secrets) {
      // Rewriting the owner-only file in place keeps its mode.
      writeFileSync(first, JSON.stringify(secrets, null, 2) + '\n')
      console.log('Ops policy added to the Worker secrets file (values not printed).')
    }
  }
} catch {
  console.error(OPS_POLICY_ERROR)
  process.exitCode = 1
}
