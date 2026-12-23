#!/usr/bin/env node
// The values of the Worker "memory" that are never committed to ../wrangler.toml, added at deploy time by the shared
// core (tools/cloud-config/worker-deploy.mjs: the rules, the commands and why they refuse):
//
// - with `wrangler deploy --var NAME:value`: BUILD_SHA (the commit);
// - with `--secrets-file`: the owner's addresses, which are Home's (app.toml identity_from): the release fills
//   MEMORY_ACCESS_OWNER(_ALIASES) from Home's identity secrets, and of Home's map (DASHBOARD_WORKER_SECRETS) only
//   ACCESS_OWNER and ACCESS_OWNER_ALIASES are taken (tools/cloud-config/secrets/memory.json).
//
// ../wrangler.toml holds the Access application's AUD: a real deploy is refused while it is missing, malformed or the
// all-zeros placeholder; a `wrangler deploy --dry-run` (CI's bundle check) is always allowed.
//
// .github/scripts/test_wrangler_configs.py reads the next lines: every CI step that runs `exec` or `secrets` must set
// each input of that mode (Actions sets GITHUB_* itself).
// deploy-vars-inputs exec: GITHUB_SHA
// deploy-vars-inputs secrets: MEMORY_ACCESS_OWNER MEMORY_ACCESS_OWNER_ALIASES DASHBOARD_WORKER_SECRETS
import { BUILD_SHA, workerDeploy } from '../../tools/cloud-config/worker-deploy.mjs';

const deploy = workerDeploy(import.meta.url, {
  worker: 'memory',
  injected: [BUILD_SHA],
  owner: 'MEMORY_ACCESS_OWNER',
  guard: { ACCESS_AUDIENCE: 'strict' },
});

export const {
  CONFIG,
  INJECTED,
  SettingError,
  injectedVars,
  wranglerArgs,
  generateSecrets,
  placeholderIn,
  writeSecrets,
  refusal,
  run,
} = deploy;

deploy.main();
