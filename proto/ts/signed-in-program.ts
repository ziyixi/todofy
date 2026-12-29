/**
 * Whether the Cloudflare Access login of a request is a program's: Access signs a service token's assertion with the
 * token's client ID (`common_name`) and no `email`, a person's with an `email`.
 *
 * This verifies nothing and admits nobody. The app has verified the assertion before (packages/edge-auth, which takes it
 * from the same place: the header, or the last cookie when the header is empty) and admits only the service tokens its
 * settings list; this reads the same assertion again to tell who it names, also inside a Durable Object the request was
 * forwarded to.
 */
const HEADER = 'cf-access-jwt-assertion';
const COOKIE = 'CF_Authorization=';

/** The payload of a JWT, or null when it is none. */
function payload(token: string): Record<string, unknown> | null {
  try {
    const text = atob((token.split('.')[1] ?? '').replaceAll('-', '+').replaceAll('_', '/'));
    const value: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(text, (c) => c.charCodeAt(0))));
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The client ID of the service token a request is signed in with; null for a person, and for a request that no Access login
 * let in (a service binding, local development), whatever stands in its place. An assertion that names neither a person
 * nor a program is `''`: no person, so a program.
 */
export function signedInProgram(headers: Headers): string | null {
  const cookies = (headers.get('cookie') ?? '').split(';').map((cookie) => cookie.trim());
  const last = cookies.findLast((cookie) => cookie.startsWith(COOKIE))?.slice(COOKIE.length);
  const claims = payload(headers.get(HEADER)?.trim() || (last ?? ''));
  if (claims === null || (typeof claims.email === 'string' && claims.email !== '')) return null;
  return typeof claims.common_name === 'string' ? claims.common_name : '';
}
