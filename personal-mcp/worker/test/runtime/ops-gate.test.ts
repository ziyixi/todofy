/**
 * The main connection and the two operations connections in workerd, without the development bypass (src/connections.ts,
 * src/auth.ts, src/ops-server.ts). A synthetic Access issuer, whose RS256 key this test generates, signs the tokens and
 * serves its keys through the outbound handler. The host decides the connection; the connection decides the one
 * audience a token must name and who may present it; each connection lists only its own tools. Synthetic hosts,
 * audiences and identities only.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

type Role = 'main' | 'ops_agent' | 'ops_owner';
type Reply = Awaited<ReturnType<Miniflare['dispatchFetch']>>;
const ROLES = ['main', 'ops_agent', 'ops_owner'] as const;
const ISSUER = 'https://synthetic.cloudflareaccess.com';
const HOSTS: Record<Role, string> = { main: 'mcp.example.org', ops_agent: 'agent.example.org', ops_owner: 'console.example.org' };
const AUDIENCES: Record<Role, string> = { main: '1a'.repeat(32), ops_agent: '2b'.repeat(32), ops_owner: '3c'.repeat(32) };
const OWNER = 'owner@example.org';
const SERVICE_TOKEN = 'synthetic-agent-client.access';
/** The main connection's tools, exactly: no operations tool ever joins them. */
const MAIN_TOOLS = [
  'cloud_status', 'connection_status', 'focus_get', 'mail_collect', 'mail_list', 'mail_read', 'plan_arrange', 'plan_get',
  'recall_activity', 'recall_read', 'recall_search', 'recall_view', 'send_test_event', 'tasks_add_steps', 'tasks_complete',
  'tasks_create_inbox', 'tasks_delete', 'tasks_get', 'tasks_list', 'tasks_update', 'watch_changes', 'watch_control',
  'watch_create', 'watch_get', 'watch_list', 'watch_preview', 'watch_read', 'watch_update', 'watch_view',
  'work_checkpoint', 'work_context', 'work_create', 'work_export', 'work_get', 'work_list', 'work_report',
];
/** Each connection's tools, exactly: both operations connections serve none until their tools land. */
const TOOLS: Record<Role, string[]> = { main: MAIN_TOOLS, ops_agent: [], ops_owner: [] };

const encoder = new TextEncoder();
const base64Url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const segment = (value: unknown) => base64Url(encoder.encode(JSON.stringify(value)));

let mf: Miniflare;
let directory: string;
let jwks: { keys: Record<string, string>[] };
let sign: (claims: Record<string, unknown>) => Promise<string>;
let otherFetches = 0;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'],
  );
  const { n, e } = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as { n?: string; e?: string };
  if (n === undefined || e === undefined) throw new Error('No public key');
  jwks = { keys: [{ kty: 'RSA', n, e, kid: 'synthetic-kid', alg: 'RS256', use: 'sig' }] };
  sign = async (claims) => {
    const signed = `${segment({ alg: 'RS256', kid: 'synthetic-kid', typ: 'JWT' })}.${segment(claims)}`;
    const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, encoder.encode(signed));
    return `${signed}.${base64Url(new Uint8Array(signature))}`;
  };
  const bundle = await build({
    ...(process.env.TEST_SRCDIR ? { nodePaths: [`${process.cwd()}/node_modules`] } : {}), entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'browser',
    conditions: ['workerd', 'worker', 'browser'], target: 'es2024', external: ['cloudflare:workers', 'node:*'], write: false, logLevel: 'silent' });
  const output = bundle.outputFiles[0];
  if (!output) throw new Error('No bundled Worker');
  directory = await mkdtemp(join(tmpdir(), 'personal-mcp-ops-gate-'));
  const unavailable = () => new Response(null, { status: 503 });
  mf = new Miniflare(convertV4MiniflareOptions({
    resourcePersistencePath: directory,
    workers: [{
      name: 'personal-mcp', script: output.text, modules: true,
      compatibilityDate: '2026-09-08', compatibilityFlags: ['nodejs_compat'],
      durableObjects: { SUBSCRIPTIONS: { className: 'SubscriptionStore', useSQLite: true } },
      serviceBindings: { TASKS: unavailable, TODOFY_MAIL: unavailable, RECALL: unavailable, WATCH: unavailable, HOME: unavailable },
      bindings: {
        PUBLIC_HOST: HOSTS.main, OPS_HOST: HOSTS.ops_agent, OPS_OWNER_HOST: HOSTS.ops_owner, ACCESS_ISSUER: ISSUER,
        ACCESS_AUDIENCE: AUDIENCES.main, OPS_ACCESS_AUDIENCE: AUDIENCES.ops_agent, OPS_OWNER_ACCESS_AUDIENCE: AUDIENCES.ops_owner,
        ACCESS_OWNER: OWNER, OPS_ACCESS_SERVICE_TOKENS: SERVICE_TOKEN, BUILD_SHA: 'a'.repeat(40), CALLBACK_HOSTS: 'receiver.example.org',
      },
      outboundService: (request: Request) => {
        if (request.url === `${ISSUER}/cdn-cgi/access/certs`) return Response.json(jwks);
        otherFetches += 1;
        return new Response(null, { status: 599 });
      },
    }],
  }));
  await mf.ready;
});

afterAll(async () => {
  await mf.dispose();
  await rm(directory, { recursive: true, force: true });
});

const now = () => Math.floor(Date.now() / 1000);
/** A login of `email` that Access minted for `aud`. */
const login = (aud: string | string[], email = OWNER) =>
  sign({ iss: ISSUER, aud: Array.isArray(aud) ? aud : [aud], sub: 'synthetic-user', email, iat: now() - 10, nbf: now() - 10, exp: now() + 3600 });
/** The assertion Access sends for a service token (no email; its client ID in common_name). */
const service = (aud: string, client = SERVICE_TOKEN) =>
  sign({ iss: ISSUER, aud: [aud], sub: '', common_name: client, iat: now() - 10, nbf: now() - 10, exp: now() + 3600 });

async function post(host: string, method: string, token?: string, extra: { origin?: string; path?: string } = {}) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': method,
  };
  if (token !== undefined) headers['cf-access-jwt-assertion'] = token;
  if (extra.origin !== undefined) headers.Origin = extra.origin;
  return mf.dispatchFetch(`https://${host}${extra.path ?? '/mcp'}`, {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': { name: 'synthetic-test', version: '1.0.0' } },
    } }),
  });
}

async function toolNames(role: Role, token: string): Promise<string[]> {
  const response = await post(HOSTS[role], 'tools/list', token);
  const reply = await response.json() as { result?: { tools: { name: string }[] }; error?: unknown };
  expect(response.status, JSON.stringify(reply)).toBe(200);
  expect(reply.error).toBeUndefined();
  return (reply.result?.tools ?? []).map(tool => tool.name).sort();
}

/** The refusal of a request the connection's assertion check turns away, with nothing of the token in it. */
async function refused(response: Reply, token: string) {
  const text = await response.text();
  expect(response.status, text).toBe(401);
  expect(JSON.parse(text) as unknown).toEqual({ error: 'invalid_token' });
  expect(text).not.toContain(token);
}

it('each connection takes the owner with its own audience and lists exactly its own tools', async () => {
  for (const role of ROLES) expect(await toolNames(role, await login(AUDIENCES[role])), role).toEqual(TOOLS[role]);
  expect(MAIN_TOOLS.filter(name => name.startsWith('ops_'))).toEqual([]);
  // An operations connection answers MCP as its own server: tools, and no events.
  for (const role of ['ops_agent', 'ops_owner'] as const) {
    const discovered = await post(HOSTS[role], 'server/discover', await login(AUDIENCES[role]));
    const reply = await discovered.json() as { result: { capabilities: Record<string, unknown> } };
    expect(discovered.status).toBe(200);
    expect(reply.result.capabilities).toHaveProperty('tools');
    expect(reply.result.capabilities).not.toHaveProperty('events');
    const events = await (await post(HOSTS[role], 'events/list', await login(AUDIENCES[role]))).json() as { result?: unknown; error?: unknown };
    expect(events.result).toBeUndefined();
    expect(events.error).toBeDefined();
  }
});

it('a token of one connection is refused on every other, in both directions', async () => {
  for (const issued of ROLES) {
    const token = await login(AUDIENCES[issued]);
    for (const presented of ROLES.filter(role => role !== issued)) {
      await refused(await post(HOSTS[presented], 'tools/list', token), token);
    }
  }
  // An operations connection takes a token that names its audience and nothing else: one also minted for another
  // connection is refused, whichever comes first. The main connection still accepts any token that names its audience.
  for (const [role, other] of [['ops_agent', 'main'], ['ops_agent', 'ops_owner'], ['ops_owner', 'main'], ['ops_owner', 'ops_agent']] as const) {
    for (const aud of [[AUDIENCES[role], AUDIENCES[other]], [AUDIENCES[other], AUDIENCES[role]]]) {
      const token = await login(aud);
      await refused(await post(HOSTS[role], 'tools/list', token), token);
    }
  }
  expect(await toolNames('main', await login([AUDIENCES.main, AUDIENCES.ops_agent]))).toEqual(MAIN_TOOLS);
});

it('only the agent\'s connection accepts the operations agent\'s service token', async () => {
  expect(await toolNames('ops_agent', await service(AUDIENCES.ops_agent))).toEqual([]);
  // Minted for its own connection, the same token is refused elsewhere.
  for (const role of ['main', 'ops_owner'] as const) {
    const token = await service(AUDIENCES.ops_agent);
    await refused(await post(HOSTS[role], 'tools/list', token), token);
  }
  // Neither the main nor the owner's connection takes a service token, even one Access minted for it.
  for (const role of ['main', 'ops_owner'] as const) {
    const token = await service(AUDIENCES[role]);
    await refused(await post(HOSTS[role], 'tools/list', token), token);
  }
  // A service token the Worker does not list is refused on the agent's connection too.
  const stranger = await service(AUDIENCES.ops_agent, 'synthetic-other-client.access');
  await refused(await post(HOSTS.ops_agent, 'tools/list', stranger), stranger);
});

it('the operations connections take the owner alone, and the main connection as before', async () => {
  for (const role of ROLES) {
    const token = await login(AUDIENCES[role], 'someone@example.org');
    await refused(await post(HOSTS[role], 'tools/list', token), token);
    const missing = await post(HOSTS[role], 'tools/list');
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: 'missing_token' });
  }
  // The owner's address matches without regard to case on every connection.
  expect(await toolNames('ops_owner', await login(AUDIENCES.ops_owner, 'Owner@Example.org'))).toEqual([]);
});

it('hosts and paths a connection does not serve are not found, and a browser Origin must be the connection\'s own', async () => {
  for (const url of ['https://other.example.org/mcp', 'https://mcp.example.org.other.example/mcp', 'http://127.0.0.1/mcp',
    `https://${HOSTS.ops_agent}/owner/restore`, `https://${HOSTS.ops_owner}/owner/restore`, `https://${HOSTS.ops_agent}/`]) {
    const response = await mf.dispatchFetch(url, { method: 'POST', headers: { 'cf-access-jwt-assertion': await login(AUDIENCES.ops_agent) } });
    expect(response.status, url).toBe(404);
    await response.arrayBuffer();
  }
  // The owner's restore call stays on the main connection.
  const restore = await mf.dispatchFetch(`https://${HOSTS.main}/owner/restore`, { headers: { 'cf-access-jwt-assertion': await login(AUDIENCES.main) } });
  expect(restore.status).toBe(200);
  await restore.arrayBuffer();
  for (const role of ROLES) {
    const token = await login(AUDIENCES[role]);
    for (const other of ROLES.filter(candidate => candidate !== role)) {
      const response = await post(HOSTS[role], 'tools/list', token, { origin: `https://${HOSTS[other]}` });
      expect(response.status).toBe(403);
      await response.arrayBuffer();
    }
    expect(await (await post(HOSTS[role], 'tools/list', token, { origin: `https://${HOSTS[role]}` })).json())
      .toHaveProperty('result.tools');
  }
  // Nothing but the issuer's keys was fetched: no source, callback or Home call.
  expect(otherFetches).toBe(0);
});
