#!/usr/bin/env node
// The values of the Worker "todofy-core" that are never committed to ../wrangler.toml, added at deploy time by the shared
// core (tools/cloud-config/worker-deploy.mjs: the rules, the commands and why they refuse):
//
// - with `wrangler deploy --var NAME:value`: the operational switches MAINTENANCE_MODE and PROCESSING_PAUSED (GitHub
//   environment variables; a release restates them and never overwrites them) and BUILD_SHA (the commit). Each switch is
//   the deployment's hard bound: a runtime hold an ops.catalog.v1 operation sets (pause_processing) only adds to it and
//   never lifts it (contracts/ops-v1 IMPLEMENTATION.md §1);
// - with `--secrets-file`: the TODOFY_CORE_WORKER_SECRETS map, whose retired keys are dropped, never uploaded
//   (tools/cloud-config/worker-secrets.mjs RETIRED). The core has no personal value and no owner login: only the gateway
//   (../gateway) calls it.
//
// .github/scripts/test_wrangler_configs.py reads the next line: every CI step that runs `exec` must set each input of
// that mode (Actions sets GITHUB_* itself).
// deploy-vars-inputs exec: TODOFY_MAINTENANCE_MODE TODOFY_PROCESSING_PAUSED GITHUB_SHA
import { BUILD_SHA, workerDeploy } from '../../tools/cloud-config/worker-deploy.mjs';

const FLAG = /^(?:true|false)$/;

const deploy = workerDeploy(import.meta.url, {
  worker: 'todofy-core',
  injected: [
    { name: 'MAINTENANCE_MODE', from: 'TODOFY_MAINTENANCE_MODE', kind: 'toggle', pattern: FLAG },
    { name: 'PROCESSING_PAUSED', from: 'TODOFY_PROCESSING_PAUSED', kind: 'toggle', pattern: FLAG },
    BUILD_SHA,
  ],
  owner: false,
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
