/**
 * The main connection and the two operations connections in workerd, without the development bypass (src/connections.ts,
 * src/auth.ts, src/ops-server.ts, src/ops-agent-tools.ts, src/ops-owner-tools.ts). A synthetic Access issuer, whose RS256
 * key this test generates, signs the tokens and serves its keys through the outbound handler. The host decides the
 * connection; the connection decides the one audience a token must name and who may present it; each connection lists
 * and calls only its own tools, and an operations tool reaches only a fake Home's OpsAgentApi, through the binding of its
 * own connection with that binding's props; a call Home refuses as a whole comes back as its code. Synthetic hosts,
 * audiences, identities and answers only.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import assistantCatalog from '../../src/assistant-catalog.json' with { type: 'json' };
import { OPS_ANSWERS, OPS_INPUTS, OPS_METHODS } from '../ops-answers.ts';

type Role = 'main' | 'ops_agent' | 'ops_owner';
type Reply = Awaited<ReturnType<Miniflare['dispatchFetch']>>;
const ROLES = ['main', 'ops_agent', 'ops_owner'] as const;
const ISSUER = 'https://synthetic.cloudflareaccess.com';
const HOSTS: Record<Role, string> = {
  main: 'mcp.example.org',
  ops_agent: 'agent.example.org',
  ops_owner: 'console.example.org',
};
const AUDIENCES: Record<Role, string> = {
  main: '1a'.repeat(32),
  ops_agent: '2b'.repeat(32),
  ops_owner: '3c'.repeat(32),
};
const OWNER = 'owner@example.org';
const SERVICE_TOKEN = 'synthetic-agent-client.access';
const AUTOMATION_TOKEN = 'synthetic-automation-client.access';
/** The main connection's tools, exactly: those the apps declare, and these. No operations tool ever joins them. */
const MAIN_TOOLS = [
  ...assistantCatalog.tables.flatMap((table) => table.tools.map((tool) => tool.name)),
  'action_notice_confirm',
  'action_notice_get',
  'agreement_retire',
  'agreement_set',
  'agreements_list',
  'agreements_review',
  'assistant_check',
  'assistant_setup',
  'assistant_take_over',
  'cloud_app_status',
  'cloud_status',
  'connection_status',
  'day_brief',
  'focus_get',
  'graph_links',
  'graph_paths',
  'graph_recent',
  'graph_resolve',
  'graph_review_pack',
  'graph_review_packs',
  'graph_review_report',
  'graph_review_submit',
  'inbox_add',
  'inbox_list',
  'inbox_resolve',
  'ledger_replace_days',
  'ledger_replace_net_worth',
  'mail_collect',
  'mail_dismiss',
  'mail_list',
  'mail_read',
  'newsletter_feedback_add',
  'newsletter_feedback_remove',
  'newsletter_today',
  'notes_append_inbox',
  'notes_db_query',
  'notes_read',
  'notes_search',
  'plan_arrange',
  'plan_get',
  'plan_set_bet',
  'recall_activity',
  'recall_read',
  'recall_search',
  'recall_view',
  'run_report',
  'schedule_finish',
  'schedule_list',
  'schedule_start',
  'schedule_sync',
  'schedule_text_get',
  'schedule_text_set',
  'send_test_event',
  'tasks_add_steps',
  'tasks_complete',
  'tasks_create_inbox',
  'tasks_delete',
  'tasks_get',
  'tasks_list',
  'tasks_update',
  'watch_changes',
  'watch_control',
  'watch_create',
  'watch_read',
  'watch_view',
  'work_checkpoint',
  'work_context',
  'work_create',
  'work_export',
  'work_get',
  'work_list',
  'work_report',
].sort();
/** The operations agent's tools, exactly: the ops round's, the fix runs' and Home's self-test reset. */
const AGENT_TOOLS = [
  'ops_checkin',
  'ops_fix_list',
  'ops_fix_report',
  'ops_item_get',
  'ops_item_update',
  'ops_items_list',
  'ops_overview',
  'ops_run',
  'ops_selftest',
];
/** The narrow maintenance tool surface for AUTOMATION_ACCESS_SERVICE_TOKENS callers on main. */
const AUTOMATION_TOOLS = [
  'cloud_app_status',
  'cloud_status',
  'graph_review_pack',
  'graph_review_packs',
  'graph_review_report',
  'graph_review_submit',
  'inbox_add',
  'inbox_list',
  'inbox_resolve',
  'run_report',
];
/**
 * The owner's operations tools, exactly: the brief, item, decision and command, Home's self-test reset, and the end of
 * the brief's scheduled run.
 */
const OWNER_TOOLS = ['ops_brief', 'ops_command', 'ops_decide', 'ops_item_get', 'ops_selftest', 'schedule_finish'];
/** Each connection's tools, exactly. */
const TOOLS: Record<Role, string[]> = { main: MAIN_TOOLS, ops_agent: AGENT_TOOLS, ops_owner: OWNER_TOOLS };
/** The binding of Home's OpsAgentApi each operations connection calls, with the props Home takes its role from. */
const PROPS = { ops_agent: { role: 'agent' }, ops_owner: { role: 'owner' } } as const;

const encoder = new TextEncoder();
const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const segment = (value: unknown) => base64Url(encoder.encode(JSON.stringify(value)));

let mf: Miniflare;
let directory: string;
let jwks: { keys: Record<string, string>[] };
let sign: (claims: Record<string, unknown>) => Promise<string>;
let otherFetches = 0;
/** The calls the fake Home's OpsAgentApi received: the method, the binding's props and the input. */
const homeCalls: { method: string; props: unknown; input: unknown }[] = [];
/** What the fake Home throws instead of answering, as Home refuses a whole call; null: it answers. */
let homeThrows: string | null = null;

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const { n, e } = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as { n?: string; e?: string };
  if (n === undefined || e === undefined) throw new Error('No public key');
  jwks = { keys: [{ kty: 'RSA', n, e, kid: 'synthetic-kid', alg: 'RS256', use: 'sig' }] };
  sign = async (claims) => {
    const signed = `${segment({ alg: 'RS256', kid: 'synthetic-kid', typ: 'JWT' })}.${segment(claims)}`;
    const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, encoder.encode(signed));
    return `${signed}.${base64Url(new Uint8Array(signature))}`;
  };
  // Under Bazel the bundle takes this test's own proto package; resolved from the sources' real paths it could be an older one.
  const bundle = await build({
    ...(process.env.TEST_SRCDIR
      ? {
          nodePaths: [`${process.cwd()}/node_modules`],
          alias: { '@ziyixi/proto': `${process.cwd()}/node_modules/@ziyixi/proto` },
        }
      : {}),
    entryPoints: ['src/index.ts'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    conditions: ['workerd', 'worker', 'browser'],
    target: 'es2024',
    external: ['cloudflare:workers', 'node:*'],
    write: false,
    logLevel: 'silent',
  });
  const output = bundle.outputFiles[0];
  if (!output) throw new Error('No bundled Worker');
  directory = await mkdtemp(join(tmpdir(), 'personal-mcp-ops-gate-'));
  const unavailable = () => new Response(null, { status: 503 });
  mf = new Miniflare(
    convertV4MiniflareOptions({
      resourcePersistencePath: directory,
      workers: [
        {
          name: 'personal-mcp',
          script: output.text,
          modules: true,
          compatibilityDate: '2026-12-16',
          compatibilityFlags: ['nodejs_compat'],
          durableObjects: { SUBSCRIPTIONS: { className: 'SubscriptionStore', useSQLite: true } },
          serviceBindings: {
            TASKS: unavailable,
            TODOFY_MAIL: unavailable,
            RECALL: unavailable,
            WATCH: unavailable,
            HOME: unavailable,
            HOME_OPS_AGENT: { name: 'home-ops', entrypoint: 'OpsAgentApi', props: PROPS.ops_agent },
            HOME_OPS_OWNER: { name: 'home-ops', entrypoint: 'OpsAgentApi', props: PROPS.ops_owner },
          },
          bindings: {
            PUBLIC_HOST: HOSTS.main,
            OPS_HOST: HOSTS.ops_agent,
            OPS_OWNER_HOST: HOSTS.ops_owner,
            ACCESS_ISSUER: ISSUER,
            ACCESS_AUDIENCE: AUDIENCES.main,
            OPS_ACCESS_AUDIENCE: AUDIENCES.ops_agent,
            OPS_OWNER_ACCESS_AUDIENCE: AUDIENCES.ops_owner,
            ACCESS_OWNER: OWNER,
            OPS_ACCESS_SERVICE_TOKENS: SERVICE_TOKEN,
            AUTOMATION_ACCESS_SERVICE_TOKENS: AUTOMATION_TOKEN,
            BUILD_SHA: 'a'.repeat(40),
            CALLBACK_HOSTS: 'receiver.example.org',
          },
          outboundService: (request: Request) => {
            if (request.url === `${ISSUER}/cdn-cgi/access/certs`) return Response.json(jwks);
            otherFetches += 1;
            return new Response(null, { status: 599 });
          },
        },
        {
          // Home's OpsAgentApi, faked: it records each call with the props of the binding it came through, and answers the
          // method's synthetic answer, or throws what the test names.
          name: 'home-ops',
          modules: true,
          compatibilityDate: '2026-12-16',
          script: `import { WorkerEntrypoint } from 'cloudflare:workers';
        const ANSWERS = ${JSON.stringify(OPS_ANSWERS)};
        export class OpsAgentApi extends WorkerEntrypoint {
          async answer(method, input) {
            const recorded = await this.env.FIXTURE.fetch(new Request('https://home.fixture/call', { method: 'POST',
              body: JSON.stringify({ method, props: this.ctx.props ?? null, input }) }));
            const { throws } = await recorded.json();
            if (throws !== null) throw new Error(throws);
            return ANSWERS[method];
          }
          ${Object.keys(OPS_ANSWERS)
            .map((method) => `${method}(input) { return this.answer('${method}', input); }`)
            .join('\n          ')}
        }
        export default { fetch() { return new Response(null, { status: 404 }); } };`,
          serviceBindings: {
            FIXTURE: async (request: Request) => {
              homeCalls.push(await request.json<{ method: string; props: unknown; input: unknown }>());
              return new Response(JSON.stringify({ throws: homeThrows }), {
                headers: { 'content-type': 'application/json' },
              });
            },
          },
        },
        {
          // Home's read of the assistant's records, through a real binding to their entrypoint.
          name: 'records-probe',
          modules: true,
          compatibilityDate: '2026-12-16',
          script: `export default { async fetch(request, env) {
        return Response.json(await env.RECORDS[new URL(request.url).pathname.slice(1)]({}));
      } };`,
          serviceBindings: { RECORDS: { name: 'personal-mcp', entrypoint: 'AssistantRecords' } },
        },
      ],
    }),
  );
  await mf.ready;
});

afterAll(async () => {
  await mf.dispose();
  await rm(directory, { recursive: true, force: true });
});

const now = () => Math.floor(Date.now() / 1000);
/** A login of `email` that Access minted for `aud`. */
const login = (aud: string | string[], email = OWNER) =>
  sign({
    iss: ISSUER,
    aud: Array.isArray(aud) ? aud : [aud],
    sub: 'synthetic-user',
    email,
    iat: now() - 10,
    nbf: now() - 10,
    exp: now() + 3600,
  });
/** The assertion Access sends for a service token (no email; its client ID in common_name). */
const service = (aud: string, client = SERVICE_TOKEN) =>
  sign({ iss: ISSUER, aud: [aud], sub: '', common_name: client, iat: now() - 10, nbf: now() - 10, exp: now() + 3600 });

async function post(
  host: string,
  method: string,
  token?: string,
  extra: { origin?: string; path?: string; params?: Record<string, unknown> } = {},
) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': '2026-07-28',
    'Mcp-Method': method,
  };
  if (method === 'tools/call') headers['Mcp-Name'] = String(extra.params?.name);
  if (token !== undefined) headers['cf-access-jwt-assertion'] = token;
  if (extra.origin !== undefined) headers.Origin = extra.origin;
  return mf.dispatchFetch(`https://${host}${extra.path ?? '/mcp'}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...extra.params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'synthetic-test', version: '1.0.0' },
        },
      },
    }),
  });
}

type CallReply = { result?: { isError?: boolean; structuredContent?: unknown }; error?: unknown };

/** `tool` called with `input` on the connection `role` with `token`; the reply of a request the connection let in. */
async function callTool(role: Role, token: string, tool: string, input: Record<string, unknown>): Promise<CallReply> {
  const response = await post(HOSTS[role], 'tools/call', token, { params: { name: tool, arguments: input } });
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(text) as CallReply;
}

async function toolNames(role: Role, token: string): Promise<string[]> {
  const response = await post(HOSTS[role], 'tools/list', token);
  const reply = (await response.json()) as { result?: { tools: { name: string }[] }; error?: unknown };
  expect(response.status, JSON.stringify(reply)).toBe(200);
  expect(reply.error).toBeUndefined();
  return (reply.result?.tools ?? []).map((tool) => tool.name).sort();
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
  expect(MAIN_TOOLS.filter((name) => name.startsWith('ops_'))).toEqual([]);
  // An operations connection answers MCP as its own server: tools, and no events.
  for (const role of ['ops_agent', 'ops_owner'] as const) {
    const discovered = await post(HOSTS[role], 'server/discover', await login(AUDIENCES[role]));
    const reply = (await discovered.json()) as { result: { capabilities: Record<string, unknown> } };
    expect(discovered.status).toBe(200);
    expect(reply.result.capabilities).toHaveProperty('tools');
    expect(reply.result.capabilities).not.toHaveProperty('events');
    const events = (await (await post(HOSTS[role], 'events/list', await login(AUDIENCES[role]))).json()) as {
      result?: unknown;
      error?: unknown;
    };
    expect(events.result).toBeUndefined();
    expect(events.error).toBeDefined();
  }
});

it('a token of one connection is refused on every other, in both directions', async () => {
  for (const issued of ROLES) {
    const token = await login(AUDIENCES[issued]);
    for (const presented of ROLES.filter((role) => role !== issued)) {
      await refused(await post(HOSTS[presented], 'tools/list', token), token);
    }
  }
  // An operations connection takes a token that names its audience and nothing else: one also minted for another
  // connection is refused, whichever comes first. The main connection still accepts any token that names its audience.
  for (const [role, other] of [
    ['ops_agent', 'main'],
    ['ops_agent', 'ops_owner'],
    ['ops_owner', 'main'],
    ['ops_owner', 'ops_agent'],
  ] as const) {
    for (const aud of [
      [AUDIENCES[role], AUDIENCES[other]],
      [AUDIENCES[other], AUDIENCES[role]],
    ]) {
      const token = await login(aud);
      await refused(await post(HOSTS[role], 'tools/list', token), token);
    }
  }
  expect(await toolNames('main', await login([AUDIENCES.main, AUDIENCES.ops_agent]))).toEqual(MAIN_TOOLS);
});

it("only the agent's connection accepts the operations agent's service token", async () => {
  expect(await toolNames('ops_agent', await service(AUDIENCES.ops_agent))).toEqual(AGENT_TOOLS);
  // The operations agent's own service token reaches Home through the agent's binding.
  homeCalls.length = 0;
  expect(
    (await callTool('ops_agent', await service(AUDIENCES.ops_agent), 'ops_overview', {})).result?.structuredContent,
  ).toEqual(OPS_ANSWERS.readOverview);
  expect(homeCalls).toEqual([{ method: 'readOverview', props: PROPS.ops_agent, input: {} }]);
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
  expect(await toolNames('ops_owner', await login(AUDIENCES.ops_owner, 'Owner@Example.org'))).toEqual(OWNER_TOOLS);
});

it("hosts and paths a connection does not serve are not found, and a browser Origin must be the connection's own", async () => {
  for (const url of [
    'https://other.example.org/mcp',
    'https://mcp.example.org.other.example/mcp',
    'http://127.0.0.1/mcp',
    `https://${HOSTS.ops_agent}/owner/restore`,
    `https://${HOSTS.ops_owner}/owner/restore`,
    `https://${HOSTS.ops_agent}/`,
  ]) {
    const response = await mf.dispatchFetch(url, {
      method: 'POST',
      headers: { 'cf-access-jwt-assertion': await login(AUDIENCES.ops_agent) },
    });
    expect(response.status, url).toBe(404);
    await response.arrayBuffer();
  }
  // The owner's restore call stays on the main connection.
  const restore = await mf.dispatchFetch(`https://${HOSTS.main}/owner/restore`, {
    headers: { 'cf-access-jwt-assertion': await login(AUDIENCES.main) },
  });
  expect(restore.status).toBe(200);
  await restore.arrayBuffer();
  for (const role of ROLES) {
    const token = await login(AUDIENCES[role]);
    for (const other of ROLES.filter((candidate) => candidate !== role)) {
      const response = await post(HOSTS[role], 'tools/list', token, { origin: `https://${HOSTS[other]}` });
      expect(response.status).toBe(403);
      await response.arrayBuffer();
    }
    expect(
      await (await post(HOSTS[role], 'tools/list', token, { origin: `https://${HOSTS[role]}` })).json(),
    ).toHaveProperty('result.tools');
  }
  // Nothing but the issuer's keys was fetched from outside: no source or callback.
  expect(otherFetches).toBe(0);
});

it("each operations tool reaches Home's ops entrypoint only through its own connection's binding, with that binding's props", async () => {
  for (const role of ['ops_agent', 'ops_owner'] as const) {
    const token = await login(AUDIENCES[role]);
    for (const [tool, input] of Object.entries(OPS_INPUTS[role])) {
      homeCalls.length = 0;
      const method = (OPS_METHODS[role] as Record<string, keyof typeof OPS_ANSWERS>)[tool];
      if (method === undefined) throw new Error(`no method for ${tool}`);
      const reply = await callTool(role, token, tool, input);
      expect(reply.error, tool).toBeUndefined();
      expect(reply.result?.isError, tool).toBeUndefined();
      expect(reply.result?.structuredContent, tool).toEqual(OPS_ANSWERS[method]);
      expect(homeCalls, `${role} ${tool}`).toEqual([{ method, props: PROPS[role], input }]);
    }
  }
});

it("a call Home refuses as a whole comes back across the binding as the tool error of its code, and nothing else of Home's text", async () => {
  const token = await login(AUDIENCES.ops_agent);
  try {
    for (const [thrown, code, message] of [
      ['restore_running', 'restore_running', /restoring a backup/],
      ['synthetic failure at a secret place', 'OPS_UNAVAILABLE', /did not answer/],
    ] as const) {
      homeThrows = thrown;
      homeCalls.length = 0;
      const reply = await callTool('ops_agent', token, 'ops_overview', {});
      expect(reply.result, thrown).toMatchObject({ isError: true, structuredContent: { error: { code } } });
      expect(
        (reply.result?.structuredContent as { error: { message: string } } | undefined)?.error.message,
        thrown,
      ).toMatch(message);
      expect(JSON.stringify(reply)).not.toContain('secret');
      expect(homeCalls, thrown).toEqual([{ method: 'readOverview', props: PROPS.ops_agent, input: {} }]);
    }
  } finally {
    homeThrows = null;
  }
});

it('a tool of one connection is called on no other, and a token of one connection calls nothing on another', async () => {
  homeCalls.length = 0;
  const tokens = {
    main: await login(AUDIENCES.main),
    ops_agent: await login(AUDIENCES.ops_agent),
    ops_owner: await login(AUDIENCES.ops_owner),
  };
  const foreign: [Role, string, Record<string, unknown>][] = [
    ['main', 'ops_overview', {}],
    ['main', 'ops_brief', { mode: 'full' }],
    ['ops_agent', 'ops_decide', OPS_INPUTS.ops_owner.ops_decide],
    ['ops_agent', 'ops_brief', { mode: 'full' }],
    ['ops_agent', 'tasks_list', {}],
    ['ops_owner', 'ops_run', OPS_INPUTS.ops_agent.ops_run],
    ['ops_owner', 'ops_checkin', { action: 'start' }],
    ['ops_owner', 'cloud_status', {}],
  ];
  for (const [role, tool, input] of foreign) {
    const reply = await callTool(role, tokens[role], tool, input);
    expect(reply.error !== undefined || reply.result?.isError === true, `${role} ${tool}`).toBe(true);
  }
  // Each connection's token, presented on either other connection, calls none of its tools, in both directions.
  for (const issued of ROLES) {
    for (const presented of ROLES.filter((role) => role !== issued)) {
      const tool =
        presented === 'main' ? 'connection_status' : presented === 'ops_agent' ? 'ops_overview' : 'ops_brief';
      const input = presented === 'ops_owner' ? { mode: 'full' } : {};
      await refused(
        await post(HOSTS[presented], 'tools/call', tokens[issued], { params: { name: tool, arguments: input } }),
        tokens[issued],
      );
    }
  }
  // A write of the round without its lease never reaches Home.
  const unleased = Object.fromEntries(
    Object.entries(OPS_INPUTS.ops_agent.ops_run).filter(([key]) => key !== 'lease_id' && key !== 'token'),
  );
  const reply = await callTool('ops_agent', tokens.ops_agent, 'ops_run', unleased);
  expect(reply.error !== undefined || reply.result?.isError === true).toBe(true);
  expect(homeCalls).toEqual([]);
});

it('automation service token on main sees only the narrow maintenance toolset and cannot restore or access personal tools', async () => {
  const autoToken = await service(AUDIENCES.main, AUTOMATION_TOKEN);
  expect(await toolNames('main', autoToken)).toEqual(AUTOMATION_TOOLS);
  // Refused on /owner/restore and on both operations hosts.
  const restore = await mf.dispatchFetch(`https://${HOSTS.main}/owner/restore`, {
    headers: { 'cf-access-jwt-assertion': autoToken },
  });
  expect(restore.status).toBe(403);
  expect(await restore.json()).toEqual({ error: 'owner_required' });
  await refused(
    await post(HOSTS.ops_agent, 'tools/list', await service(AUDIENCES.ops_agent, AUTOMATION_TOKEN)),
    autoToken,
  );
  await refused(
    await post(HOSTS.ops_owner, 'tools/list', await service(AUDIENCES.ops_owner, AUTOMATION_TOKEN)),
    autoToken,
  );
  // Cannot call personal tools like mail_list, tasks_list, or day_brief.
  for (const forbidden of ['mail_list', 'tasks_list', 'day_brief', 'notes_search', 'work_list']) {
    const res = await callTool('main', autoToken, forbidden, {});
    expect(res.error !== undefined || res.result?.isError === true, forbidden).toBe(true);
  }
  // Can record and triage agent_inbox items, cannot approve them.
  const added = await callTool('main', autoToken, 'inbox_add', {
    kind: 'rule_candidate',
    source: 'ci_health',
    title: 'Synthetic runtime candidate',
    detail: 'Candidate added via automation token.',
    dedupe_key: 'ci-health:runtime-test',
  });
  const id = (added.result?.structuredContent as { item: { id: string } }).item.id;
  const approveDenied = await callTool('main', autoToken, 'inbox_resolve', { id, status: 'approved' });
  expect(approveDenied.error !== undefined || approveDenied.result?.isError === true).toBe(true);
  const triaged = await callTool('main', autoToken, 'inbox_resolve', { id, status: 'triaged', note: 'Reviewed' });
  expect(triaged.result?.isError).toBeUndefined();
  expect((triaged.result?.structuredContent as { item: { status: string } }).item.status).toBe('triaged');
  // Owner can read the same item and approve it.
  const ownerToken = await login(AUDIENCES.main);
  const approved = await callTool('main', ownerToken, 'inbox_resolve', { id, status: 'approved' });
  expect((approved.result?.structuredContent as { item: { status: string } }).item.status).toBe('approved');
});

it("serves Home the assistant's records, with a round recorded from its check-in on another connection", async () => {
  const owner = await login(AUDIENCES.main);
  const task = {
    trigger_id: 'trig_round',
    name: 'Synthetic round',
    cron: `0 ${String(new Date().getUTCHours())} * * *`,
    enabled: true,
    task: 'round',
    evidence: 'ops_round',
    valid_minutes: 1440,
  };
  const brief = { ...task, trigger_id: 'trig_brief', name: 'Synthetic brief', task: 'brief', evidence: 'ops_brief' };
  await callTool('main', owner, 'schedule_sync', { channel: 'chan_synthetic', tasks: [task, brief] });
  const rule = { key: 'rule', title: 'Synthetic', subject: 'Synthetic', kind: 'decision', text: 'Synthetic rule.' };
  await callTool('main', owner, 'agreement_set', rule);
  await callTool('ops_agent', await login(AUDIENCES.ops_agent), 'ops_checkin', { action: 'start' });
  // The brief's task starts and ends its run on the one connection it uses.
  const ownerOps = await login(AUDIENCES.ops_owner);
  const read = await callTool('ops_owner', ownerOps, 'ops_brief', { mode: 'full' });
  expect(read.result?.structuredContent).toMatchObject({ schedule: { task: 'brief', go: true } });
  await callTool('ops_owner', ownerOps, 'schedule_finish', { task: 'brief', outcome: 'done' });
  const probe = await mf.getWorker('records-probe');
  const records = async (method: string) => (await probe.fetch(`https://records.internal/${method}`)).json();
  expect(await records('readSchedules')).toMatchObject({
    tasks: [
      { task: 'brief', runs: [{ state: 'done' }] },
      { task: 'round', runs: [{ state: 'running' }] },
    ],
  });
  expect(await records('readAgreements')).toMatchObject({
    agreements: [{ key: 'rule', state: 'in_force', versions: [{ text: 'Synthetic rule.' }] }],
  });
  // The same calls showed the server that this assistant reaches all three connections.
  const check = (await callTool('main', owner, 'assistant_check', {})).result?.structuredContent as {
    you: string;
    checks: { id: string; state: string }[];
  };
  expect(check.you).toBe('synthetic-test');
  expect(check.checks.filter(({ id }) => id.startsWith('connection_')).map(({ state }) => state)).toEqual([
    'ok',
    'ok',
    'ok',
  ]);
  const setup = await callTool('main', owner, 'assistant_setup', { part: 'skill' });
  expect((setup.result?.structuredContent as { text: string }).text).toContain('name: personal-cloud');
});
