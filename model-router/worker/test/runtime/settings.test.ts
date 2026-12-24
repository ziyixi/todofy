/** A pushed budget the Worker refuses: a start goes on with the last one it took, and Home is told which and why. */
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import type { ListSettingsResponse } from '@ziyixi/proto/common/settings/v1/settings_wire';
import { origin, startHarness } from './harness.ts';

let harness: Awaited<ReturnType<typeof startHarness>>;
beforeAll(async () => {
  harness = await startHarness();
});
afterAll(async () => {
  await harness.dispose();
});

const pushed = (digit: string) => ({ revision: digit.repeat(40), publishedMs: Date.UTC(2026, 11, 1) });

it('reports the refused budget and works with the one it kept', async () => {
  const good = pushed('a');
  const bad = pushed('b');
  await harness.db
    .prepare("INSERT INTO settings SELECT 'budget:accepted', body, ?, ? FROM settings WHERE name = 'budget'")
    .bind(good.revision, good.publishedMs)
    .run();
  await harness.db
    .prepare("UPDATE settings SET body = '{}', revision = ?, updated_ms = ? WHERE name = 'budget'")
    .bind(bad.revision, bad.publishedMs)
    .run();
  const ops = await harness.mf.getWorker('router-ops-probe');
  const status = (await (await ops.fetch(origin)).json()) as OpsStatus;
  expect(status.signals).toContainEqual({
    code: 'setting_refused',
    severity: 'warning',
    metrics: { count: 1 },
    since: new Date(bad.publishedMs).toISOString(),
  });
  const { settings } = (await (await ops.fetch(`${origin}/settings`)).json()) as ListSettingsResponse;
  expect(settings).toHaveLength(1);
  expect(settings?.[0]).toMatchObject({
    name: 'settings/budget',
    active: { revision: good.revision },
    refusal: { version: { revision: bad.revision }, reason: 'invalid' },
  });
});

it('says which budget it refuses when it has none to go on with', async () => {
  // A Worker that starts now: both rows are in a shape this release does not read.
  const fresh = await startHarness();
  try {
    const bad = pushed('c');
    await fresh.db
      .prepare("INSERT INTO settings SELECT 'budget:accepted', '{}', ?, ? FROM settings WHERE name = 'budget'")
      .bind(bad.revision, bad.publishedMs)
      .run();
    await fresh.db
      .prepare("UPDATE settings SET body = '{}', revision = ?, updated_ms = ? WHERE name = 'budget'")
      .bind(bad.revision, bad.publishedMs)
      .run();
    const ops = await fresh.mf.getWorker('router-ops-probe');
    const status = (await (await ops.fetch(origin)).json()) as OpsStatus;
    expect(status.health).toBe('down');
    expect(status.signals).toContainEqual(
      expect.objectContaining({ code: 'setting_refused', severity: 'warning', metrics: { count: 1 } }),
    );
    expect(status.signals.map(({ code }) => code)).not.toContain('status_unavailable');
  } finally {
    await fresh.dispose();
  }
});
