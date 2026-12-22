#!/usr/bin/env node
// The values of the Worker "traces" that are never committed to ../wrangler.toml, added at deploy time by the shared
// core (tools/cloud-config/worker-deploy.mjs: the rules, the commands and why they refuse):
//
// - with `wrangler deploy --var NAME:value`: BUILD_SHA (the commit);
// - with `--secrets-file`: the digest of the exporters' token, which is derived from the Fleet report key
//   (tools/cloud-config/trace-export.mjs). The Worker never holds the token or the key. While the key changes,
//   INGEST_TOKEN_SHA256_PREVIOUS is derived from the key being replaced, so an exporter keeps its access until it has
//   the new token; unset, that slot is cleared at the next deploy.
//
// The Worker has no owner login: Home asks it over a service binding, and its one public route takes the token.
//
// .github/scripts/test_wrangler_configs.py reads the next lines: every CI step that runs `exec` or `secrets` must set
// each input of that mode (Actions sets GITHUB_* itself).
// deploy-vars-inputs exec: GITHUB_SHA
// deploy-vars-inputs secrets: FLEET_REPORT_HMAC_KEY FLEET_REPORT_HMAC_KEY_PREVIOUS
import { ingestDigest, REPORT_KEY } from '../../tools/cloud-config/trace-export.mjs';
import { BUILD_SHA, workerDeploy } from '../../tools/cloud-config/worker-deploy.mjs';

const deploy = workerDeploy(import.meta.url, {
  worker: 'traces',
  injected: [BUILD_SHA],
  owner: false,
  derived: [
    { name: 'INGEST_TOKEN_SHA256', from: 'FLEET_REPORT_HMAC_KEY', pattern: REPORT_KEY, derive: ingestDigest },
    {
      name: 'INGEST_TOKEN_SHA256_PREVIOUS',
      from: 'FLEET_REPORT_HMAC_KEY_PREVIOUS',
      pattern: REPORT_KEY,
      derive: ingestDigest,
      clear: true,
    },
  ],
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
