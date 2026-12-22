/** The server's reports and the owner's page while Access or Home fails and over a restart: the production bundle. */
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { FleetUiService } from '@ziyixi/proto/fleet/ui/v1/fleet_ui_service_pb';
import { Health } from '@ziyixi/proto/ops/v1/ops_pb';
import { blackhole, expect, expectCall, serviceTest, type RunningService } from '@ziyixi/service-test';
import { loginFaults } from '@ziyixi/service-test/login';
import { programsFaults } from '@ziyixi/service-test/programs';
import { status, statusFaults } from '@ziyixi/service-test/status';

const HEALTHY = readFileSync(new URL('../../contracts/fleet-report-v1/fixtures/healthy.json', import.meta.url), 'utf8');
const KEY = 'd'.repeat(64);

/** The observer's report of this moment, signed with `key`. */
function report(service: RunningService, key = KEY): Promise<Response> {
  const body = HEALTHY.replaceAll('2026-10-03T00:00:00Z', new Date().toISOString());
  return service.fetch('/api/internal/fleet/v1/receipt', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-fleet-key-id': 'primary',
      'x-fleet-signature': createHmac('sha256', Buffer.from(key, 'hex')).update(body).digest('hex'),
    },
    body,
  });
}

const codes = async (service: RunningService): Promise<string[]> =>
  (await status(service)).signals.map(({ code }) => code);

serviceTest('shows the last signed report, over a restart too, and refuses a forged one', async ({ start }) => {
  const service = await start();
  expect(await codes(service)).toEqual(['host_never_seen']);
  expect((await report(service, 'e'.repeat(64))).status).toBe(401);
  expect(await codes(service)).toEqual(['host_never_seen']);
  expect((await report(service)).status).toBe(200);
  await service.restart();
  expect(await codes(service)).not.toContain('host_never_seen');
  const view = await service.client(FleetUiService).getFleetStatus({ name: 'fleetStatus' });
  expect(view.report?.sequence).toBe(1);
});

serviceTest('says so when the server stops reporting', async ({ start }) => {
  const service = await start();
  await report(service);
  await service.advanceClock(15 * 60_000);
  expect(await codes(service)).toEqual(['host_stale']);
  await service.advanceClock(15 * 60_000);
  expect(await status(service)).toMatchObject({ health: Health.DEGRADED, signals: [{ code: 'host_missing' }] });
});

serviceTest(
  'takes reports and serves the page without the switcher while Home is silent',
  async ({ binding, start }) => {
    expectCall(binding('SHELL')).willRepeatedly(blackhole());
    const service = await start({ timeScale: 0.02 });
    expect((await report(service)).status).toBe(200);
    const page = await service.fetch('/', { signal: AbortSignal.timeout(5000) });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<div id="root">');
  },
);

loginFaults('https://fleet.example.com/api/v1/fleetStatus');
programsFaults('FleetApi', FleetUiService, { read: (api) => api.getFleetStatus({ name: 'fleetStatus' }) });
statusFaults('fleet', []);
