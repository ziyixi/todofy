#!/usr/bin/env node
// The values of the Worker "todofy" (the gateway) that are never committed to ../wrangler.toml, added at deploy time by
// the shared core (tools/cloud-config/worker-deploy.mjs: the rules, the commands and why they refuse):
//
// - with `wrangler deploy --var NAME:value`: the switch MAINTENANCE_MODE (a GitHub environment variable, the same one
//   the core's wrapper reads, so both Workers always state one value) and BUILD_SHA (the commit);
// - with `--secrets-file`: the owner's Access emails ACCESS_OWNER and ACCESS_OWNER_ALIASES, over the optional
//   TODOFY_WORKER_SECRETS map.
//
// .github/scripts/test_wrangler_configs.py reads the next lines: every CI step that runs `exec` or `secrets` must set
// each input of that mode (Actions sets GITHUB_* itself).
// deploy-vars-inputs exec: TODOFY_MAINTENANCE_MODE GITHUB_SHA
// deploy-vars-inputs secrets: TODOFY_ACCESS_OWNER TODOFY_ACCESS_OWNER_ALIASES
import { BUILD_SHA, workerDeploy } from '../../../tools/cloud-config/worker-deploy.mjs';

const deploy = workerDeploy(import.meta.url, {
  worker: 'todofy',
  injected: [
    { name: 'MAINTENANCE_MODE', from: 'TODOFY_MAINTENANCE_MODE', kind: 'toggle', pattern: /^(?:true|false)$/ },
    BUILD_SHA,
  ],
  owner: 'TODOFY_ACCESS_OWNER',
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
