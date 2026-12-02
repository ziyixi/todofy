/**
 * Which connection a request belongs to. Each is one host of this Worker with an Access application of its own
 * (app.toml [[access]], infra/access.tf): `main` is the private MCP's own connection; `ops_agent` and `ops_owner` are
 * the two operations connections, the operations agent's and the owner's (docs/connection.md). The role follows from
 * the request's host alone, never from anything the request says about itself.
 */
export type ConnectionRole = 'main' | 'ops_agent' | 'ops_owner';
export type OpsRole = Exclude<ConnectionRole, 'main'>;

/** The committed vars (wrangler.toml) that name each connection's host. */
export interface ConnectionHosts {
  readonly PUBLIC_HOST: string;
  readonly OPS_HOST?: string | undefined;
  readonly OPS_OWNER_HOST?: string | undefined;
  readonly DEV_AUTH_BYPASS?: string | undefined;
}

export interface Connection {
  readonly role: ConnectionRole;
  /** The connection's host: its own Access application gates it, and a browser Origin must be this host. */
  readonly host: string;
  /** The paths the connection serves; any other is not found. */
  readonly paths: ReadonlySet<string>;
}

/** The MCP endpoint, and on the main connection the owner's restore call (docs/backup.md). */
const MAIN_PATHS: ReadonlySet<string> = new Set(['/mcp', '/owner/restore']);
const OPS_PATHS: ReadonlySet<string> = new Set(['/mcp']);
const LOOPBACK: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * The connection whose host the request names, or null for a host this Worker does not serve. With the development
 * bypass on, plain HTTP to a loopback host is the main connection, as before; edge-auth still refuses the bypass for a
 * request that came through Cloudflare. Neither operations connection has a local form.
 */
export function connectionFor(url: URL, hosts: ConnectionHosts): Connection | null {
  const host = url.hostname;
  if (host === hosts.PUBLIC_HOST) return { role: 'main', host, paths: MAIN_PATHS };
  if (hosts.DEV_AUTH_BYPASS === 'true' && url.protocol === 'http:' && LOOPBACK.has(host))
    return { role: 'main', host: hosts.PUBLIC_HOST, paths: MAIN_PATHS };
  if (hosts.OPS_HOST && host === hosts.OPS_HOST) return { role: 'ops_agent', host, paths: OPS_PATHS };
  if (hosts.OPS_OWNER_HOST && host === hosts.OPS_OWNER_HOST) return { role: 'ops_owner', host, paths: OPS_PATHS };
  return null;
}
