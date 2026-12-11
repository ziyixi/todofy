import { afterEach, describe, expect, it } from 'vitest';
import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import fixture from '../../../../contracts/fleet-report-v1/fixtures/healthy.json';
import { AT, KEY, NOW, startHarness, type Harness } from './harness.ts';

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.mf.dispose();
  harness = undefined;
});
async function start(): Promise<Harness> {
  harness = await startHarness();
  return harness;
}

describe('real workerd SQLite receipt persistence', () => {
  it('never invents healthy status before a host has reported', async () => {
    const h = await start();
    expect(await h.view()).toMatchObject({ freshness: 'never_seen' });
    for (const app of ['fleet', 'newsletter'] as const) {
      expect(await h.status(app, AT)).toMatchObject({
        app,
        health: 'degraded',
        counters: {},
        capabilities: [],
        signals: [{ code: 'host_never_seen', severity: 'warning' }],
      });
    }
  });
  it('persists metadata and identical duplicates do not refresh the clock', async () => {
    const h = await start();
    expect((await h.send(fixture)).status).toBe(200);
    expect(await (await h.accept(fixture, AT + 5 * 60_000)).json()).toEqual({ accepted: false, sequence: 1 });
    expect(await h.view(AT + 11 * 60_000)).toMatchObject({
      receive_time: NOW,
      freshness: 'stale',
      report: { sequence: 1 },
    });
    expect((await h.send({ ...fixture, disk_used_percent: 22 })).status).toBe(409);
    expect((await h.send({ ...fixture, sequence: 2, receipt_id: 'f47ab98a-3b34-4dd3-8924-2a1ead4da4dc' })).status).toBe(
      200,
    );
    expect((await h.send(fixture)).status).toBe(409);
  });
  it('does not reuse old business counters or paused mode after reports become stale', async () => {
    const h = await start();
    expect(
      (await h.send({ ...fixture, newsletter: { ...fixture.newsletter, drain_state: 'frozen', queued_count: 9 } }))
        .status,
    ).toBe(200);
    expect(await h.status('newsletter', AT + 21 * 60_000)).toMatchObject({
      health: 'degraded',
      signals: [{ code: 'host_missing', severity: 'critical' }],
      counters: { heartbeat_age_seconds: 1260 },
      modes: { maintenance: false, deployment_paused: false },
    });
  });
  it('retains config identities for Fleet and projects clocks only while the host receipt is fresh', async () => {
    const h = await start();
    const config = {
      active_revision: '1'.repeat(40),
      active_digest: 'a'.repeat(64),
      wanted_revision: '2'.repeat(40),
      wanted_digest: 'b'.repeat(64),
      wanted_commit: '3'.repeat(40),
      last_attempt_time: NOW,
      error: 'CONFIG_ACTIVATION_FAILED',
    };
    expect((await h.send({ ...fixture, newsletter: { ...fixture.newsletter, config_sync: config } })).status).toBe(200);
    expect(await h.view()).toMatchObject({ report: { newsletter: { config_sync: config } } });
    const fresh = await h.status('newsletter', AT);
    expect(fresh.signals).toContainEqual({ code: 'newsletter_config_failed', severity: 'warning', metrics: {} });
    expect(fresh.counters).toMatchObject({
      newsletter_config_last_attempt_at: AT / 1000,
      newsletter_config_attempt_age_seconds: 0,
    });
    expect(await h.status('newsletter', AT + 21 * 60_000)).toMatchObject({
      signals: [{ code: 'host_missing', severity: 'critical' }],
      counters: { heartbeat_age_seconds: 1260 },
    });
  });
  it('requires runtime evidence even when the Pod and application process look healthy', async () => {
    const h = await start();
    expect((await h.send({ ...fixture, runtime: null })).status).toBe(200);
    expect(await h.status('newsletter', AT)).toMatchObject({
      health: 'degraded',
      signals: [
        { code: 'newsletter_unavailable', severity: 'critical' },
        { code: 'deployment_pending', severity: 'warning' },
        { code: 'newsletter_delivery_overdue', severity: 'warning' },
        { code: 'newsletter_config_unobserved', severity: 'info' },
      ],
    });
  });
  it('warns on unknown side effects only, without claiming a process failure or resolving source records', async () => {
    const h = await start();
    const unknownByKind = {
      interrupted_activities: 0,
      packets: 0,
      workflow_attempts: 30,
      notion_entities: 0,
      notion_versions: 0,
      delivery: 2,
    };
    const report = structuredClone({
      ...fixture,
      newsletter: {
        ...fixture.newsletter,
        unknown_count: 32,
        unknown_revision: 7,
        unknown_by_kind: unknownByKind,
        latest_delivery_state: 'provider_accepted',
        latest_delivery_time: '2026-10-02T23:00:00Z',
      },
    });
    const workload = report.runtime.workloads[0];
    if (!workload) throw new Error('missing fixture workload');
    workload.health_state = 'degraded';
    workload.unknown_count = 32;
    expect((await h.send(report)).status).toBe(200);
    expect(await h.status('newsletter', AT)).toMatchObject({
      health: 'ok',
      signals: [
        { code: 'newsletter_side_effect_unknown', severity: 'warning', metrics: { count: 2, unknown_revision: 7 } },
        { code: 'newsletter_config_unobserved', severity: 'info' },
        { code: 'newsletter_delivery_accepted', severity: 'info' },
        { code: 'newsletter_unknown', severity: 'info', metrics: { unknown_count: 32, unknown_revision: 7 } },
      ],
      counters: { unknown_count: 32, unknown_workflow_attempts: 30 },
    });
    expect(await h.view()).toMatchObject({ report: { newsletter: { worker_healthy: true, unknown_count: 32 } } });
    report.sequence = 2;
    report.receipt_id = 'f47ab98a-3b34-4dd3-8924-2a1ead4da4dc';
    report.newsletter.unknown_count = 33;
    report.newsletter.unknown_by_kind.delivery = 3;
    report.newsletter.unknown_revision = 8;
    workload.unknown_count = 33;
    expect((await h.send(report)).status).toBe(200);
    expect(await h.status('newsletter', AT)).toMatchObject({
      signals: [
        { code: 'newsletter_side_effect_unknown', severity: 'warning', metrics: { count: 3, unknown_revision: 8 } },
        { code: 'newsletter_config_unobserved', severity: 'info' },
        { code: 'newsletter_delivery_accepted', severity: 'info' },
        { code: 'newsletter_unknown', severity: 'info', metrics: { unknown_count: 33, unknown_revision: 8 } },
      ],
      counters: { unknown_count: 33 },
    });
  });
  it('keeps machine authentication independent of owner local bypass', async () => {
    const h = await start();
    expect((await h.send(fixture, '0'.repeat(64))).status).toBe(401);
    expect(
      (await h.mf.dispatchFetch('http://127.0.0.1/api/v1/fleetStatus', { method: 'POST', body: '{}' })).status,
    ).toBe(405);
  });
  it('stores nothing for a report signed over other bytes, by another key or key id, or naming another host', async () => {
    const h = await start();
    const hmac = (key: string, data: unknown) =>
      createHmac('sha256', Buffer.from(key, 'hex')).update(JSON.stringify(data)).digest('hex');
    // A valid signature of the host's key over one changed byte, and one of another key over these bytes.
    expect((await h.send(fixture, hmac(KEY, { ...fixture, disk_used_percent: 21 }))).status).toBe(401);
    expect((await h.send(fixture, hmac('b'.repeat(64), fixture))).status).toBe(401);
    const otherId = await h.mf.dispatchFetch('http://127.0.0.1/api/internal/fleet/v1/receipt', {
      method: 'POST',
      body: JSON.stringify(fixture),
      headers: {
        'content-type': 'application/json',
        'x-fleet-key-id': 'secondary',
        'x-fleet-signature': hmac(KEY, fixture),
      },
    });
    expect(otherId.status).toBe(401);
    // Correctly signed, but for another host or another epoch of this one.
    for (const change of [{ host_key: 'another' }, { epoch: 2 }]) {
      const response = await h.send({ ...fixture, ...change });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'wrong_host' });
    }
    const view = await h.view();
    expect(view).toMatchObject({ freshness: 'never_seen' });
    expect(view).not.toHaveProperty('report');
    expect(await h.status('fleet', AT)).toMatchObject({ signals: [{ code: 'host_never_seen' }] });
    // None of them took a sequence: the genuine report is still the first.
    expect(await (await h.send(fixture)).json()).toMatchObject({ accepted: true, sequence: 1 });
  });
  it('refuses alternate production hostname and non-local developer bypass', async () => {
    const h = await start();
    expect((await h.mf.dispatchFetch('https://alternate.example.com/api/v1/fleetStatus')).status).toBe(404);
    expect((await h.mf.dispatchFetch('https://fleet.example.com/api/v1/fleetStatus')).status).toBe(401);
  });
  it('verifies a real signed Access token before owner API or assets', async () => {
    const issuer = 'https://synthetic.cloudflareaccess.com';
    const audience = 'a'.repeat(64);
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwks = {
      keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'synthetic', alg: 'RS256', use: 'sig' }],
    };
    harness = await startHarness({
      bindings: { DEV_AUTH_BYPASS: 'false' },
      outbound: (request) =>
        request.url === `${issuer}/cdn-cgi/access/certs`
          ? Response.json(jwks)
          : new Response('unexpected network', { status: 503 }),
    });
    const token = (email: string): string => {
      const seconds = Math.floor(Date.now() / 1000);
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'synthetic' })).toString('base64url');
      const claims = Buffer.from(
        JSON.stringify({
          iss: issuer,
          aud: [audience],
          email,
          sub: 'synthetic',
          exp: seconds + 3600,
          iat: seconds - 10,
          nbf: seconds - 10,
        }),
      ).toString('base64url');
      const signed = `${header}.${claims}`;
      return `${signed}.${sign('RSA-SHA256', Buffer.from(signed), keys.privateKey).toString('base64url')}`;
    };
    const headers = { 'cf-access-jwt-assertion': token('owner@example.com') };
    const response = await harness.mf.dispatchFetch('https://fleet.example.com/api/v1/fleetStatus', { headers });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ freshness: 'never_seen' });
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect((await harness.mf.dispatchFetch('https://fleet.example.com/', { headers })).status).toBe(200);
    const other = { 'cf-access-jwt-assertion': token('another@example.com') };
    expect(
      (await harness.mf.dispatchFetch('https://fleet.example.com/api/v1/fleetStatus', { headers: other })).status,
    ).toBe(401);
    expect((await harness.mf.dispatchFetch('https://fleet.example.com/', { headers: other })).status).toBe(401);
  });
  it('accepts a report signed with the previous key only while that slot holds a key', async () => {
    const previous = 'c'.repeat(64);
    const signed = (key: string, data: unknown) =>
      createHmac('sha256', Buffer.from(key, 'hex')).update(JSON.stringify(data)).digest('hex');
    const next = { ...fixture, sequence: 2, receipt_id: 'f47ab98a-3b34-4dd3-8924-2a1ead4da4dc' };
    harness = await startHarness({ bindings: { REPORT_HMAC_KEY_PREVIOUS: previous } });
    expect((await harness.send(fixture, signed(previous, fixture))).status).toBe(200);
    expect((await harness.send(next, signed('d'.repeat(64), next))).status).toBe(401);
    expect((await harness.send(next)).status).toBe(200);
    await harness.mf.dispose();
    // A cleared slot (one space) admits only the current key.
    harness = await startHarness({ bindings: { REPORT_HMAC_KEY_PREVIOUS: ' ' } });
    expect((await harness.send(fixture, signed(previous, fixture))).status).toBe(401);
    expect((await harness.send(fixture)).status).toBe(200);
  });
  it('enforces the body bound before JSON decoding', async () => {
    const h = await start();
    expect((await h.send({ ...fixture, unexpected: 'x'.repeat(17000) })).status).toBe(413);
  });
});
