import { McpServer } from '@modelcontextprotocol/server';
import { expect, it } from 'vitest';
import { type Asked, askedByPage, askedOf, isOlder, refusalOf, serveOlder } from '../src/requests.ts';

const NOW = Date.parse('2026-12-25T18:00:00Z');
const SECRET = 'synthetic-private-value';
const NOTHING: Asked = { client: null, method: null, protocol: null, origin: null, single: false };
const ENVELOPE = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'claude-ai', version: '2' },
};
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request('https://mcp.example.org/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const message = (method: string, params: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id: 1, method, params });

it('reads who asks for what in which protocol, from either generation of clients', async () => {
  const argument = { 'io.modelcontextprotocol/clientInfo': { name: 'argument' }, protocolVersion: '2000-01-01' };
  expect(await askedOf(post(message('tools/call', { name: 'x', arguments: argument, _meta: ENVELOPE })))).toEqual({
    ...NOTHING,
    client: { name: 'claude-ai', version: '2' },
    method: 'tools/call',
    protocol: '2026-07-28',
    single: true,
  });

  // An older client's version says the protocol too, so a product that goes from one to the other shows in the list.
  const clientInfo = { name: 'older-client', version: '1' };
  const first = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo };
  expect(await askedOf(post(message('initialize', first)))).toEqual({
    ...NOTHING,
    client: { name: 'older-client', version: '1 (MCP 2025-06-18)' },
    method: 'initialize',
    protocol: '2025-06-18',
    single: true,
  });
  // After that such a client names only its protocol, and in a header; what else its parameters hold is no name.
  expect(await askedOf(post(message('tools/list', { clientInfo }), { 'mcp-protocol-version': '2025-06-18' }))).toEqual({
    ...NOTHING,
    method: 'tools/list',
    protocol: '2025-06-18',
    single: true,
  });
});

it('takes nothing that is no method, version or JSON, and of a page only its host', async () => {
  for (const body of ['', 'not json', 'null', '[]', '3', '{"params":null}', '{"params":{"_meta":3}}'])
    expect(await askedOf(post(body)), body).toEqual(NOTHING);
  expect(
    await askedOf(post({ method: `tools/call ${SECRET}` }, { 'mcp-protocol-version': `2025-06-18 ${SECRET}` })),
  ).toEqual(NOTHING);
  expect(await askedOf(post({ method: 'x'.repeat(41) }))).toEqual(NOTHING);
  expect(await askedOf(new Request('https://mcp.example.org/mcp'))).toEqual(NOTHING);
  for (const [origin, host] of [
    [`https://page.example.org:8443/${SECRET}?token=${SECRET}`, 'page.example.org'],
    ['null', 'opaque'],
    [SECRET, 'opaque'],
  ] as const)
    expect((await askedOf(post('', { origin }))).origin).toBe(host);
  // Of a page of another host nothing else is read.
  const params = { clientInfo: { name: SECRET } };
  expect(askedByPage(post(message('initialize', params), { origin: 'https://page.example.org' }))).toEqual({
    ...NOTHING,
    origin: 'page.example.org',
  });
});

it('serves an older client one request at a time, and leaves every other request to the strict handler', async () => {
  const older = async (request: Request) => isOlder(await askedOf(request.clone()), request);
  expect(await older(post(message('tools/list')))).toBe(true);
  expect(await older(post(message('initialize', { protocolVersion: '2025-06-18' })))).toBe(true);
  for (const other of [
    post(message('tools/list', { _meta: ENVELOPE })),
    post(message('tools/list'), { 'mcp-protocol-version': '2026-07-28' }),
    post([message('tools/list'), message('ping')]),
    post({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    post({ jsonrpc: '2.0', id: 1, result: {} }),
    post('not json'),
    new Request('https://mcp.example.org/mcp'),
  ])
    expect(await older(other)).toBe(false);
});

it('answers an older client with JSON once the work is done, whatever answers it lists', async () => {
  for (const accept of ['application/json', '*/*', 'application/json, text/event-stream']) {
    const done: string[] = [];
    const server = new McpServer({ name: 'synthetic', version: '1' }, { capabilities: { tools: {} } });
    server.registerTool('slow', { description: 'Synthetic.' }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      done.push('written');
      return { content: [{ type: 'text', text: 'ok' }] };
    });
    const response = await serveOlder(post(message('tools/call', { name: 'slow' }), { accept }), server);
    expect(done, accept).toEqual(['written']);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toMatchObject({ id: 1, result: { content: [{ text: 'ok' }] } });
  }
});

it('keeps of a refusal when, where and why, and never what was asked or answered', async () => {
  const asked: Asked = {
    client: { name: 'older-client', version: '1' },
    method: 'initialize',
    protocol: '2025-06-18',
    origin: 'page.example.org',
    single: true,
  };
  const answer = { jsonrpc: '2.0', id: 1, error: { code: -32022, message: SECRET, data: { requested: SECRET } } };
  const kept = {
    at: NOW,
    connection: 'main',
    http_status: 400,
    rpc_code: -32022,
    method: 'initialize',
    protocol_version: '2025-06-18',
    client: 'older-client',
    origin_host: 'page.example.org',
  };
  const response = Response.json(answer, { status: 400 });
  expect(await refusalOf(asked, 'main', response, NOW)).toEqual(kept);
  // The client still gets the whole answer.
  expect(await response.json()).toEqual(answer);
  // An older client that may not connect is told so with 200.
  expect(await refusalOf(asked, 'main', Response.json(answer), NOW)).toEqual({ ...kept, http_status: 200 });

  expect(await refusalOf(NOTHING, 'ops_agent', new Response('no JSON', { status: 413 }), NOW)).toEqual({
    at: NOW,
    connection: 'ops_agent',
    http_status: 413,
    rpc_code: null,
    method: null,
    protocol_version: null,
    client: null,
    origin_host: null,
  });
});

it('takes no answer for a refusal', async () => {
  const connect: Asked = { ...NOTHING, method: 'initialize' };
  const call: Asked = { ...NOTHING, method: 'tools/call' };
  expect(await refusalOf(connect, 'main', Response.json({ result: {} }), NOW)).toBeNull();
  expect(await refusalOf(NOTHING, 'main', new Response(null, { status: 202 }), NOW)).toBeNull();
  // A tool that says no was called.
  expect(await refusalOf(call, 'main', Response.json({ error: { code: -32602 } }), NOW)).toBeNull();
  // A connecting message that wants no answer gets none.
  expect(await refusalOf(connect, 'main', new Response(null, { status: 202 }), NOW)).toBeNull();
  // Clients try a method to learn whether a server has it. One that cannot even connect was refused.
  const absent = () => Response.json({ error: { code: -32601 } }, { status: 404 });
  expect(await refusalOf(call, 'main', absent(), NOW)).toBeNull();
  expect(await refusalOf(connect, 'main', absent(), NOW)).toMatchObject({ http_status: 404, rpc_code: -32601 });
});
