import { expect, it } from 'vitest';
import { authenticate } from '../src/auth.ts';
import { connectionFor } from '../src/connections.ts';
import type { Env } from '../src/env.ts';

const env = {
  ACCESS_ISSUER: 'https://test.cloudflareaccess.com',
  ACCESS_AUDIENCE: 'test-aud',
  ACCESS_OWNER: 'owner@example.org',
  PUBLIC_HOST: 'mcp.example.org',
  CALLBACK_HOSTS: '',
  OPS_HOST: 'agent.example.org',
  OPS_ACCESS_AUDIENCE: 'agent-aud',
  OPS_OWNER_HOST: 'console.example.org',
  OPS_OWNER_ACCESS_AUDIENCE: 'console-aud',
} as Env;

it('requires the Access assertion instead of a browser cookie', async () => {
  const reply = await authenticate(
    new Request('https://mcp.example.org/mcp', { headers: { cookie: 'CF_Authorization=browser-cookie' } }),
    env,
    'main',
  );
  expect(reply).toEqual({ ok: false, failure: 'missing_token', detail: 'no_token' });
});

it('allows local tests without enabling a public bypass', async () => {
  const local = { ...env, DEV_AUTH_BYPASS: 'true' };
  expect((await authenticate(new Request('http://127.0.0.1/mcp'), local, 'main')).ok).toBe(true);
  expect((await authenticate(new Request('https://mcp.example.org/mcp'), local, 'main')).ok).toBe(false);
});

it('leaves the MCP request body readable after authentication', async () => {
  const request = new Request('http://127.0.0.1/mcp', { method: 'POST', body: '{"jsonrpc":"2.0"}' });
  await authenticate(request, { ...env, DEV_AUTH_BYPASS: 'true' }, 'main');
  expect(await request.text()).toBe('{"jsonrpc":"2.0"}');
});

it('the operations connections have no development bypass, no cookie, and nothing to check before their audience', async () => {
  const local = { ...env, DEV_AUTH_BYPASS: 'true' };
  for (const role of ['ops_agent', 'ops_owner'] as const) {
    expect(await authenticate(new Request('http://127.0.0.1/mcp'), local, role)).toEqual({
      ok: false,
      failure: 'missing_token',
      detail: 'no_token',
    });
    expect(
      await authenticate(
        new Request('https://agent.example.org/mcp', { headers: { cookie: 'CF_Authorization=browser-cookie' } }),
        env,
        role,
      ),
    ).toEqual({ ok: false, failure: 'missing_token', detail: 'no_token' });
  }
  // Until the exporter records a connection's audience, its connection refuses everything as unconfigured.
  expect(
    await authenticate(new Request('https://agent.example.org/mcp'), { ...env, OPS_ACCESS_AUDIENCE: '' }, 'ops_agent'),
  ).toEqual({ ok: false, failure: 'not_configured' });
  expect(
    await authenticate(
      new Request('https://console.example.org/mcp'),
      { ...env, OPS_OWNER_ACCESS_AUDIENCE: '' },
      'ops_owner',
    ),
  ).toEqual({ ok: false, failure: 'not_configured' });
  // A malformed service-token list fails its connection closed and leaves the others alone.
  const malformed = { ...env, OPS_ACCESS_SERVICE_TOKENS: 'has space' };
  expect(await authenticate(new Request('https://agent.example.org/mcp'), malformed, 'ops_agent')).toEqual({
    ok: false,
    failure: 'not_configured',
  });
  expect(await authenticate(new Request('https://console.example.org/mcp'), malformed, 'ops_owner')).toEqual({
    ok: false,
    failure: 'missing_token',
    detail: 'no_token',
  });
  const malformedAuto = { ...env, AUTOMATION_ACCESS_SERVICE_TOKENS: 'has space' };
  expect(await authenticate(new Request('https://mcp.example.org/mcp'), malformedAuto, 'main')).toEqual({
    ok: false,
    failure: 'not_configured',
  });
  expect(await authenticate(new Request('https://agent.example.org/mcp'), malformedAuto, 'ops_agent')).toEqual({
    ok: false,
    failure: 'missing_token',
    detail: 'no_token',
  });
});

it('a request belongs to the connection its host names, and to none for any other host', () => {
  const role = (url: string, hosts: Env = env) => connectionFor(new URL(url), hosts)?.role ?? null;
  expect(role('https://mcp.example.org/mcp')).toBe('main');
  expect(role('https://agent.example.org/mcp')).toBe('ops_agent');
  expect(role('https://console.example.org/mcp')).toBe('ops_owner');
  for (const url of [
    'https://other.example.org/mcp',
    'https://mcp.example.org.evil.example/mcp',
    'http://127.0.0.1/mcp',
  ]) {
    expect(role(url)).toBeNull();
  }
  // The development bypass makes plain HTTP to a loopback host the main connection, as before; nothing else changes.
  const local = { ...env, DEV_AUTH_BYPASS: 'true' };
  for (const url of ['http://127.0.0.1/mcp', 'http://localhost/mcp', 'http://[::1]/mcp'])
    expect(role(url, local)).toBe('main');
  expect(role('https://127.0.0.1/mcp', local)).toBeNull();
  expect(connectionFor(new URL('http://127.0.0.1/mcp'), local)?.host).toBe('mcp.example.org');
  // An operations connection without a host is not served.
  expect(role('https://agent.example.org/mcp', { ...env, OPS_HOST: '' })).toBeNull();
  // Only the main connection serves the owner's restore call.
  expect([...(connectionFor(new URL('https://mcp.example.org/'), env)?.paths ?? [])]).toEqual([
    '/mcp',
    '/owner/restore',
  ]);
  for (const url of ['https://agent.example.org/', 'https://console.example.org/']) {
    expect([...(connectionFor(new URL(url), env)?.paths ?? [])]).toEqual(['/mcp']);
  }
});
