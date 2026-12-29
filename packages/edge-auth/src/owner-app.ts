/**
 * The owner-app preset (SPEC.md §5.4, the dashboard's parameters): Cloudflare Access for the owner with case-insensitive
 * ASCII owner matching, 60 seconds of nbf leeway, the empty-header fallback to the last cookie, a 10-minute key cache with
 * a 60-second refresh cooldown and the loopback-only development bypass that refuses anywhere else; and the Origin list a
 * mutation may come from. The owner's agent, a program with an Access service token of its own (ACCESS_AGENT_TOKENS), is
 * let in as the owner is; what stays the owner's in person the HTTP transcoder refuses it (proto/ts/http-transcoder.ts,
 * EFFECT_PAGE_ONLY). Most apps with an owner UI use exactly these values; an app whose values differ keeps its own
 * policy. The settings are the app's own Worker variables, passed in: this module reads nothing else.
 */
import {
  accessPolicyProblems,
  asciiLowerCase,
  createAccessVerifier,
  type AccessFailure,
  type AccessFailureDetail,
  type AccessPolicy,
  type AccessPolicyProblem,
} from './access.ts';
import { verifyCsrf } from './csrf.ts';

/** The Worker variables the preset reads (each app's `Env` has them). */
export interface OwnerAppSettings {
  readonly ACCESS_ISSUER?: string | undefined;
  readonly ACCESS_AUDIENCE?: string | undefined;
  readonly ACCESS_OWNER?: string | undefined;
  readonly ACCESS_OWNER_ALIASES?: string | undefined;
  /** The client IDs of the owner's agent, comma-separated; without them no program is let in. */
  readonly ACCESS_AGENT_TOKENS?: string | undefined;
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
    // Only beside an owner: a policy without one that lists a token is a machine-only one (SPEC.md §3), and a Worker that
    // lost its owner setting must refuse everybody and say so.
    serviceTokens: (settings.ACCESS_OWNER ?? '').trim() === '' ? undefined : settings.ACCESS_AGENT_TOKENS,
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
   * The settings that keep every owner request from being verified, for an app's Ops status: the Worker variables that are
   * missing or malformed (`not_configured`) and `dev_auth_bypass`, a dev bypass outside loopback (`dev_bypass_refused`),
   * each in lower case; none when an owner request can be verified. No network, no value of a setting, and it never
   * throws.
   */
  readonly problems: (env: E) => readonly string[];
  /** The origins a mutation may come from. */
  readonly allowedOrigins: (env: E, url: URL, bypassed: boolean) => string[];
  /** An allowed Origin, the custom header and JSON media type, checked before the body is read. */
  readonly checkCsrf: (request: Request, env: E, bypassed: boolean) => Promise<'ok' | 'failed'>;
}

/** The Worker variable behind each problem of the policy, in lower case as an ops-v1 metric is written. */
const SETTINGS: Readonly<Record<AccessPolicyProblem, string>> = {
  issuer: 'access_issuer',
  audience: 'access_audience',
  owner: 'access_owner',
  aliases: 'access_owner_aliases',
  service_tokens: 'access_agent_tokens',
  policy: 'access_policy',
};

/** `problems` of an app that takes the preset. */
function ownerAppProblems(settings: OwnerAppSettings): readonly string[] {
  const policy = ownerAppPolicy(settings);
  const bypass = policy.devBypass?.enabled === true ? ['dev_auth_bypass'] : [];
  return [...accessPolicyProblems(policy).map((field) => SETTINGS[field]), ...bypass];
}

/** The owner checks of an app whose public host `publicHost` reads from its settings (null when it has none). */
export function createOwnerAppAuth<E extends OwnerAppSettings>(publicHost: (env: E) => string | null): OwnerAppAuth<E> {
  const verifier = createAccessVerifier();
  const allowedOrigins = (env: E, url: URL, bypassed: boolean): string[] =>
    ownerAppOrigins(publicHost(env), url, bypassed);
  return {
    policy: ownerAppPolicy,
    problems: ownerAppProblems,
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
