#!/usr/bin/env node
// Tasks production wrapper on the shared core (tools/cloud-config/worker-deploy.mjs): BUILD_SHA and BUILD_TREE as --var,
// and the secrets file from Tasks' own complete TASKS_WORKER_SECRETS map, which holds the owner (and any aliases) itself.
// The web bundle is stamped with the code tree its archive was built from, so the Worker answers BUILD_TREE in
// x-tasks-build (worker/src/http.ts) and a tab compares tree with tree (web/src/outdated.ts).
// A real deploy is refused while the committed D1 id or Access AUD is the all-zeros placeholder.
// deploy-vars-inputs exec: GITHUB_SHA BUILD_SOURCE_TREE
// deploy-vars-inputs secrets: TASKS_WORKER_SECRETS
import { BUILD_SHA, BUILD_TREE, workerDeploy } from '../../tools/cloud-config/worker-deploy.mjs';

const deploy = workerDeploy(import.meta.url, {
  worker: 'tasks',
  injected: [BUILD_SHA, BUILD_TREE],
  owner: null,
  guard: { database_id: 'zeros', ACCESS_AUDIENCE: 'zeros' },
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
