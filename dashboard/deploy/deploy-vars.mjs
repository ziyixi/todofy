#!/usr/bin/env node
// The values of the Worker "home" that are never committed to ../wrangler.toml, added at deploy time by the shared
// core (tools/cloud-config/worker-deploy.mjs: the rules, the commands and why they refuse):
//
// - with `wrangler deploy --var NAME:value` (a plain_text var, exactly like a [vars] entry): BUILD_SHA (the
//   commit), CANARY_ENABLED (the GitHub environment variable DASHBOARD_CANARY_ENABLED; exactly "true" or
//   "false": unset or empty is refused like every other switch, so a deleted variable can never turn the
//   canaries back on, docs/setup.md §7) and PASSKEY_REGISTRATION_UNTIL (DASHBOARD_PASSKEY_REGISTRATION_UNTIL: when
//   the passkey registration window closes, an RFC 3339 UTC instant in whole seconds at most
//   PASSKEY_WINDOW_MAX_HOURS after this deploy; `closed`, unset, empty or an instant already past all send `closed`,
//   so a deleted or stale variable can only keep the window shut) and PASSKEY_RECOVERY (DASHBOARD_PASSKEY_RECOVERY:
//   `reset` lets a registration in that window go without a registered passkey's proof; `off`, unset or empty send
//   `off`);
// - with `--secrets-file` (Worker secrets, hidden in wrangler's output): the owner's addresses, the analytics token
//   and, when set, the read-only GitHub token (GitHub environment secrets, masked in the public Actions log).
//
// Home has no committed-resource guard. `secrets` warns (without refusing) when the analytics token is the deploy
// token.
//
// .github/scripts/test_wrangler_configs.py reads the next lines: every CI step that runs `exec` or `secrets`
// must set each input of that mode (Actions sets GITHUB_* itself). The secrets step also gets CF_API_TOKEN,
// optionally, only to warn when it is reused as the analytics token (it is never written).
// deploy-vars-inputs exec: DASHBOARD_CANARY_ENABLED DASHBOARD_PASSKEY_REGISTRATION_UNTIL DASHBOARD_PASSKEY_RECOVERY
// deploy-vars-inputs exec: GITHUB_SHA
// deploy-vars-inputs secrets: DASHBOARD_ACCESS_OWNER DASHBOARD_ACCESS_OWNER_ALIASES
// deploy-vars-inputs secrets: DASHBOARD_CF_ANALYTICS_TOKEN DASHBOARD_GITHUB_ACTIONS_TOKEN DASHBOARD_OPS_FIX_GRANT_KEY
// deploy-vars-inputs secrets: DASHBOARD_ALERT_MAIL_API_KEY DASHBOARD_ALERT_MAIL_FROM
import { BUILD_SHA, SettingError, workerDeploy } from '../../tools/cloud-config/worker-deploy.mjs';
import { fitsWorkerSecret } from './worker-secret-size.mjs';

// The read-only GitHub token as Home reads it (worker/src/github-actions.ts TOKEN), with a floor no real token is under.
const GITHUB_TOKEN = /^[A-Za-z0-9_]{20,255}$/;
// The Ed25519 signing seed for Ops-Fix-Grant trailers (worker/src/guardrails/fix-grant.ts): 32 bytes as 64 lowercase hex.
const OPS_FIX_GRANT_KEY = /^[0-9a-f]{64}$/;
// The fallback mail's sender (worker/src/alert-mail.ts): a Resend key and `addr@domain` or `Name <addr@domain>`.
const ALERT_MAIL_KEY = /^re_[A-Za-z0-9_]{8,200}$/;
const ALERT_MAIL_FROM = /^(?=[\x20-\x7e]{3,200}$)(?:[^<>]{0,64} ?<)?[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>?$/;

/** The longest registration window a deploy opens (passkeys.ts): the owner registers within it, and it closes by itself. */
export const PASSKEY_WINDOW_MAX_HOURS = 2;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** DASHBOARD_PASSKEY_REGISTRATION_UNTIL as the Worker's value at `now`: `closed`, or the instant the window closes. */
export function registrationWindow(value, now) {
  const name = 'DASHBOARD_PASSKEY_REGISTRATION_UNTIL';
  if (value === undefined || value === '' || value === 'closed') return 'closed';
  const ms = typeof value === 'string' && INSTANT.test(value) ? Date.parse(value) : NaN;
  // An impossible date (2026-02-30) parses to another day: only a value that round-trips is an instant.
  if (!Number.isFinite(ms) || new Date(ms).toISOString().replace('.000Z', 'Z') !== value) throw new SettingError(name);
  if (ms <= now) return 'closed';
  if (ms > now + PASSKEY_WINDOW_MAX_HOURS * 3_600_000) throw new SettingError(name);
  return value;
}

/** DASHBOARD_PASSKEY_RECOVERY as the Worker's value: `reset`, or `off` (also for unset or empty); anything else refused. */
export function passkeyRecovery(value) {
  if (value === undefined || value === '' || value === 'off') return 'off';
  if (value === 'reset') return 'reset';
  throw new SettingError('DASHBOARD_PASSKEY_RECOVERY');
}

/** Whether the analytics token is the deploy token (CF_API_TOKEN, passed to the secrets step only for this
 * comparison): a broad token would then sit in an internet-facing Worker. The run gets a warning; values are
 * never printed. */
export function deployTokenReused(env) {
  const deploy = typeof env.CF_API_TOKEN === 'string' ? env.CF_API_TOKEN.trim() : '';
  const token = typeof env.DASHBOARD_CF_ANALYTICS_TOKEN === 'string' ? env.DASHBOARD_CF_ANALYTICS_TOKEN.trim() : '';
  return deploy !== '' && deploy === token;
}

const deploy = workerDeploy(import.meta.url, {
  worker: 'home',
  // In this order, the bindings keep the order the retired generator gave them (CANARY_ENABLED, BUILD_SHA last). An
  // absent or empty value is refused, but the passkey window's, which reads as `closed` (registrationWindow), and the
  // passkey recovery's, which reads as `off` (passkeyRecovery).
  injected: [
    { name: 'CANARY_ENABLED', from: 'DASHBOARD_CANARY_ENABLED', kind: 'toggle', pattern: /^(?:true|false)$/ },
    {
      name: 'PASSKEY_REGISTRATION_UNTIL',
      from: 'DASHBOARD_PASSKEY_REGISTRATION_UNTIL',
      kind: 'window',
      read: registrationWindow,
    },
    { name: 'PASSKEY_RECOVERY', from: 'DASHBOARD_PASSKEY_RECOVERY', kind: 'toggle', read: passkeyRecovery },
    BUILD_SHA,
  ],
  owner: 'DASHBOARD_ACCESS_OWNER',
  secrets: [
    // Used only for the GraphQL Analytics API; should be an "Account Analytics: Read" token (docs/setup.md §4).
    { name: 'CF_ANALYTICS_TOKEN', from: 'DASHBOARD_CF_ANALYTICS_TOKEN', pattern: /^[A-Za-z0-9_-]{20,200}$/ },
    // Optional (docs/setup.md): a fine-grained token, Actions read and public Contents read on this repository, for
    // Home's reads of GitHub (design §4.1, §4.2, fix-grant.ts). Unset or empty sends nothing, so a value the map or an
    // earlier deploy put stays as it was.
    { name: 'GITHUB_ACTIONS_TOKEN', from: 'DASHBOARD_GITHUB_ACTIONS_TOKEN', pattern: GITHUB_TOKEN, optional: true },
    // Optional (docs/setup.md): 64-hex Ed25519 signing seed for Ops-Fix-Grant trailers (guardrails/fix-grant.ts).
    { name: 'OPS_FIX_GRANT_KEY', from: 'DASHBOARD_OPS_FIX_GRANT_KEY', pattern: OPS_FIX_GRANT_KEY, optional: true },
    // Optional (design §5.6): the owner's fallback mail, both or neither. Unset or empty sends nothing, like the token.
    {
      name: 'ALERT_MAIL_API_KEY',
      from: 'DASHBOARD_ALERT_MAIL_API_KEY',
      pattern: ALERT_MAIL_KEY,
      optional: true,
      group: 'mail',
    },
    {
      name: 'ALERT_MAIL_FROM',
      from: 'DASHBOARD_ALERT_MAIL_FROM',
      pattern: ALERT_MAIL_FROM,
      optional: true,
      group: 'mail',
    },
  ],
  // A value the map carries over Cloudflare's per-variable bound fails here, not at the upload (worker-secret-size.mjs).
  fits: fitsWorkerSecret,
  notes: (env) =>
    deployTokenReused(env)
      ? [
          '::warning title=Broad analytics token::DASHBOARD_CF_ANALYTICS_TOKEN is the deploy token CF_API_TOKEN; replace it with an "Account Analytics: Read" token (dashboard/docs/setup.md §4).',
        ]
      : [],
});

export { SettingError };
export const { CONFIG, INJECTED, injectedVars, wranglerArgs, generateSecrets, writeSecrets, refusal, run } = deploy;

deploy.main();
