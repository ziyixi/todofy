/** What Mail Hero tells Home of itself: each error raised by what causes it, and gone with it. */
import { MailHeroUiService } from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import {
  blackhole,
  eventually,
  expect,
  expectCall,
  fail,
  replyHttp,
  serviceTest,
  type RunningService,
} from '@ziyixi/service-test';
import { causes, reported } from '@ziyixi/service-test/status';
import { DAY, delivered, env, forwarding, mail, MINUTES, opened, storage, target } from './mail.ts';

const HOUR = 60 * MINUTES;

/** Lets the coordinator work, `ms` of its clock at a time, until Home reads `code`. */
const tells = (service: RunningService, code: string, ms = 2000): Promise<void> =>
  eventually(async () => {
    await service.advanceClock(ms);
    expect(await reported(service)).toContain(code);
  });

serviceTest('says that it only keeps mail before it is set up', async (test) => {
  storage(test);
  const fresh = await test.start({ env });
  await opened(fresh);
  expect(await reported(fresh)).toContain('forwarding_off');
});

serviceTest('says who holds the mail back, until it goes on', async (test) => {
  expectCall(target(test)).willRepeatedly(replyHttp(204));
  const service = await forwarding(test);
  const owner = service.client(MailHeroUiService);
  const held = ['forwarding_off', 'send_paused', 'endpoint_paused', 'force_send_paused'];
  const holds = async () => (await reported(service)).filter((code) => held.includes(code));
  expect(await holds()).toEqual([]);

  const sending = async (sendPaused: boolean) => {
    const { etag } = await owner.getSettings({ name: 'settings' });
    const settings = { name: 'settings', etag, sendPaused };
    await owner.updateSettings({ settings, updateMask: { paths: ['send_paused', 'etag'] } });
  };
  await sending(true);
  expect(await holds()).toEqual(['send_paused']);
  await sending(false);

  const { endpoints } = await owner.listEndpoints({});
  const { name, etag } = endpoints[0] ?? { name: '', etag: '' };
  await owner.updateEndpoint({ endpoint: { name, etag, paused: true }, updateMask: { paths: ['paused', 'etag'] } });
  expect(await holds()).toEqual(['endpoint_paused']);

  await service.restart({ env: { ...env, FORCE_SEND_PAUSED: 'true' } });
  expect(await holds()).toEqual(['endpoint_paused', 'force_send_paused']);
});

serviceTest('says that the day’s share of mail is nearly, then wholly used, for that day', async (test) => {
  expectCall(target(test)).willRepeatedly(replyHttp(204));
  const service = await forwarding(test, { env: { ...env, INGEST_DAILY_MESSAGE_LIMIT: '2' } });
  await service.receiveMail(mail('first'));
  expect(await reported(service)).not.toContain('ingest_quota_80');
  await service.receiveMail(mail('second'));
  expect(await reported(service)).toContain('ingest_quota_80');
  expect(await reported(service)).not.toContain('ingest_rejecting');
  await service.receiveMail(mail('third')).catch(() => undefined);
  expect(await reported(service)).toContain('ingest_rejecting');
  await service.advanceClock(DAY);
  const next = await reported(service);
  expect(next).not.toContain('ingest_quota_80');
  expect(next).not.toContain('ingest_rejecting');
});

for (const [answer, code] of [
  [401, 'endpoint_blocked'],
  [400, 'delivery_failed'],
] as const)
  serviceTest(`says that the target answered ${answer.toString()} and got no mail (${code})`, async (test) => {
    expectCall(target(test)).willRepeatedly(replyHttp(answer));
    const service = await forwarding(test);
    expect(await reported(service)).not.toContain(code);
    await service.receiveMail(mail('first'));
    await tells(service, code);
    expect(await causes(service, code)).toEqual([`http_${answer.toString()}`]);
  });

serviceTest('says that mail waits for more than an hour, until it is delivered', async (test) => {
  const hook = target(test);
  expectCall(hook).willRepeatedly(replyHttp(503));
  const service = await forwarding(test);
  await service.receiveMail(mail('first'));
  await eventually(async () => {
    await service.advanceClock(2000);
    expect(hook.calls.length).toBeGreaterThan(0);
  });
  expect(await reported(service)).not.toContain('pending_stale');
  await service.advanceClock(HOUR);
  expect(await reported(service)).toContain('pending_stale');
  expect(await causes(service, 'pending_stale')).toEqual(['http_503']);
  expectCall(hook).willRepeatedly(replyHttp(204));
  await service.advanceClock(HOUR);
  await delivered(service);
  expect(await reported(service)).not.toContain('pending_stale');
});

serviceTest('says that a mail could not be read', async (test) => {
  expectCall(target(test)).willRepeatedly(replyHttp(204));
  const service = await forwarding(test);
  const unread = mail('unread');
  await service.receiveMail({
    ...unread,
    raw: unread.raw.replace('text/plain; charset=utf-8', 'multipart/mixed; boundary=""'),
  });
  await tells(service, 'parse_failed');
  expect(await causes(service, 'parse_failed')).toEqual(['mime_boundary_invalid']);
});

serviceTest('says that a mail came in while its settings could not be read, and is only kept', async (test) => {
  expectCall(target(test)).willRepeatedly(replyHttp(204));
  const service = await forwarding(test);
  expectCall(test.binding('DB'), { sql: /^SELECT s\.\*,r\.id AS revision_id/ }).willOnce(fail());
  await service.receiveMail(mail('first'));
  await tells(service, 'policy_error');
});

serviceTest('says for as long as a snapshot holds the writes', async (test) => {
  expectCall(target(test)).willRepeatedly(replyHttp(204));
  const service = await forwarding(test);
  await service.receiveMail(mail('first'));
  await delivered(service);
  expectCall(test.binding('BACKUP_STORE'), { method: 'put' }).willOnce(blackhole());
  await service.restart({ env: { ...env, NATIVE_BACKUP_ENABLED: 'true' }, timeScale: 0.05 });
  await tells(service, 'backup_active', MINUTES);
  await eventually(async () => {
    await service.advanceClock(MINUTES);
    expect(await reported(service)).not.toContain('backup_active');
  });
});
