/**
 * Bindings, vars and secrets of the Worker "mailsort" (../../wrangler.toml, ../../docs/design.md §10).
 */
import type { ShellAppsSource } from '@ziyixi/ui-shell/inject';
import type { BackupObjects } from '@ziyixi/backup-copy';
import type { MailsortState } from './state.ts';
import type { ModelBinding } from '@ziyixi/model-router-client';
import type { Neighbours } from './neighbours.ts';

/** The name of the single MailsortState instance. */
export const MAILSORT_OBJECT = 'mailsort-v1';
/** The header the Worker passes its request ID to MailsortState in. */
export const REQUEST_ID_HEADER = 'x-mailsort-request-id';

export interface Env extends Neighbours {
  /** The single SQLite-backed object "mailsort-v1": every label, decision and example, and the scheduler. */
  readonly MAILSORT: DurableObjectNamespace<MailsortState>;
  /** The UI's static files (web/dist). */
  readonly ASSETS: Fetcher;
  /** Home's ShellApps entrypoint: the private apps' rows of the app switcher, for the page this Worker serves. */
  readonly SHELL?: ShellAppsSource;
  /** The private bucket `mailsort-backups`: the daily backups (backup.ts) a restore reads (restore.ts). */
  readonly BACKUPS?: R2Bucket;
  /** Storage's BackupObjects, props {app: mailsort, namespace: mailsort-copies}: the backup's second copy (second-copy.ts). */
  readonly BACKUP_COPIES?: BackupObjects;

  // vars (committed in ../../wrangler.toml; BUILD_SHA and MODE added at deploy by deploy/deploy-vars.mjs)
  /** The app's host, sort.ziyixi.science: the CSRF Origin. */
  readonly PUBLIC_HOST?: string;
  readonly ACCESS_ISSUER?: string;
  readonly ACCESS_AUDIENCE?: string;
  readonly BUILD_SHA?: string;
  /**
   * The GitHub variable MAILSORT_MODE: the highest mode the deployment allows (`live`, `shadow` or `off`). The owner's
   * mode in the dashboard is lowered to it; anything else reads as `off` (fail closed).
   */
  readonly MODE?: string;
  /**
   * A Router model id: while set, every batch the selected Claude model answered also goes to this model, only to
   * count how the answers compare (comparison.ts, docs/design.md "Comparison model"). Empty or unset: off.
   */
  readonly COMPARISON_MODEL?: string;

  // secrets from the deploy (GitHub's production environment)
  readonly ACCESS_OWNER?: string;
  readonly ACCESS_OWNER_ALIASES?: string;
  /** 64 hex characters: HMAC key of the mailsort_csrf tokens. */

  // secrets the owner puts with `wrangler secret put` from their own machine (deploy/mint-token.mjs); never in GitHub,
  // never sent or removed by a deploy (--secrets-file keeps the secrets it does not name).
  /** Private Model Router binding; provider credentials belong to that service. */
  readonly MODEL_ROUTER?: ModelBinding;
  readonly GMAIL_CLIENT_ID?: string;
  readonly GMAIL_CLIENT_SECRET?: string;
  readonly GMAIL_REFRESH_TOKEN?: string;

  // local development and tests only (.dev.vars, ../../wrangler.test.toml, the workerd harness); never in production
  readonly DEV_AUTH_BYPASS?: string;
  /** `true`: MailsortState never arms its alarm and reads a clock the tests set; the tests call `step(now)`. */
  readonly DEV_MANUAL_ALARMS?: string;
  /**
   * `http://127.0.0.1:<port>`: every Google request and every Model Router call goes to this local fake (the smoke
   * test's fake Gmail and fake Router) instead. Honoured only together with DEV_AUTH_BYPASS and only for a loopback origin.
   */
  readonly DEV_FAKE_UPSTREAM?: string;
}

/** The lower-case public host, or null when it is not a plain host name. */
export function publicHost(env: Pick<Env, 'PUBLIC_HOST'>): string | null {
  const host = (env.PUBLIC_HOST ?? '').trim().toLowerCase();
  return /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(host) ? host : null;
}

/** The deployed commit (BUILD_SHA), or `dev`. */
export function buildSha(env: Pick<Env, 'BUILD_SHA'>): string {
  const sha = (env.BUILD_SHA ?? '').trim();
  return /^[0-9a-f]{7,40}$|^dev$|^test$/.test(sha) ? sha : 'dev';
}

export type ModeName = 'off' | 'shadow' | 'live';

/** The deployment's ceiling (MODE): an unknown or missing value is `off`. */
export function modeCeiling(env: Pick<Env, 'MODE'>): ModeName {
  const value = (env.MODE ?? '').trim();
  return value === 'live' || value === 'shadow' ? value : 'off';
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * The loopback origin of local development's fakes (DEV_FAKE_UPSTREAM), or null: only with DEV_AUTH_BYPASS and a
 * plain-http loopback origin. Production never sets either variable (.github/scripts/test_wrangler_configs.py refuses
 * DEV_ vars in a production config).
 */
export function devUpstream(env: Pick<Env, 'DEV_FAKE_UPSTREAM' | 'DEV_AUTH_BYPASS'>): string | null {
  if (env.DEV_AUTH_BYPASS !== 'true' || env.DEV_FAKE_UPSTREAM === undefined || env.DEV_FAKE_UPSTREAM === '')
    return null;
  try {
    const origin = new URL(env.DEV_FAKE_UPSTREAM);
    return origin.protocol === 'http:' && LOOPBACK.has(origin.hostname) ? origin.origin : null;
  } catch {
    return null;
  }
}

/** Local smoke tests expose the same common Router API on the existing loopback fake. */
export function modelRouterBinding(
  env: Pick<Env, 'MODEL_ROUTER' | 'DEV_FAKE_UPSTREAM' | 'DEV_AUTH_BYPASS'>,
): ModelBinding | undefined {
  if (env.MODEL_ROUTER) return env.MODEL_ROUTER;
  const origin = devUpstream(env);
  if (origin === null) return undefined;
  return { fetch: (request) => fetch(new Request(`${origin}${new URL(request.url).pathname}`, request)) };
}

/** The header that carries a redirected request's original URL to the local fake. */
export const ORIGINAL_URL_HEADER = 'x-mailsort-original-url';

/**
 * The fetch every Google request goes through: the platform's, or in local development the loopback fake (the path
 * and query kept, the original URL in ORIGINAL_URL_HEADER). gmail.ts checks every request against its closed table
 * before it reaches this function, with the real Google URL.
 */
export function upstreamFetch(env: Pick<Env, 'DEV_FAKE_UPSTREAM' | 'DEV_AUTH_BYPASS'>): typeof fetch {
  const origin = devUpstream(env);
  if (origin === null) return (input, init) => fetch(input, init);
  return (input, init) => {
    const request = new Request(input, init);
    const target = new URL(request.url);
    const headers = new Headers(request.headers);
    headers.set(ORIGINAL_URL_HEADER, request.url);
    return fetch(
      new Request(`${origin}${target.pathname}${target.search}`, {
        method: request.method,
        headers,
        body: request.body,
        redirect: 'manual',
      }),
    );
  };
}
