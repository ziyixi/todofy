/**
 * The console's `Ops` entrypoint in workerd, as Home will reach it through a service binding (the Worker
 * "console-ops"): status() reports the deployed console healthy without one request leaving the Worker, setGuard()
 * refuses, and each piece of configuration or the static assets missing raises its signal. Synthetic values only.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { testIssuer } from '../../../../tools/worker-test/jwt.mts';
import { HOST, startHarness, type Harness } from './harness.ts';

const started: Harness[] = [];
afterEach(async () => {
  await Promise.all(started.splice(0).map((harness) => harness.dispose()));
});

async function harness(options: Parameters<typeof startHarness>[1] = {}): Promise<Harness> {
  const h = await startHarness((await testIssuer()).jwks, options);
  started.push(h);
  return h;
}

describe('Ops', () => {
  it('reports the deployed console healthy and sends nothing anywhere', async () => {
    const h = await harness();
    const { status, body } = await h.ops('status');
    expect(status).toBe(200);
    expect(body).toMatchObject({
      version: 'ops-v1',
      app: 'newsletter-console',
      health: 'ok',
      modes: { maintenance: false },
      guard: { level: 'normal' },
      signals: [],
      counters: {},
      last_backup_at: null,
      ui_url: `https://${HOST}/`,
      capabilities: [],
    });
    expect(h.outbound).toEqual([]);
  });

  it('refuses a guard: the console has no background work to defer', async () => {
    const h = await harness();
    expect(await h.ops('setGuard')).toEqual({ status: 400, body: { error: 'invalid_input' } });
  });

  it('raises a signal for missing Access settings, an unusable Newsletter origin and missing static assets', async () => {
    const h = await harness({
      vars: { ACCESS_AUDIENCE: null, NEWSLETTER_ORIGIN: 'http://runtime.example.test' },
      assets: () => new Response('missing', { status: 404, headers: { 'content-type': 'text/plain' } }),
    });
    const { body } = await h.ops('status');
    expect(body).toMatchObject({
      health: 'degraded',
      signals: [
        { code: 'access_not_configured', severity: 'critical' },
        { code: 'ui_unavailable', severity: 'critical' },
        { code: 'upstream_not_configured', severity: 'critical' },
      ],
    });
    expect(h.outbound).toEqual([]);
  });

  it('reports the page unavailable without PUBLIC_HOST, which every owner request is checked against', async () => {
    const h = await harness({ vars: { PUBLIC_HOST: null } });
    const { body } = await h.ops('status');
    expect(body).toMatchObject({
      health: 'degraded',
      ui_url: null,
      signals: [{ code: 'ui_unavailable', severity: 'critical' }],
    });
  });

  it('reports the static assets failing outright as unavailable, the rest healthy', async () => {
    const h = await harness({
      assets: () => {
        throw new Error('synthetic assets failure');
      },
    });
    const { body } = await h.ops('status');
    expect(body).toMatchObject({ health: 'degraded', signals: [{ code: 'ui_unavailable', severity: 'critical' }] });
  });
});
