#!/usr/bin/env node
// The values of the Worker "model-router" that are never committed to ../wrangler.toml, added at deploy time by the
// shared core (tools/cloud-config/worker-deploy.mjs: the rules, the commands and why they refuse):
//
// - with `wrangler deploy --var NAME:value`: BUILD_SHA (the commit) and MAINTENANCE_MODE (the GitHub variable
//   MODEL_ROUTER_MAINTENANCE_MODE, exactly "true" or "false");
// - with `--secrets-file`: the complete MODEL_ROUTER_WORKER_SECRETS map, which holds the owner and the optional aliases.
//   The provider keys are the owner's own (`wrangler secret put` from their machine): a map that names one is refused.
//
// A real deploy needs the real D1 id and Access AUD committed; a `wrangler deploy --dry-run` (CI's bundle check) needs
// neither. The wrapper lives in tools/ (.github/scripts/drift_desired.py WRAPPER_EXCEPTIONS).
//
// .github/scripts/test_wrangler_configs.py reads the next lines: every CI step that runs `exec` or `secrets` must set
// each input of that mode (Actions sets GITHUB_* itself).
// deploy-vars-inputs exec: GITHUB_SHA MODEL_ROUTER_MAINTENANCE_MODE
// deploy-vars-inputs secrets: MODEL_ROUTER_WORKER_SECRETS
import { BUILD_SHA, workerDeploy } from '../../tools/cloud-config/worker-deploy.mjs';

const deploy = workerDeploy(import.meta.url, {
  worker: 'model-router',
  injected: [
    BUILD_SHA,
    { name: 'MAINTENANCE_MODE', from: 'MODEL_ROUTER_MAINTENANCE_MODE', kind: 'toggle', pattern: /^(?:true|false)$/ },
  ],
  owner: null,
  guard: { database_id: 'required', ACCESS_AUDIENCE: 'required' },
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
