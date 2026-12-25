import { expect, it } from 'vitest';
import { askedOf, refusalOf } from '../src/requests.ts';

const NOW = Date.parse('2026-12-25T18:00:00Z');
const SECRET = 'synthetic-private-value';
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request('https://mcp.example.org/mcp', {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

it('reads who asks for what in which protocol, from either generation of clients', async () => {
  const envelope = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'claude-ai', version: '2' },
  };
  const argument = { 'io.modelcontextprotocol/clientInfo': { name: 'argument' }, protocolVersion: '2000-01-01' };
  expect(
    await askedOf(post({ method: 'tools/call', params: { name: 'x', arguments: argument, _meta: envelope } })),
  ).toEqual({ client: { name: 'claude-ai', version: '2' }, method: 'tools/call', protocol: '2026-07-28' });

  const clientInfo = { name: 'older-client', version: '1' };
  expect(
    await askedOf(
      post({ method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo } }),
    ),
  ).toEqual({ client: clientInfo, method: 'initialize', protocol: '2025-06-18' });
  // After that such a client names only its protocol, and in a header; what else its parameters hold is no name.
  expect(
    await askedOf(post({ method: 'tools/list', params: { clientInfo } }, { 'mcp-protocol-version': '2025-06-18' })),
  ).toEqual({ client: null, method: 'tools/list', protocol: '2025-06-18' });
});

it('takes nothing that is no method, version or JSON', async () => {
  const nothing = { client: null, method: null, protocol: null };
  for (const body of ['', 'not json', 'null', '[]', '3', '{"params":null}', '{"params":{"_meta":3}}'])
    expect(await askedOf(post(body)), body).toEqual(nothing);
  expect(
    await askedOf(post({ method: `tools/call ${SECRET}` }, { 'mcp-protocol-version': `2025-06-18 ${SECRET}` })),
  ).toEqual(nothing);
  expect(await askedOf(post({ method: 'x'.repeat(41) }))).toEqual(nothing);
  expect(await askedOf(new Request('https://mcp.example.org/mcp'))).toEqual(nothing);
});

it('keeps of a refusal when, where and why, and never what was asked or answered', async () => {
  const asked = { client: { name: 'older-client', version: '1' }, method: 'initialize', protocol: '2025-06-18' };
  const answer = { jsonrpc: '2.0', id: 1, error: { code: -32022, message: SECRET, data: { requested: SECRET } } };
  const response = Response.json(answer, { status: 400 });
  const kept = {
    at: NOW,
    connection: 'main',
    http_status: 400,
    rpc_code: -32022,
    method: 'initialize',
    protocol_version: '2025-06-18',
    client: 'older-client',
  };
  expect(await refusalOf(asked, 'main', response, NOW)).toEqual(kept);
  // The client still gets the whole answer.
  expect(await response.json()).toEqual(answer);

  const nobody = { client: null, method: null, protocol: null };
  expect(await refusalOf(nobody, 'ops_agent', new Response('no JSON', { status: 413 }), NOW)).toEqual({
    ...kept,
    connection: 'ops_agent',
    http_status: 413,
    rpc_code: null,
    method: null,
    protocol_version: null,
    client: null,
  });
  // An accepted request, and a method that is not there, which clients try to learn what a server offers.
  expect(await refusalOf(asked, 'main', Response.json({ result: {} }), NOW)).toBeNull();
  expect(await refusalOf(asked, 'main', Response.json({ error: { code: -32601 } }, { status: 404 }), NOW)).toBeNull();
  expect(await refusalOf(asked, 'main', new Response(null, { status: 202 }), NOW)).toBeNull();
});
