/**
 * Where Cloudflare sends the Workers' spans (traces/README.md): the account's Observability destination "traces", which
 * every Worker's `[observability.traces]` names, and the bearer token its exports carry. No Terraform resource manages
 * destinations, so the traces Worker's release registers it here, and a new account's bootstrap does before the first
 * Worker that names it is deployed. Deploy tooling only: no Worker imports it.
 *
 *   node tools/cloud-config/trace-export.mjs register --account <account id> --host <the traces Worker's host>
 *
 * reads CLOUDFLARE_API_TOKEN (Workers Observability Write) and FLEET_REPORT_HMAC_KEY. It prints one code and never a
 * value. A token without the permission is reported and passes, since the Worker itself is released by then: until the
 * destination exists nothing arrives, which the Worker's own status says (ingest_silent, once exports have come).
 */
import { createHash, hkdfSync } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const DESTINATION = 'traces';
/**
 * The exporters' token: HKDF-SHA256 of the Fleet report key, which the release and the VPS already hold, under its own
 * info string (as Storage's backup keys, storage/deploy/deploy-vars.mjs). The Worker gets only the token's digest.
 */
export const INGEST_INFO = 'todofy traces ingest v1';
export const REPORT_KEY = /^[0-9a-fA-F]{64}$/;

export function ingestToken(reportKey) {
  const key = hkdfSync('sha256', Buffer.from(reportKey, 'hex'), Buffer.alloc(0), INGEST_INFO, 32);
  return `trc_${Buffer.from(key).toString('base64url')}`;
}

export function ingestDigest(reportKey) {
  return createHash('sha256').update(ingestToken(reportKey)).digest('hex');
}

const API_URL = 'https://api.cloudflare.com/client/v4';
const PER_PAGE = 50;
const ACCOUNT = /^[0-9a-f]{32}$/;
const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;

class RegisterError extends Error {}

function destinationsApi({ token, account, fetchImpl }) {
  return async (method, path, body) => {
    let response;
    try {
      response = await fetchImpl(`${API_URL}/accounts/${account}/workers/observability/destinations${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new RegisterError(`${method}: no answer`);
    }
    if (response.status === 401 || response.status === 403) return null;
    const answer = await response.json().catch(() => null);
    if (!response.ok || answer?.success !== true) throw new RegisterError(`${method}: HTTP ${response.status}`);
    return answer.result;
  };
}

/** Makes the account's destination the one described: `created`, `updated`, or `refused` without the permission. */
export async function register({ token, account, url, reportKey, fetchImpl = globalThis.fetch }) {
  const call = destinationsApi({ token, account, fetchImpl });
  const found = await call('GET', `?perPage=${PER_PAGE}`);
  if (found === null) return 'refused';
  if (!Array.isArray(found)) throw new RegisterError('GET: unexpected answer');
  const configuration = { type: 'logpush', url, headers: { authorization: `Bearer ${ingestToken(reportKey)}` } };
  const existing = found.find(({ name }) => name === DESTINATION);
  // The registered header cannot be compared (the API need not show it), so an existing destination is always written.
  const written = existing
    ? await call('PATCH', `/${encodeURIComponent(existing.slug)}`, {
        enabled: true,
        configuration: { ...configuration, replaceHeaders: true },
      })
    : await call('POST', '', {
        name: DESTINATION,
        enabled: true,
        // A new account has no receiver to answer the test export yet.
        skipPreflightCheck: true,
        configuration: { ...configuration, logpushDataset: 'opentelemetry-traces' },
      });
  if (written === null) return 'refused';
  return existing ? 'updated' : 'created';
}

function settings(argv, env) {
  const [command, accountFlag, account, hostFlag, host, ...rest] = argv;
  if (command !== 'register' || accountFlag !== '--account' || hostFlag !== '--host' || rest.length > 0)
    throw new RegisterError('usage: trace-export.mjs register --account <account id> --host <host>');
  if (!ACCOUNT.test(account)) throw new RegisterError('the account ID is malformed');
  if (!HOST.test(host ?? '')) throw new RegisterError('the host is malformed');
  const token = env.CLOUDFLARE_API_TOKEN ?? '';
  const reportKey = env.FLEET_REPORT_HMAC_KEY ?? '';
  if (token.trim() === '') throw new RegisterError('CLOUDFLARE_API_TOKEN is not set');
  if (!REPORT_KEY.test(reportKey)) throw new RegisterError('FLEET_REPORT_HMAC_KEY is missing or malformed');
  return { token: token.trim(), account, url: `https://${host}/v1/traces`, reportKey };
}

export async function main(argv, env, { fetchImpl, log = console.log } = {}) {
  try {
    const result = await register({ ...settings(argv, env), fetchImpl });
    if (result === 'refused')
      log('::warning::TRACE_DESTINATION_REFUSED: the token has no Workers Observability Write permission.');
    else log(`TRACE_DESTINATION_${result.toUpperCase()}`);
    return 0;
  } catch (error) {
    log(`TRACE_DESTINATION_FAILED: ${error instanceof RegisterError ? error.message : 'unexpected error'}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await main(process.argv.slice(2), process.env);
