import { createAccessVerifier } from '@ziyixi/edge-auth';
import type { ConnectionRole } from './connections.ts';
import type { Env } from './env.ts';

const verifier = createAccessVerifier();

/**
 * The Access assertion of a request on the connection `role` (connections.ts). The main connection checks exactly what
 * it always has. Each operations connection takes only its own application's audience, as the whole `aud`
 * (`audienceMatch: 'exact'`), so a token of one connection is refused on every other: the agent's takes the owner or
 * the operations agent's own service token, the owner's takes the owner alone. Neither has a development bypass.
 */
export async function authenticate(request: Request, env: Env, role: ConnectionRole) {
  // OAuth terminates at Access. Only its signed assertion is accepted here, never a browser cookie.
  const headers = new Headers(request.headers);
  headers.delete('cookie');
  const assertion = new Request(request.url, { headers });
  const owner = {
    issuer: env.ACCESS_ISSUER,
    owner: env.ACCESS_OWNER,
    aliases: env.ACCESS_OWNER_ALIASES,
    emailMatch: 'case-insensitive',
    nbfLeewaySeconds: 60,
    tokenSource: { emptyHeader: 'missing', cookie: 'first' },
  } as const;
  if (role === 'main') {
    return verifier.verify(assertion, {
      ...owner,
      audience: env.ACCESS_AUDIENCE,
      serviceTokens: env.AUTOMATION_ACCESS_SERVICE_TOKENS,
      devBypass: {
        enabled: env.DEV_AUTH_BYPASS === 'true',
        hosts: 'loopback-http',
        principal: 'owner@example.org',
        whenNotLocal: 'refuse',
      },
    });
  }
  return verifier.verify(
    assertion,
    role === 'ops_agent'
      ? {
          ...owner,
          audience: env.OPS_ACCESS_AUDIENCE,
          audienceMatch: 'exact',
          serviceTokens: env.OPS_ACCESS_SERVICE_TOKENS,
        }
      : { ...owner, audience: env.OPS_OWNER_ACCESS_AUDIENCE, audienceMatch: 'exact' },
  );
}
