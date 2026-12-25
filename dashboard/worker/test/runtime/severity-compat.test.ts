/**
 * Rollout compatibility in workerd before ops-v1 retires Signal.severity: Home accepts bound and probed (`body: 'ops_v1'`)
 * app statuses both WITH and WITHOUT `severity`, computes each signal's severity and AttentionItem.loss from its card,
 * and keeps AttentionItem wire conformance across views, ReadHome, dismiss and restore.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { AttentionItemSchema } from '@ziyixi/proto/dashboard/ui/v1/attention_pb';
import { ReadAppStatusResponseSchema, ReadHomeResponseSchema } from '@ziyixi/proto/dashboard/mcp/v1/home_service_pb';
import type { ReadAppStatusResponse, ReadHomeResponse } from '@ziyixi/proto/dashboard/mcp/v1/home_service_wire';
import { fromWire } from '@ziyixi/proto/wire-json';
import type { AttentionItem, HomeView, OpsView } from '../../src/api-types.ts';
import { homeCatalog } from '../../src/private-catalog.ts';
import privateCatalogFixture from '../fixtures/private-catalog.json';
import { expectWire } from '../wire-conformance.ts';
import { answerProbes, NOW, startFlows, status, type FlowHarness } from './flows.ts';

let h: FlowHarness | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

async function readHome(harness: FlowHarness): Promise<ReadHomeResponse> {
  const ns = await harness.mf.getDurableObjectNamespace('HOME', 'home');
  const stub = ns.get(ns.idFromName('home-v1')) as unknown as {
    readHome(after: number, at: number): Promise<ReadHomeResponse>;
  };
  const answer = await stub.readHome(0, NOW);
  expectWire(ReadHomeResponseSchema, answer);
  return answer;
}

async function readAppStatus(harness: FlowHarness, entry: string): Promise<ReadAppStatusResponse> {
  const ns = await harness.mf.getDurableObjectNamespace('HOME', 'home');
  const stub = ns.get(ns.idFromName('home-v1')) as unknown as {
    readAppStatus(entry: string, at: number): Promise<ReadAppStatusResponse>;
  };
  const answer = await stub.readAppStatus(entry, NOW);
  expectWire(ReadAppStatusResponseSchema, answer);
  return answer;
}

describe('rollout compatibility for signals without severity and AttentionItem.loss', () => {
  it('accepts bound ops_v1 statuses both with and without severity and emits AttentionItem.loss in wire order', async () => {
    h = await startFlows({ bindings: { CANARY_ENABLED: 'false' } });
    answerProbes(h);
    const mailBase = await status('mail-hero');
    await h.answer('mail-hero', 'status', {
      value: {
        ...mailBase,
        health: 'degraded',
        // Signals with NO severity field at all (the Step 6b producer wire shape).
        signals: [
          { code: 'delivery_failed', metrics: { count: 2 }, since: '2026-10-01T11:30:00Z' },
          { code: 'backup_stale', metrics: { age_seconds: 172_800 } },
          { code: 'send_paused', metrics: {} },
        ],
      },
    });
    // An older producer that still sends severity (even mismatched against its card's loss).
    await h.answer('watch', 'status', {
      value: await status('watch', {
        health: 'degraded',
        signals: [{ code: 'watches_broken', severity: 'warning', metrics: { count: 1 } }],
      }),
    });

    await h.tick(NOW);

    const home = (await h.view<HomeView>('home')).body;
    const ops = (await h.view<OpsView>('ops')).body;
    expect(home).not.toBeNull();
    expect(ops).not.toBeNull();
    // Both apps are reachable with zero protocol errors.
    expect(ops?.apps.find((a) => a.entry === 'mail-hero')).toMatchObject({
      reachable: true,
      error: null,
      consecutive_failures: 0,
    });
    expect(ops?.apps.find((a) => a.entry === 'watch')).toMatchObject({
      reachable: true,
      error: null,
      consecutive_failures: 0,
    });
    // Quiet held signal produces no false alarm and lands in held.
    expect(home?.attention.held).toContainEqual(expect.objectContaining({ entry: 'mail-hero', code: 'send_paused' }));
    expect(home?.attention.items.some((i) => i.code === 'send_paused')).toBe(false);
    expect(home?.attention.info).toContainEqual(
      expect.objectContaining({ source: 'dashboard', code: 'canary_disabled', loss: 'nothing' }),
    );

    // Card loss drives both severity and AttentionItem.loss across views and ReadHome.
    const delivery = home?.attention.items.find((i) => i.source === 'mail-hero' && i.code === 'delivery_failed');
    const backup = home?.attention.items.find((i) => i.source === 'mail-hero' && i.code === 'backup_stale');
    const broken = home?.attention.items.find((i) => i.source === 'watch' && i.code === 'watches_broken');
    expect(delivery).toMatchObject({ severity: 'critical', loss: 'now' });
    expect(backup).toMatchObject({ severity: 'warning', loss: 'later' });
    expect(broken).toMatchObject({ severity: 'critical', loss: 'now' });

    const snapshot = await readHome(h);
    expect(snapshot.attention.find((e) => e.item.code === 'delivery_failed')?.item).toMatchObject({
      severity: 'critical',
      loss: 'now',
    });
    expect(snapshot.attention.find((e) => e.item.code === 'backup_stale')?.item).toMatchObject({
      severity: 'warning',
      loss: 'later',
    });
    expect(snapshot.attention.find((e) => e.item.code === 'watches_broken')?.item).toMatchObject({
      severity: 'critical',
      loss: 'now',
    });

    // Older Home responses without AttentionItem.loss still pass ReadHomeResponseSchema (OUTPUT_ONLY, not REQUIRED).
    const withoutLoss = {
      ...snapshot,
      attention: snapshot.attention.map((occ) => {
        const rest = { ...occ.item };
        delete rest.loss;
        return { ...occ, item: rest };
      }),
    };
    expect(fromWire(ReadHomeResponseSchema, withoutLoss).unrecognized).toEqual([]);

    // ReadAppStatus also serves the conformed status cleanly.
    const appStatus = await readAppStatus(h, 'mail-hero');
    expect(appStatus.app?.status?.signals.map(({ code, severity }) => [code, severity])).toEqual([
      ['delivery_failed', 'critical'],
      ['backup_stale', 'warning'],
      ['send_paused', 'info'],
    ]);

    // Dismiss and restore preserve AttentionItem.loss in exact wire field order.
    if (!delivery?.name || !delivery.etag) throw new Error('missing synthetic attention identity');
    const dismissedRes = await h.post(`/api/v1/${delivery.name}:dismiss`, {
      etag: delivery.etag,
      request_id: crypto.randomUUID(),
    });
    expect(dismissedRes.status).toBe(200);
    const dismissedText = await dismissedRes.text();
    expectWire(AttentionItemSchema, dismissedText);
    const dismissed = JSON.parse(dismissedText) as AttentionItem;
    expect(dismissed.loss).toBe('now');

    const restoredRes = await h.post(`/api/v1/${delivery.name}:restore`, {
      etag: dismissed.etag,
      request_id: crypto.randomUUID(),
    });
    expect(restoredRes.status).toBe(200);
    const restoredText = await restoredRes.text();
    expectWire(AttentionItemSchema, restoredText);
    expect((JSON.parse(restoredText) as AttentionItem).loss).toBe('now');
  });

  it('accepts probed body:ops_v1 statuses without severity and derives loss from private cards or fallback', async () => {
    const rawCatalog = structuredClone(privateCatalogFixture) as typeof privateCatalogFixture & {
      signals?: unknown[];
    };
    const entry = rawCatalog.registry.entries.find((item) => item.id === 'demo-one');
    if (entry === undefined) throw new Error('fixture lacks demo-one');
    Object.assign(entry.status, { body: 'ops_v1', content_type: 'application/json' });
    const catalog = JSON.stringify(rawCatalog);
    h = await startFlows({
      bindings: { PRIVATE_CATALOG: catalog, CANARY_ENABLED: 'false' },
      desired: homeCatalog(catalog).desired,
    });
    answerProbes(h);
    const base = await status('todofy');
    const probedBody = JSON.stringify({
      ...base,
      app: 'demo-one',
      health: 'degraded',
      // No severity on any signal: app_degraded has a '*' card (now), stale has a '*' card (later),
      // and synthetic_unlisted has no card (falls back to later).
      signals: [
        { code: 'app_degraded', metrics: {} },
        { code: 'stale', metrics: {} },
        { code: 'synthetic_unlisted', metrics: { count: 3 } },
      ],
    });
    h.routes.set(
      'https://demo-one.ziyixi.science/healthz',
      () => new Response(probedBody, { headers: { 'content-type': 'application/json' } }),
    );

    await h.tick(NOW);

    const home = (await h.view<HomeView>('home')).body;
    const ops = (await h.view<OpsView>('ops')).body;
    expect(ops?.apps.find((a) => a.entry === 'demo-one')).toMatchObject({
      reachable: true,
      error: null,
      consecutive_failures: 0,
    });
    expect(home?.entries.find((e) => e.id === 'demo-one')).toMatchObject({
      level: 'critical',
      reason: 'app_degraded',
    });
    expect(home?.attention.items.find((i) => i.source === 'demo-one' && i.code === 'app_degraded')).toMatchObject({
      severity: 'critical',
      loss: 'now',
    });
    expect(home?.attention.items.find((i) => i.source === 'demo-one' && i.code === 'stale')).toMatchObject({
      severity: 'warning',
      loss: 'later',
    });
    expect(home?.attention.items.find((i) => i.source === 'demo-one' && i.code === 'synthetic_unlisted')).toMatchObject(
      { severity: 'warning', loss: 'later' },
    );

    const snapshot = await readHome(h);
    expect(
      snapshot.attention.find((e) => e.item.source === 'demo-one' && e.item.code === 'app_degraded')?.item,
    ).toMatchObject({ severity: 'critical', loss: 'now' });
    expect(snapshot.attention.find((e) => e.item.source === 'demo-one' && e.item.code === 'stale')?.item).toMatchObject(
      { severity: 'warning', loss: 'later' },
    );
    expect(
      snapshot.attention.find((e) => e.item.source === 'demo-one' && e.item.code === 'synthetic_unlisted')?.item,
    ).toMatchObject({ severity: 'warning', loss: 'later' });
  });
});
