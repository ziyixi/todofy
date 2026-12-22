#!/usr/bin/env node
// The values of the Worker "books" that are never committed to ../wrangler.toml, added at deploy time by the shared
// core (tools/cloud-config/worker-deploy.mjs: the rules, the commands and why they refuse):
//
// - with `wrangler deploy --var NAME:value`: BUILD_SHA (the commit);
// - with `--secrets-file`: the owner's addresses, which are Home's (app.toml identity_from): the release fills
//   BOOKS_ACCESS_OWNER(_ALIASES) from Home's identity secrets, and of Home's map (DASHBOARD_WORKER_SECRETS) only
//   ACCESS_OWNER and ACCESS_OWNER_ALIASES are taken (tools/cloud-config/secrets/books.json); and the digest of the
//   converter's token, which is derived from the Fleet report key. The Worker never holds the token or the key. While
//   the key changes, CONVERT_TOKEN_SHA256_PREVIOUS is derived from the key being replaced, so the converter keeps its
//   access until it has the new one; unset, that slot is cleared at the next deploy.
//
// The Access application's AUD is absent from ../wrangler.toml until "Infra apply" creates it, after the app's first
// release: until then the Worker refuses every owner request, so a deploy without it is safe and only an all-zeros
// placeholder is refused ('zeros'). The commit that records the AUD raises this to 'strict' (a real deploy then needs
// it well formed; README.md "Before its first real use").
//
// .github/scripts/test_wrangler_configs.py reads the next lines: every CI step that runs `exec` or `secrets` must set
// each input of that mode (Actions sets GITHUB_* itself).
// deploy-vars-inputs exec: GITHUB_SHA
// deploy-vars-inputs secrets: BOOKS_ACCESS_OWNER BOOKS_ACCESS_OWNER_ALIASES DASHBOARD_WORKER_SECRETS FLEET_REPORT_HMAC_KEY
// deploy-vars-inputs secrets: FLEET_REPORT_HMAC_KEY_PREVIOUS
import { createHash, hkdfSync } from 'node:crypto';
import { BUILD_SHA, workerDeploy } from '../../tools/cloud-config/worker-deploy.mjs';

/**
 * The converter's token: HKDF-SHA256 of the Fleet report key, which the release and the VPS already hold, under its own
 * info string (as the exporters' of tools/cloud-config/trace-export.mjs). The converter derives the same one
 * (books-convert/src/books_convert/shelf.py).
 */
export const CONVERT_INFO = 'todofy books convert v1';
const REPORT_KEY = /^[0-9a-fA-F]{64}$/;

export function convertToken(reportKey) {
  const key = hkdfSync('sha256', Buffer.from(reportKey, 'hex'), Buffer.alloc(0), CONVERT_INFO, 32);
  return `bkc_${Buffer.from(key).toString('base64url')}`;
}

export function convertDigest(reportKey) {
  return createHash('sha256').update(convertToken(reportKey)).digest('hex');
}

const deploy = workerDeploy(import.meta.url, {
  worker: 'books',
  injected: [BUILD_SHA],
  owner: 'BOOKS_ACCESS_OWNER',
  guard: { ACCESS_AUDIENCE: 'zeros' },
  derived: [
    { name: 'CONVERT_TOKEN_SHA256', from: 'FLEET_REPORT_HMAC_KEY', pattern: REPORT_KEY, derive: convertDigest },
    {
      name: 'CONVERT_TOKEN_SHA256_PREVIOUS',
      from: 'FLEET_REPORT_HMAC_KEY_PREVIOUS',
      pattern: REPORT_KEY,
      derive: convertDigest,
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
