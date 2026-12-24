/**
 * Mail Hero while the target it delivers to, R2, D1, Storage, Access or the machine fails: the production bundle and
 * its coordinator, from a mail that comes in to the webhook it ends as. Every address and mail is invented.
 */
import { randomUUID } from 'node:crypto';

import { Health } from '@ziyixi/proto/ops/v1/ops_pb';

import { MailHeroUiService } from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import { Delivery_State } from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import { Endpoint_AuthType } from '@ziyixi/proto/mailhero/ui/v2/endpoint_pb';
import { ReceiveMode } from '@ziyixi/proto/mailhero/ui/v2/message_pb';
import {
  blackhole,
  crash,
  eventually,
  expect,
  expectCall,
  fail,
  reply,
  replyHttp,
  serviceTest,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { loginFaults } from '@ziyixi/service-test/login';
import { programFilesFaults, programsFaults } from '@ziyixi/service-test/programs';
import { status, statusFaults } from '@ziyixi/service-test/status';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

const MINUTES = 60_000;
const DAY = 24 * 60 * MINUTES;
const TARGET = 'https://hooks.example.com';
const env = { WEBHOOK_ALLOWED_HOSTS: 'hooks.example.com' };

const mail = (subject: string) => ({
  from: 'sender@example.net',
  to: 'inbox@example.com',
  raw: [
    'From: Sender <sender@example.net>',
    'To: inbox@example.com',
    `Subject: ${subject}`,
    `Message-ID: <${subject}@example.net>`,
    'Date: Mon, 21 Dec 2026 10:00:00 +0000',
    'Content-Type: text/plain; charset=utf-8',
    '',
    `The text of ${subject}.`,
    '',
  ].join('\r\n'),
});

const target = ({ mockHost }: ServiceTestContext) => mockHost(TARGET, 'POST', '/mail');

const storage = ({ binding }: ServiceTestContext) => fakeBackupCopies(binding('BACKUP_COPIES'));
const opened = (service: RunningService): Promise<void> =>
  eventually(async () => {
    await service.advanceClock(2000);
    expect((await status(service)).modes['maintenance']).toBe(false);
  });

/** A service that forwards what comes in to the target. */
async function forwarding(context: ServiceTestContext, options: Parameters<ServiceTestContext['start']>[0] = {}) {
  storage(context);
  const service = await context.start({ env, ...options });
  await opened(service);
  const api = service.client(MailHeroUiService);
  const { name } = await api.createEndpoint({
    endpoint: {
      displayName: 'Consumer',
      uri: `${TARGET}/mail`,
      authType: Endpoint_AuthType.BEARER,
      credential: 'x'.repeat(40),
    },
    requestId: randomUUID(),
  });
  const { etag } = await api.getSettings({ name: 'settings' });
  await api.updateSettings({
    settings: { name: 'settings', etag, mode: ReceiveMode.FORWARD, currentEndpoint: name },
    updateMask: { paths: ['mode', 'current_endpoint', 'etag'] },
  });
  return service;
}

/** Lets the coordinator work: each step of the clock runs what is due by then. */
async function work(service: RunningService, steps = 6, ms = 2000): Promise<void> {
  for (let step = 0; step < steps; step++) await service.advanceClock(ms);
}

const states = async (service: RunningService): Promise<Delivery_State[]> =>
  (await service.client(MailHeroUiService).listDeliveries({})).deliveries.map(({ state }) => state);

/** Waits until `count` mails are delivered, `ms` of the service's clock at a time. */
const delivered = (service: RunningService, count = 1, ms = 2000): Promise<void> =>
  eventually(async () => {
    await service.advanceClock(ms);
    expect((await states(service)).filter((state) => state === Delivery_State.DELIVERED)).toHaveLength(count);
  });

serviceTest('delivers a mail that comes in', async (context) => {
  expectCall(target(context)).willOnce(replyHttp(204));
  const service = await forwarding(context);
  expect(await service.receiveMail(mail('first'))).toBeNull();
  await delivered(service);
  expect(await service.receiveMail({ ...mail('second'), to: 'other@example.com' })).toBe('Unknown recipient');
});

serviceTest('keeps other mail moving while the target is silent, and sends the same event again', async (context) => {
  const hook = target(context);
  expectCall(hook).willOnce(blackhole()).willRepeatedly(replyHttp(204));
  const service = await forwarding(context, { timeScale: 0.1 });
  await service.receiveMail(mail('first'));
  await work(service);
  await service.receiveMail(mail('second'));
  await delivered(service, 2);
});

serviceTest('sends a mail again when the machine dies before the target answers', async (context) => {
  expectCall(target(context)).willOnce(crash()).willRepeatedly(replyHttp(204));
  const service = await forwarding(context);
  await service.receiveMail(mail('first'));
  await work(service).catch(() => undefined);
  await service.crashed();
  await service.restart();
  await delivered(service, 1, MINUTES);
});

serviceTest('refuses a mail for now while R2 does not take it, and loses nothing', async (context) => {
  expectCall(target(context)).willRepeatedly(replyHttp(204));
  const service = await forwarding(context);
  expectCall(context.binding('MAIL_STORE'), { method: 'put', key: /^raw\// }).willOnce(fail());
  await expect(service.receiveMail(mail('first'))).rejects.toThrow('raw_storage_failed');
  expect(await service.receiveMail(mail('first'))).toBeNull();
  await delivered(service);
});

for (const [store, call] of [
  ['DB', { sql: /^INSERT INTO messages/ }],
  ['MAIL_STORE', { method: 'get', key: /^raw\// }],
] as const) {
  serviceTest(`reads and delivers a mail after ${store} was silent once`, async (context) => {
    expectCall(target(context)).willRepeatedly(replyHttp(204));
    const service = await forwarding(context, { timeScale: 0.05 });
    expectCall(context.binding(store), call).willOnce(blackhole());
    await service.receiveMail(mail('first'));
    await delivered(service, 1, MINUTES);
  });
}

serviceTest('delivers mail and takes the next snapshot while Storage is silent', async (context) => {
  expectCall(target(context)).willRepeatedly(replyHttp(204));
  const service = await forwarding(context);
  expectCall(context.binding('BACKUP_COPIES')).willRepeatedly(blackhole());
  await service.restart({ env: { ...env, NATIVE_BACKUP_ENABLED: 'true' }, timeScale: 0.005 });
  await service.receiveMail(mail('first'));
  await delivered(service);
  await service.advanceClock(DAY);
  await eventually(async () => {
    await service.advanceClock(MINUTES);
    await context.binding('BACKUP_COPIES').called();
  });
  await service.receiveMail(mail('second'));
  await delivered(service, 2);
});

serviceTest('takes no mail before Storage confirms what is available to restore', async (context) => {
  const copies = context.binding('BACKUP_COPIES');
  expectCall(copies).willRepeatedly(fail('NOT_CONFIGURED'));
  const service = await context.start({ env });
  await expect(service.receiveMail(mail('first'))).rejects.toThrow('scheduler_unavailable');
  await eventually(async () => {
    await service.advanceClock(MINUTES);
    const { health, signals } = await status(service);
    expect(health).toBe(Health.DOWN);
    expect(signals.find((signal) => signal.code === 'maintenance_mode')?.metrics).toMatchObject({
      restoring: 1,
      storage_not_connected: 1,
    });
  });
  const { accept } = fakeBackupCopies(copies);
  expectCall(copies).willRepeatedly(accept);
  await service.advanceClock(5 * MINUTES);
  await opened(service);
  expect(await service.receiveMail(mail('first'))).toBeNull();
});

serviceTest('opens the page while Home does not say which private apps there are', async ({ binding, start }) => {
  expectCall(binding('SHELL')).willRepeatedly(blackhole());
  const service = await start({ env, timeScale: 0.1 });
  const page = await service.fetch('/', { signal: AbortSignal.timeout(5000) });
  expect(await page.text()).toContain('<div id="root">');
});

serviceTest('lists the inbox without the notes of neighbours that are silent or fail', async (context) => {
  expectCall(target(context)).willRepeatedly(replyHttp(204));
  const service = await forwarding(context, { timeScale: 0.1 });
  await service.receiveMail(mail('noted'));
  await delivered(service);
  const api = service.client(MailHeroUiService);
  const { messages } = await api.listMessages({});
  const briefs = context.mockRoute('briefs', 'GET', '/api/mail/v1/mailItems:batchGet');
  expect(messages).toHaveLength(1);
  for (const fault of [blackhole, fail]) {
    expectCall(context.binding('TIERS')).willRepeatedly(fault());
    expectCall(briefs).willRepeatedly(fault());
    expect(await api.annotateMessagePage({})).toMatchObject({
      notes: [],
      tiersKnown: false,
      briefsKnown: false,
    });
  }
});

serviceTest(
  'says that mail stopped arriving only when Mailsort counted it, and clears with the next mail',
  async (context) => {
    expectCall(target(context)).willRepeatedly(replyHttp(204));
    const service = await forwarding(context, { timeScale: 0.1 });
    const tiers = context.binding('TIERS');
    const missed = async () => (await status(service)).signals.some(({ code }) => code === 'inbound_silent');
    const start = Date.now();
    await service.advanceClock(120 * MINUTES);
    for (const fault of [blackhole, fail]) {
      expectCall(tiers).willRepeatedly(fault());
      expect(await missed()).toBe(false);
    }
    const first = new Date(start + 10 * MINUTES).toISOString();
    expectCall(tiers).willRepeatedly(reply({ arrival_count: 1, first_receive_time: first }));
    expect(await missed()).toBe(false);
    expectCall(tiers).willRepeatedly(reply({ arrival_count: 3, first_receive_time: first }));
    expect(await missed()).toBe(true);
    await service.receiveMail(mail('back'));
    expect(await missed()).toBe(false);
  },
);

loginFaults('https://mail-hero.ziyixi.science/api/v2/settings');
programsFaults(
  'MailHeroUiApi',
  MailHeroUiService,
  {
    ready: opened,
    read: (api) => api.getSettings({ name: 'settings' }),
    change: async (api) => {
      const { etag } = await api.getSettings({ name: 'settings' });
      const settings = { name: 'settings', etag, mode: ReceiveMode.ARCHIVE };
      return api.updateSettings({ settings, updateMask: { paths: ['mode', 'etag'] } });
    },
  },
  storage,
);
programFilesFaults('MailHeroUiApi', async (context) => {
  expectCall(target(context)).willRepeatedly(replyHttp(204));
  const service = await forwarding(context);
  const { raw } = mail('kept');
  await service.receiveMail(mail('kept'));
  await delivered(service);
  const files = async () => {
    const { messages } = await service.client(MailHeroUiService).listMessages({});
    return { [`/api/v2/${messages[0]?.name ?? ''}/raw`]: raw };
  };
  return { service, files };
});
statusFaults('mail-hero', ['DB'], storage, opened);
