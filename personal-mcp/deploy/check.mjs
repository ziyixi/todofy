#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

/** A probe failure worth repeating while a new Custom Domain's DNS and certificate settle: no connection, or a 5xx. */
class Unsettled extends Error {}

/** An anonymous MCP request must reach Access's OAuth challenge, without following a login redirect. */
export async function checkAccessChallenge(host, fetcher = fetch) {
  if (typeof host !== 'string' || !/^[a-z0-9.-]+$/.test(host)) throw new Error('HOST_INVALID');
  const origin = `https://${host}`;
  let response;
  try {
    response = await fetcher(`${origin}/mcp`, {
      redirect: 'manual',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Unsettled('MANAGED_OAUTH_UNREACHABLE');
  }
  if (response.status >= 500) throw new Unsettled('MANAGED_OAUTH_CHALLENGE_MISSING');
  if (response.status !== 401) throw new Error('MANAGED_OAUTH_CHALLENGE_MISSING');
  const challenge = response.headers.get('WWW-Authenticate') ?? '';
  if (!/^Bearer\s/i.test(challenge)) throw new Error('MANAGED_OAUTH_CHALLENGE_INVALID');
  const advertised = /\bresource_metadata="([^"]+)"/.exec(challenge)?.[1];
  if (!advertised) throw new Error('MANAGED_OAUTH_METADATA_MISSING');
  const metadata = new URL(advertised);
  if (
    metadata.origin !== origin ||
    !metadata.pathname.startsWith('/.well-known/') ||
    metadata.username ||
    metadata.password ||
    metadata.search ||
    metadata.hash
  ) {
    throw new Error('MANAGED_OAUTH_METADATA_INVALID');
  }
}

/** The var naming each connection's host (worker/src/connections.ts); each host has an Access application of its own. */
const CONNECTION_HOSTS = { main: 'PUBLIC_HOST', ops_agent: 'OPS_HOST', ops_owner: 'OPS_OWNER_HOST' };

/** Each connection's host in the committed config's text, by connection; a missing one is an empty string. */
export function connectionHosts(text) {
  return Object.fromEntries(
    Object.entries(CONNECTION_HOSTS).map(([role, name]) => [
      role,
      new RegExp(`^${name} = "([^"\\n]*)"$`, 'm').exec(text)?.[1] ?? '',
    ]),
  );
}

/** Waits before each repeat of an unsettled probe: 15 s, 30 s, then 60 s for every later one. */
export const RETRY_WAITS_MS = [15_000, 30_000, 60_000];
/** One budget for all connections' waits, so that the serial probes end well inside the release job's timeout. */
export const DEADLINE_MS = 6 * 60_000;

/**
 * One managed OAuth challenge probe per connection, so that every host the Worker serves is behind Access. A first
 * deploy of a host waits for its Custom Domain's DNS and certificate, so only no connection and a 5xx are repeated, after
 * `waits` (the last one repeating), while the next repeat would still start before the deadline that all connections
 * share; any other answer fails at once. The safe error code of each failed probe, by connection; empty when all passed.
 */
export async function checkConnections(
  hosts,
  fetcher = fetch,
  { waits = RETRY_WAITS_MS, deadlineMs = DEADLINE_MS, sleep = delay, now = Date.now, log = console.log } = {},
) {
  const failures = {};
  const deadline = now() + deadlineMs;
  for (const [role, host] of Object.entries(hosts)) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await checkAccessChallenge(host, fetcher);
        break;
      } catch (error) {
        const code =
          error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : 'MANAGED_OAUTH_PROBE_FAILED';
        const wait = waits[Math.min(attempt, waits.length) - 1];
        if (error instanceof Unsettled && now() + wait <= deadline) {
          log(`${role}: ${code} on attempt ${String(attempt)}; probing again in ${String(wait / 1000)} s.`);
          await sleep(wait);
          continue;
        }
        failures[role] = code;
        break;
      }
    }
  }
  return failures;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    // The deployed config: the release runs this beside it.
    const hosts = connectionHosts(readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8'));
    const failures = await checkConnections(hosts);
    for (const [role, code] of Object.entries(failures)) console.error(`${role}: ${code}`);
    if (Object.keys(failures).length > 0) process.exitCode = 1;
    else
      console.log(
        `Access returned a managed OAuth challenge for /mcp on each of the ${String(Object.keys(hosts).length)} connections.`,
      );
  } catch {
    console.error('MANAGED_OAUTH_PROBE_FAILED');
    process.exitCode = 1;
  }
}
