#!/usr/bin/env node
// The values of the Worker "mail-hero" that are never committed to ../wrangler.toml, added at deploy time by the shared
// core (tools/cloud-config/worker-deploy.mjs: the rules, the commands and why they refuse):
//
// - with `wrangler deploy --var NAME:value` (a plain_text var, exactly like a [vars] entry): the operational
//   state (GitHub environment variables; a release restates them and never overwrites them, AGENTS.md §8)
//   FORCE_SEND_PAUSED and MAINTENANCE_MODE, and BUILD_SHA (the commit). Each switch is the deployment's hard bound:
//   a runtime hold an ops.catalog.v1 operation sets (pause_sending) only adds to it and never lifts it, so the value
//   in force is the stricter of the two (contracts/ops-v1 IMPLEMENTATION.md §1);
// - with `--secrets-file` (Worker secrets: hidden in wrangler's output and in the Cloudflare dashboard/API,
//   unlike a plain_text var): the personal values RECEIVE_ADDRESS, ACCESS_OWNER, ACCESS_OWNER_ALIASES
//   (GitHub environment secrets, masked in the public Actions log).
//
// Wrangler silently DELETES a var that a deploy does not send (the config has no keep_vars), so the
// wrapper refuses to run unless every value is present and valid, and `exec` refuses a deploy without a
// --secrets-file holding the three personal bindings (`secretsFile`). Until 2026-10 the three personal values were plain_text vars:
// the first deploy through this version replaces each var by a secret of the same name in the same upload
// (one upload carries the whole binding list with keep_bindings secret_text/secret_key, so the previous
// plain_text bindings are dropped and there is no moment without the values). Never move them with
// `wrangler secret put` or `secret bulk`: those are separate deployments next to the var of the same name,
// not this atomic switch. Messages name the setting, never a value. The commands run from cloudflare/, where the
// pinned wrangler lives.
//
// .github/scripts/test_wrangler_configs.py reads the next lines: every CI step that runs `exec` or `secrets`
// must set each input of that mode (Actions sets GITHUB_* itself).
// deploy-vars-inputs exec: MAIL_HERO_FORCE_SEND_PAUSED MAIL_HERO_MAINTENANCE_MODE MAIL_HERO_NATIVE_BACKUP_ENABLED GITHUB_SHA
// deploy-vars-inputs secrets: MAIL_HERO_RECEIVE_ADDRESS MAIL_HERO_ACCESS_OWNER MAIL_HERO_ACCESS_OWNER_ALIASES
import { BUILD_SHA, workerDeploy } from '../../tools/cloud-config/worker-deploy.mjs';

const FLAG = /^(?:true|false)$/;

const deploy = workerDeploy(import.meta.url, {
  worker: 'mail-hero',
  injected: [
    { name: 'FORCE_SEND_PAUSED', from: 'MAIL_HERO_FORCE_SEND_PAUSED', kind: 'toggle', pattern: FLAG },
    { name: 'MAINTENANCE_MODE', from: 'MAIL_HERO_MAINTENANCE_MODE', kind: 'toggle', pattern: FLAG },
    { name: 'NATIVE_BACKUP_ENABLED', from: 'MAIL_HERO_NATIVE_BACKUP_ENABLED', kind: 'toggle', pattern: FLAG },
    BUILD_SHA,
  ],
  // ACCESS_OWNER and up to 8 exact login emails that resolve to it (MAIL_HERO_ACCESS_OWNER_ALIASES; empty is allowed,
  // uploaded as one space).
  owner: 'MAIL_HERO_ACCESS_OWNER',
  secrets: [{ name: 'RECEIVE_ADDRESS', from: 'MAIL_HERO_RECEIVE_ADDRESS', pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/ }],
  secretsFile: true,
});

export const {
  CONFIG,
  INJECTED,
  SettingError,
  injectedVars,
  wranglerArgs,
  generateSecrets,
  writeSecrets,
  secretsFileProblem,
  refusal,
  run,
} = deploy;

deploy.main();
