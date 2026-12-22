#!/usr/bin/env node
// The values of the Worker "ziyixi-notion-publish" that are never committed to ../wrangler.toml, added at deploy time by
// the shared core (tools/cloud-config/worker-deploy.mjs: the rules, the commands and why they refuse):
//
// - with `wrangler deploy --var NAME:value`: BUILD_SHA (the commit);
// - with `--secrets-file`: the complete WEBSITE_RELAY_WORKER_SECRETS map. Retired Notion inputs an older map still holds
//   are dropped, never uploaded (tools/cloud-config/worker-secrets.mjs RETIRED).
//
// The relay has no owner login: Home asks it over a service binding, and it has no public route.
//
// .github/scripts/test_wrangler_configs.py reads the next line: every CI step that runs `exec` must set each input of
// that mode (Actions sets GITHUB_* itself).
// deploy-vars-inputs exec: GITHUB_SHA
import { BUILD_SHA, workerDeploy } from '../../tools/cloud-config/worker-deploy.mjs';

const deploy = workerDeploy(import.meta.url, {
  worker: 'ziyixi-notion-publish',
  injected: [BUILD_SHA],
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
