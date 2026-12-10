#!/usr/bin/env node
// The relay Worker's deploy values, added by the shared core (tools/cloud-config/worker-deploy.mjs: the rules, the
// commands and why they refuse): BUILD_SHA (the commit) with `wrangler deploy --var`, and the optional complete
// WEBSITE_RELAY_WORKER_SECRETS map with `--secrets-file`. The relay has no owner login. Retired Notion inputs an older
// map still holds are dropped, never uploaded (tools/cloud-config/worker-secrets.mjs RETIRED).
// deploy-vars-inputs exec: GITHUB_SHA
import { BUILD_SHA, workerDeploy } from "../../../tools/cloud-config/worker-deploy.mjs";

const deploy = workerDeploy(import.meta.url, {
  worker: "ziyixi-notion-publish",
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
  writeSecrets,
  refusal,
  run,
} = deploy;

deploy.main();
