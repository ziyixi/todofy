/**
 * The errors Home finds by itself about the apps it watches and about its own work: each one raised by what causes it,
 * with every other app healthy. What the account uses is in cloudflare.fault.test.ts, the repository's in
 * repository.fault.test.ts.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DashboardUiService } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import { GuardLevel } from '@ziyixi/proto/ops/v1/ops_pb';
import {
  blackhole,
  expect,
  fail,
  onCall,
  reply,
  replyHttp,
  resetConnection,
  serviceTest,
  untilUtc,
  type Action,
  type BindingCall,
  type RawReply,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import {
  allHealthy,
  approvedPolicy,
  errors,
  healthy,
  HOME,
  MINUTE,
  publishPolicy,
  ready,
  round,
  shows,
} from './support.ts';

const HOUR = 60 * MINUTE;

serviceTest('says which app it cannot read and which one is unwell, until it is well again', async (context) => {
  allHealthy(context);
  const app = onCall(context.binding('MAIL_HERO'));
  const service = await context.start();
  await ready(service);
  app.willByDefault(fail('unavailable'));
  await round(service);
  expect(await errors(service)).toContain('mail-hero/unreachable');
  await shows(service, ['mail-hero/app_unreachable']);
  app.willByDefault(healthy('mail-hero', { health: 'down' }));
  await shows(service, ['mail-hero/app_down']);
  app.willByDefault(healthy('mail-hero', { health: 'degraded' }));
  await shows(service, ['mail-hero/app_degraded']);
  app.willByDefault(healthy('mail-hero'));
  await round(service);
  expect((await errors(service)).filter((error) => error.startsWith('mail-hero/'))).toEqual([]);
});

serviceTest('says what it has not looked at, and that it stopped looking', async (context) => {
  allHealthy(context);
  const service = await context.start();
  await ready(service);
  await round(service);
  // As after a release that added an app: nobody asked it yet.
  const unread = { checked_at: null, ok: null, error: null, consecutive_failures: 0, status: null, status_at: null };
  await service.call(HOME, 'putDoc', 'status:mail-hero', unread, Date.now());
  expect(await errors(service)).toContain('mail-hero/never_checked');
  await service.advanceClock(3 * HOUR);
  expect(await errors(service)).toEqual(expect.arrayContaining(['dashboard/tick_stale', 'watch/stale']));
});

serviceTest('says why an address does not answer from outside', async (context) => {
  allHealthy(context);
  const address = onCall(context.mockHost('https://s.ziyixi.science', 'GET', '/robots.txt'));
  const service = await context.start({ timeScale: 0.05 });
  await ready(service);
  const answers: Readonly<Record<string, Action>> = {
    http_status: replyHttp(500),
    content_type: replyHttp(200, '<html></html>', { 'content-type': 'text/html' }),
    timeout: blackhole(),
    network_error: resetConnection(),
  };
  for (const [error, answer] of Object.entries(answers)) {
    address.willByDefault(answer);
    await shows(service, [`links/${error}`]);
  }
});

serviceTest('says which declared backup nobody reports, and which key the offline copy lacks', async (context) => {
  allHealthy(context);
  const credentials = [{ name: 'synthetic', fingerprint: '1'.repeat(16) }];
  onCall(context.binding('MAIL_HERO')).willByDefault(healthy('mail-hero', { credentials }));
  const service = await context.start({ env: { VAULT_FINGERPRINTS: JSON.stringify(['2'.repeat(16)]) } });
  await ready(service);
  await shows(service, ['mail-hero/vault_copy_stale']);
  await service.advanceClock(27 * HOUR);
  await shows(service, ['mail-hero/capability_unreported']);
});

serviceTest('says that it has no offline copy to compare the keys with', async (context) => {
  allHealthy(context);
  const credentials = [{ name: 'synthetic', fingerprint: '1'.repeat(16) }];
  onCall(context.binding('MAIL_HERO')).willByDefault(healthy('mail-hero', { credentials }));
  const service = await context.start();
  await ready(service);
  await shows(service, ['dashboard/vault_copy_unchecked']);
});

serviceTest('says that an app does not take the order to do less', async (context) => {
  allHealthy(context);
  onCall(context.binding('MAIL_HERO')).willByDefault(healthy('mail-hero', { capabilities: ['guard'] }));
  const service = await context.start();
  await ready(service);
  await round(service);
  const order = { name: 'guard', app: 'mail-hero', level: GuardLevel.SHED, requestId: randomUUID() };
  await service.client(DashboardUiService).overrideGuard(order);
  await shows(service, ['mail-hero/guard_apply_failed']);
});

type Answers = Readonly<Record<string, Action<BindingCall, unknown>>>;

/** Home beside a mail path that answers as told, at 16:00 UTC, when Home sends its daily synthetic mail. */
async function mailPath(context: ServiceTestContext, sender: Answers, reader: Answers = {}): Promise<RunningService> {
  allHealthy(context);
  onCall(context.binding('MAIL_HERO')).willByDefault(
    healthy('mail-hero', { capabilities: ['canary_producer'] }, sender),
  );
  onCall(context.binding('TODOFY')).willByDefault(healthy('todofy', { capabilities: ['canary_consumer'] }, reader));
  const service = await context.start();
  await service.advanceClock(untilUtc('16:00'));
  await ready(service);
  return service;
}

const QUEUED = reply({ event_id: '6d3b2f0e-4c1a-4b7e-8a52-0c9e7f1d2a31', state: 'queued' });

serviceTest('says that the synthetic mail could not start', async (context) => {
  const service = await mailPath(context, {});
  await shows(service, ['dashboard/canary_start_failed'], 6);
});

serviceTest('says that the synthetic mail was not delivered, and where on its way', async (context) => {
  const refused = reply({ state: 'failed', attempts: 1, last_http_status: 400, error_code: 'http_400' });
  const service = await mailPath(context, { startCanary: QUEUED, canaryDelivery: refused });
  await shows(service, ['dashboard/canary_not_delivered', 'stage/canary_failed']);
});

serviceTest('says that the synthetic mail arrived and nothing came of it', async (context) => {
  const at = new Date().toISOString();
  const arrived = reply({ state: 'delivered', attempts: 1, last_http_status: 204, delivered_at: at });
  const lost = reply({ state: 'failed', completed_at: at, error_code: 'llm_quota' });
  const service = await mailPath(context, { startCanary: QUEUED, canaryDelivery: arrived }, { canaryResult: lost });
  await shows(service, ['dashboard/canary_consumer_failed']);
});

serviceTest('says that it left the synthetic mail out, or was told to', async (context) => {
  const paused = reply({ event_id: null, state: 'paused', reason: 'send_paused' });
  const service = await mailPath(context, { startCanary: paused });
  await shows(service, ['dashboard/canary_skipped'], 6);
  await service.restart({ env: { CANARY_ENABLED: 'false' } });
  expect(await errors(service)).toContain('dashboard/canary_disabled');
});

serviceTest('says that it cannot read what the account uses', async (context) => {
  allHealthy(context);
  const service = await context.start();
  await ready(service);
  await shows(service, ['dashboard/usage_not_configured']);
  const usage = context.mockHost('https://api.cloudflare.com', 'POST', '/client/v4/graphql');
  onCall(usage).willByDefault(reply<unknown, RawReply>({ status: 500 }));
  await service.restart({ env: { CF_ANALYTICS_TOKEN: 'synthetic_token' } });
  await shows(service, ['dashboard/usage_unavailable'], 6);
});

serviceTest('says that its rules are missing, refused or about to need the owner', async (context) => {
  allHealthy(context);
  const service = await context.start();
  await ready(service);
  await shows(service, ['dashboard/ops_policy_invalid']);
  const dated = { grant_days: 90, connections_granted: { main: '2026-01-01' } };
  await publishPolicy(
    service,
    approvedPolicy((policy) => ({ ...policy, health: { ...policy['health'], ...dated } })),
  );
  await shows(service, ['dashboard/connection_renewal']);
  await publishPolicy(service, '{}', 1);
  await shows(service, ['dashboard/setting_refused']);
});

serviceTest('says that nobody has tried its own backup yet', async (context) => {
  allHealthy(context);
  const service = await context.start();
  await publishPolicy(service, approvedPolicy());
  await ready(service);
  await shows(service, ['dashboard/backup_verify_due'], 50);
});

serviceTest('says that the registration of the private apps is nearly full', async (context) => {
  allHealthy(context);
  const file = new URL('../worker/test/fixtures/private-catalog.json', import.meta.url);
  const registration = JSON.stringify(JSON.parse(readFileSync(file, 'utf8')));
  // Eight secrets of 4096 bytes hold it, and spaces take their room as well as rows do.
  const room = ' '.repeat(4096 - Buffer.byteLength(registration));
  const more = Array.from({ length: 6 }, (_, index) => [`PRIVATE_CATALOG_0${String(index + 1)}`, ' '.repeat(4096)]);
  const env = { PRIVATE_CATALOG: registration + room, ...(Object.fromEntries(more) as Record<string, string>) };
  const service = await context.start({ env });
  await ready(service);
  await shows(service, ['dashboard/private_catalog_near_limit']);
});
