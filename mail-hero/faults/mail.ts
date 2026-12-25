/** Mail Hero with one target it forwards to. Every address and mail is invented. */
import { randomUUID } from 'node:crypto';

import { Delivery_State } from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import { Endpoint_AuthType } from '@ziyixi/proto/mailhero/ui/v2/endpoint_pb';
import { MailHeroUiService } from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import { ReceiveMode } from '@ziyixi/proto/mailhero/ui/v2/message_pb';
import { eventually, expect, onCall, reply, type RunningService, type ServiceTestContext } from '@ziyixi/service-test';
import { status } from '@ziyixi/service-test/status';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

export const MINUTES = 60_000;
export const DAY = 24 * 60 * MINUTES;
const TARGET = 'https://hooks.example.com';
export const env = { WEBHOOK_ALLOWED_HOSTS: 'hooks.example.com' };

export const mail = (subject: string) => ({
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

export const target = ({ mockHost }: ServiceTestContext) => mockHost(TARGET, 'POST', '/mail');

export const storage = ({ binding }: ServiceTestContext) => fakeBackupCopies(binding('BACKUP_COPIES'));
/** Storage takes the copies, and Mailsort counts no mail that went missing. */
export const quiet = (context: ServiceTestContext): void => {
  storage(context);
  onCall(context.binding('TIERS')).willByDefault(reply({ arrival_count: 0 }));
};
export const opened = (service: RunningService): Promise<void> =>
  eventually(async () => {
    await service.advanceClock(2000);
    expect((await status(service)).modes['maintenance']).toBe(false);
  });

/** A service that forwards what comes in to the target. */
export async function forwarding(
  context: ServiceTestContext,
  options: Parameters<ServiceTestContext['start']>[0] = {},
) {
  quiet(context);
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
export async function work(service: RunningService, steps = 6, ms = 2000): Promise<void> {
  for (let step = 0; step < steps; step++) await service.advanceClock(ms);
}

export const states = async (service: RunningService): Promise<Delivery_State[]> =>
  (await service.client(MailHeroUiService).listDeliveries({})).deliveries.map(({ state }) => state);

/** Waits until `count` mails are delivered, `ms` of the service's clock at a time. */
export const delivered = (service: RunningService, count = 1, ms = 2000): Promise<void> =>
  eventually(async () => {
    await service.advanceClock(ms);
    expect((await states(service)).filter((state) => state === Delivery_State.DELIVERED)).toHaveLength(count);
  });
