/**
 * The Access verifier against contracts/access-admission-v1: on every case Lean exports, a token minted with the
 * case's claims (signed by the issuer's key, so only the claims and the policy decide) must get the case's answer, and
 * a request under the case's development-bypass policy must be bypassed, refused or verified as the case says. The
 * cases name addresses, audiences and times abstractly; this file writes them in (an address with a `k`, so the
 * non-ASCII case can use U+212A KELVIN SIGN, which Unicode lower-casing folds onto `k`). Synthetic values only.
 */
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createAccessVerifier, type AccessPolicy, type AccessResult, type AccessVerifier } from '../src/index.ts';
import { AUDIENCE, certsEndpoint, get, ISSUER, mintJwt, NOW, publicJwk, rsaPair, withToken } from './helpers.ts';

interface CasePolicy {
  readonly case_insensitive: boolean;
  readonly exact_audience: boolean;
  readonly nbf_leeway: number;
  readonly owner: boolean;
  readonly aliases: boolean;
  readonly service_tokens: boolean;
}

type Num = number | 'text' | 'inf';
type Shape = 'not_string';

interface CaseClaims {
  readonly iss_ok: boolean;
  readonly aud: { readonly string: boolean } | { readonly array: readonly boolean[] } | Shape;
  readonly exp?: Num;
  readonly iat?: Num;
  readonly nbf?: Num;
  readonly type?: 'app' | 'org';
  readonly email?: { readonly who: 'owner' | 'alias' | 'other'; readonly style: 'plain' | 'upper' | 'kelvin' } | Shape;
  readonly sub?: 'text' | 'empty' | Shape;
  readonly common_name?: 'listed' | 'unlisted' | Shape;
}

interface ClaimCase {
  readonly policy: CasePolicy;
  readonly claims: CaseClaims;
  readonly answer: string;
}

interface BypassCase {
  readonly enabled: boolean;
  readonly hosts: 'loopback-http' | 'dot-localhost';
  readonly when_not_local: 'refuse' | 'verify';
  readonly cf_ray: boolean;
  readonly host: string;
  readonly answer: 'bypassed' | 'dev_bypass_refused' | 'verify';
}

interface Contract {
  readonly contract: string;
  readonly iat_skew: number;
  readonly cases: readonly ClaimCase[];
  readonly bypass: readonly BypassCase[];
}

// The package's tsconfig has no Node types (it compiles into Workers); the test reads its cases with Node's own.
const nodeProcess = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process;
// A specifier TypeScript does not resolve: the module is Node's, typed by hand below.
const NODE_FS = ['node', 'fs'].join(':');
const { readFileSync } = (await import(NODE_FS)) as {
  readFileSync: (path: string, encoding: 'utf8') => string;
};
const CASES_PATH = nodeProcess.env.ACCESS_ADMISSION_CASES ?? '';
const contract = JSON.parse(
  readFileSync(
    [nodeProcess.env.TEST_SRCDIR, nodeProcess.env.TEST_WORKSPACE, CASES_PATH].filter(Boolean).join('/'),
    'utf8',
  ),
) as Contract;

const OWNER = 'kim@example.com';
const ALIAS = 'kate@example.net';
const OTHER = 'kyle@example.org';
const LISTED = 'client-1.access';
const UNLISTED = 'client-2.access';
const PRINCIPAL = 'local-development';
const INFINITE = '__infinite__';

let issuerKey: CryptoKeyPair;
let verifier: AccessVerifier;

beforeAll(async () => {
  issuerKey = await rsaPair();
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW * 1000);
  const jwks = [await publicJwk(issuerKey, 'key-1')];
  verifier = createAccessVerifier({ fetch: certsEndpoint(() => jwks) });
});

afterEach(() => {
  vi.useRealTimers();
});

function policyOf(p: CasePolicy): AccessPolicy {
  return {
    issuer: ISSUER,
    audience: AUDIENCE,
    // Written in mixed case with spaces under the case-insensitive mode: the verifier trims and folds the policy too.
    owner: p.owner ? (p.case_insensitive ? ' Kim@Example.com ' : OWNER) : '',
    aliases: p.aliases ? (p.case_insensitive ? 'Kate@Example.NET' : ALIAS) : '',
    emailMatch: p.case_insensitive ? 'case-insensitive' : 'exact',
    audienceMatch: p.exact_audience ? 'exact' : 'member',
    nbfLeewaySeconds: p.nbf_leeway,
    tokenSource: { emptyHeader: 'missing', cookie: 'first' },
    serviceTokens: p.service_tokens ? LISTED : '',
  };
}

function num(value: Num): number | string {
  if (value === 'text') return String(NOW + 600);
  if (value === 'inf') return INFINITE;
  return NOW + value;
}

function address(email: Exclude<CaseClaims['email'], undefined>): unknown {
  if (email === 'not_string') return 7;
  const plain = { owner: OWNER, alias: ALIAS, other: OTHER }[email.who];
  if (email.style === 'upper') return plain.toUpperCase();
  if (email.style === 'kelvin') return plain.replace('k', 'K');
  return plain;
}

/** The token's payload JSON; a non-finite number is written as `1e999`, which JSON.parse reads as Infinity. */
function payload(c: CaseClaims): string {
  const claims: Record<string, unknown> = {
    iss: c.iss_ok ? ISSUER : 'https://other-team.cloudflareaccess.com',
    aud:
      c.aud === 'not_string'
        ? 7
        : 'string' in c.aud
          ? c.aud.string
            ? AUDIENCE
            : 'aud-other'
          : c.aud.array.map((ours) => (ours ? AUDIENCE : 'aud-other')),
  };
  for (const key of ['exp', 'iat', 'nbf'] as const) {
    const value = c[key];
    if (value !== undefined) claims[key] = num(value);
  }
  if (c.type !== undefined) claims.type = c.type;
  if (c.email !== undefined) claims.email = address(c.email);
  if (c.sub !== undefined) claims.sub = c.sub === 'text' ? 'user-id' : c.sub === 'empty' ? '' : 7;
  if (c.common_name !== undefined)
    claims.common_name = c.common_name === 'listed' ? LISTED : c.common_name === 'unlisted' ? UNLISTED : 7;
  return JSON.stringify(claims).replaceAll(`"${INFINITE}"`, '1e999');
}

/** The verifier's result in the cases' words, or a mismatch of the admitted identity. */
function answer(result: AccessResult, p: CasePolicy): string {
  if (!result.ok) return result.failure === 'invalid_token' ? `invalid_token:${result.detail ?? ''}` : result.failure;
  const owner = p.owner ? OWNER : '';
  if (result.bypassed || result.owner !== owner) return `wrong identity ${result.owner}`;
  if (result.serviceToken === undefined) return 'owner';
  return result.serviceToken === LISTED ? 'service_token' : `wrong service token ${result.serviceToken}`;
}

it('reads the contract', () => {
  expect(contract.contract).toBe('access-admission-v1');
  expect(contract.iat_skew).toBe(60);
  expect(contract.cases.length).toBeGreaterThan(4000);
  expect(contract.bypass.length).toBe(80);
});

it('answers every token as the contract does', { timeout: 300_000 }, async () => {
  const wrong: { index: number; want: string; got: string }[] = [];
  for (const [index, c] of contract.cases.entries()) {
    const jwt = await mintJwt({ key: issuerKey, rawPayload: payload(c.claims) });
    const got = answer(await verifier.verify(withToken(jwt), policyOf(c.policy)), c.policy);
    if (got !== c.answer) wrong.push({ index, want: c.answer, got });
  }
  expect(wrong.slice(0, 20)).toEqual([]);
});

it('bypasses, refuses or verifies every request as the contract does', async () => {
  const wrong: { index: number; want: string; got: string }[] = [];
  for (const [index, c] of contract.bypass.entries()) {
    const policy: AccessPolicy = {
      ...policyOf({
        case_insensitive: false,
        exact_audience: false,
        nbf_leeway: 0,
        owner: true,
        aliases: false,
        service_tokens: false,
      }),
      devBypass: { enabled: c.enabled, hosts: c.hosts, principal: PRINCIPAL, whenNotLocal: c.when_not_local },
    };
    const result = await verifier.verify(
      get(`${c.host}/api/v1/overview`, c.cf_ray ? { 'cf-ray': '1-SJC' } : {}),
      policy,
    );
    const got = result.ok
      ? result.bypassed && result.owner === PRINCIPAL
        ? 'bypassed'
        : 'wrong'
      : result.failure === 'missing_token'
        ? 'verify'
        : result.failure;
    if (got !== c.answer) wrong.push({ index, want: c.answer, got });
  }
  expect(wrong).toEqual([]);
});
