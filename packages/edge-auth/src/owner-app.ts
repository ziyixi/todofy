/**
 * The owner-app preset (SPEC.md §5.4, the dashboard's parameters): Cloudflare Access for the owner with case-insensitive
 * ASCII owner matching, 60 seconds of nbf leeway, the empty-header fallback to the last cookie, a 10-minute key cache with
 * a 60-second refresh cooldown and the loopback-only development bypass that refuses anywhere else; and the Origin list a
 * mutation may come from. Most apps with an owner UI use exactly these values; an app whose values differ keeps its own
 * policy. The settings are the app's own Worker variables, passed in: this module reads nothing else.
 */
import {
  asciiLowerCase,
  createAccessVerifier,
  type AccessFailure,
  type AccessFailureDetail,
  type AccessPolicy,
} from './access.ts';
import { verifyCsrf } from './csrf.ts';

/** The Worker variables the preset reads (each app's `Env` has them). */
export interface OwnerAppSettings {
  readonly ACCESS_ISSUER?: string | undefined;
  readonly ACCESS_AUDIENCE?: string | undefined;
  readonly ACCESS_OWNER?: string | undefined;
  readonly ACCESS_OWNER_ALIASES?: string | undefined;
  readonly DEV_AUTH_BYPASS?: string | undefined;
}

export const OWNER_APP_JWKS_TTL_MS = 600_000;
export const OWNER_APP_JWKS_REFRESH_COOLDOWN_MS = 60_000;
export const OWNER_APP_NBF_LEEWAY_SECONDS = 60;

/** The owner-app Access policy for these settings. */
export function ownerAppPolicy(settings: OwnerAppSettings): AccessPolicy {
  return {
    issuer: settings.ACCESS_ISSUER,
    audience: settings.ACCESS_AUDIENCE,
    owner: settings.ACCESS_OWNER,
    aliases: settings.ACCESS_OWNER_ALIASES,
    emailMatch: 'case-insensitive',
    nbfLeewaySeconds: OWNER_APP_NBF_LEEWAY_SECONDS,
    tokenSource: { emptyHeader: 'use-cookie', cookie: 'last' },
    jwks: { ttlMs: OWNER_APP_JWKS_TTL_MS, refreshCooldownMs: OWNER_APP_JWKS_REFRESH_COOLDOWN_MS },
    // Local development only: http://localhost|127.0.0.1|[::1] without cf-ray. Anywhere else an enabled bypass refuses
    // every request (503) instead of silently verifying.
    devBypass: {
      enabled: settings.DEV_AUTH_BYPASS === 'true',
      hosts: 'loopback-http',
      principal: asciiLowerCase((settings.ACCESS_OWNER ?? '').trim()),
      whenNotLocal: 'refuse',
    },
  };
}

/** The origins a mutation may come from: the public host, plus the request's own when the dev bypass let it in. */
export function ownerAppOrigins(publicHost: string | null, url: URL, bypassed: boolean): string[] {
  const origins = publicHost === null ? [] : [`https://${publicHost}`];
  if (bypassed) origins.push(url.origin.toLowerCase());
  return origins;
}

/** The owner of a request, or why not. */
export type OwnerAuthentication =
  | { readonly ok: true; readonly owner: string; readonly bypassed: boolean }
  | { readonly ok: false; readonly failure: AccessFailure; readonly detail?: AccessFailureDetail | undefined };

/** An app's owner checks, with one verifier (and so one key cache) per isolate. */
export interface OwnerAppAuth<E extends OwnerAppSettings> {
  readonly policy: (env: E) => AccessPolicy;
  /** The owner of a request, or why not (the app maps the failure to its answer). */
  readonly authenticate: (request: Request, env: E) => Promise<OwnerAuthentication>;
  /**
   * Whether an owner request can be verified at all (an app's Ops status reports it): only complete settings answer a
   * request without a login `missing_token`. Incomplete ones are `not_configured`, and a dev bypass outside loopback
   * `dev_bypass_refused`; either refuses every owner request. No network, and it never throws.
   */
  readonly configured: (env: E) => Promise<boolean>;
  /** The origins a mutation may come from. */
  readonly allowedOrigins: (env: E, url: URL, bypassed: boolean) => string[];
  /** An allowed Origin, the custom header and JSON media type, checked before the body is read. */
  readonly checkCsrf: (request: Request, env: E, bypassed: boolean) => Promise<'ok' | 'failed'>;
}

/** A request from nowhere, without a login: the verifier answers it from the settings alone. */
const NO_LOGIN = 'https://owner-app.invalid/';

/** The owner checks of an app whose public host `publicHost` reads from its settings (null when it has none). */
export function createOwnerAppAuth<E extends OwnerAppSettings>(publicHost: (env: E) => string | null): OwnerAppAuth<E> {
  const verifier = createAccessVerifier();
  const allowedOrigins = (env: E, url: URL, bypassed: boolean): string[] =>
    ownerAppOrigins(publicHost(env), url, bypassed);
  return {
    policy: ownerAppPolicy,
    configured: async (env) => {
      const result = await verifier.verify(new Request(NO_LOGIN), ownerAppPolicy(env));
      return !result.ok && result.failure === 'missing_token';
    },
    authenticate: async (request, env) => {
      const result = await verifier.verify(request, ownerAppPolicy(env));
      return result.ok
        ? { ok: true, owner: result.owner, bypassed: result.bypassed }
        : { ok: false, failure: result.failure, detail: result.detail };
    },
    allowedOrigins,
    checkCsrf: async (request, env, bypassed) => {
      const result = await verifyCsrf(request, { allowedOrigins: allowedOrigins(env, new URL(request.url), bypassed) });
      return result.ok ? 'ok' : 'failed';
    },
  };
}
