/**
 * What every owner surface's ops-v1 status test checks the same way (`<app>/worker/test/ops-status.test.ts`): its
 * readiness, which it takes from the owner verifier, with the deployed Access settings and with each setting that
 * leaves it unready, and the host names its page address must refuse. Each test keeps its app's own facts and status;
 * synthetic values only.
 */

/** The settings an owner surface's Access verifier reads (packages/edge-auth). */
export interface AccessSettings {
  readonly PUBLIC_HOST?: string;
  readonly ACCESS_ISSUER?: string;
  readonly ACCESS_AUDIENCE?: string;
  readonly ACCESS_OWNER?: string;
  readonly DEV_AUTH_BYPASS?: string;
}

/** Synthetic deployed Access settings for a surface on `host`. */
export function deployedAccess(host: string) {
  return {
    PUBLIC_HOST: host,
    ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com',
    ACCESS_AUDIENCE: 'a'.repeat(64),
    ACCESS_OWNER: 'owner@example.com',
  };
}

/** What `readiness` answers for a surface that is ready only with its deployed settings. */
export const READY_ONLY_AS_DEPLOYED: readonly (readonly [string, boolean])[] = [
  ['as deployed', true],
  ['without the audience', false],
  ['without the owner', false],
  ['with an issuer that is not a URL', false],
  ['with a dev bypass outside loopback', false],
];

/**
 * The surface's readiness with `deployed` (its env with deployedAccess) and with each setting that should leave it
 * unready, named. A readiness check needs no network: while it runs, fetch throws, and a call is reported.
 */
export async function readiness<T extends AccessSettings>(
  ready: (env: T) => Promise<boolean>,
  deployed: T,
): Promise<[string, boolean][]> {
  const without = (name: keyof AccessSettings): T =>
    Object.fromEntries(Object.entries(deployed).filter(([key]) => key !== name)) as unknown as T;
  const cases: [string, T][] = [
    ['as deployed', deployed],
    ['without the audience', without('ACCESS_AUDIENCE')],
    ['without the owner', without('ACCESS_OWNER')],
    ['with an issuer that is not a URL', { ...deployed, ACCESS_ISSUER: 'not a url' }],
    ['with a dev bypass outside loopback', { ...deployed, DEV_AUTH_BYPASS: 'true' }],
  ];
  const fetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = () => {
    calls += 1;
    return Promise.reject(new Error('a readiness check asked the network'));
  };
  try {
    const answers: [string, boolean][] = [];
    for (const [why, env] of cases) answers.push([why, await ready(env)]);
    if (calls > 0) answers.push(['asked the network', true]);
    return answers;
  } finally {
    globalThis.fetch = fetch;
  }
}

/** Host names a page address must refuse beside `host` (it takes a plain lower-case host name only). */
export function refusedHosts(host: string): (string | undefined)[] {
  return [undefined, '', host.charAt(0).toUpperCase() + host.slice(1), `${host}:8443`, `${host}/x`, 'localhost'];
}
