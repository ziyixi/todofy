/** What Mail Hero tells Home of itself: each error raised by what causes it, and gone with it. */
import { MailHeroUiService } from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import {
  act,
  blackhole,
  eventually,
  expect,
  expectCall,
  fail,
  onCall,
  reply,
  replyHttp,
  serviceTest,
  untilUtc,
  type RunningService,
} from '@ziyixi/service-test';
import { causes, lastFailure, reported } from '@ziyixi/service-test/status';
import { DAY, delivered, env, forwarding, mail, MINUTES, opened, quiet, storage, target } from './mail.ts';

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
  await service.advanceClock(untilUtc('12:00'));
  await service.receiveMail(mail('first'));
  expect(await reported(service)).not.toContain('ingest_quota_80');
  await service.receiveMail(mail('second'));
  expect(await reported(service)).toContain('ingest_quota_80');
  expect(await reported(service)).not.toContain('ingest_rejecting');
  await service.receiveMail(mail('third')).catch(() => undefined);
  expect(await reported(service)).toContain('ingest_rejecting');
  // The share stays used up all day, so what it refuses later is no new failure (the card's proof_hours).
  const first = (await lastFailure(service, 'ingest_rejecting')) ?? NaN;
  await service.advanceClock(HOUR);
  await service.receiveMail(mail('fourth')).catch(() => undefined);
  expect(await lastFailure(service, 'ingest_rejecting')).toBe(first);
  await service.advanceClock(DAY);
  const next = await reported(service);
  expect(next).not.toContain('ingest_quota_80');
  expect(next).not.toContain('ingest_rejecting');
  // Used up again the next day, it is.
  for (const name of ['fifth', 'sixth', 'seventh']) await service.receiveMail(mail(name)).catch(() => undefined);
  expect(await lastFailure(service, 'ingest_rejecting')).toBeGreaterThan(first + DAY);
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

for (const [baseline, code] of [
  [699_000_000, 'capacity_70'],
  [849_000_000, 'capacity_85'],
  [949_000_000, 'capacity_95'],
] as const)
  serviceTest(`warns once real mail pushes storage past ${code}`, async (test) => {
    quiet(test);
    const service = await test.start({ env });
    await service.sql(
      'DB',
      'UPDATE app_settings SET logical_bytes = ?, logical_limit_bytes = ? WHERE id = 1',
      baseline,
      1_000_000_000,
    );
    await opened(service);
    expect(await reported(service)).not.toContain(code);

    const subject = `fill-${code}`;
    await service.receiveMail({ ...mail(subject), raw: mail(subject).raw + 'a'.repeat(1_000_000) });
    await eventually(async () => {
      await service.advanceClock(2000);
      const rows = await service.sql('DB', 'SELECT parse_state FROM messages');
      expect(rows[0]?.['parse_state']).toBe('ready');
    });
    await service.advanceClock(DAY);
    await eventually(async () => {
      await service.advanceClock(2000);
      expect(await reported(service)).toContain(code);
    });
  });

serviceTest('holds second-copy retention when Dropbox holds snapshots from a newer lineage', async (test) => {
  const objects = new Map<string, { size_bytes: number; content_hash: string; body?: string }>();
  const metadata = (key: string) => {
    const object = objects.get(key);
    return object === undefined
      ? null
      : { key, revision: '1', size_bytes: object.size_bytes, content_hash: object.content_hash };
  };
  onCall(test.binding('BACKUP_COPIES')).willByDefault(
    act(({ method, args = [] }) => {
      const key = String(args[0]);
      if (method === 'stat') return reply(metadata(key));
      if (method === 'list') {
        const keys = [...objects.keys()].filter((name) => name.startsWith(key) && name > String(args[1])).sort();
        const page = Number(args[2]);
        const cursor = keys.length > page ? keys[page - 1] : '';
        return reply({ objects: keys.slice(0, page).map(metadata), next_cursor: cursor });
      }
      if (method === 'create') {
        if (objects.has(key)) return fail('REVISION_CONFLICT');
        objects.set(key, { size_bytes: Number(args[1]), content_hash: String(args[2]) });
        return reply(metadata(key));
      }
      if (method === 'get') {
        const object = objects.get(key);
        return reply(object?.body === undefined ? null : { metadata: metadata(key), body: object.body });
      }
      if (method === 'provenBackup') return reply(null);
      if (method === 'retire') return reply({});
      return fail('UNIMPLEMENTED');
    }),
  );
  onCall(test.binding('TIERS')).willByDefault(reply({ arrival_count: 0 }));

  const service = await test.start({ env });
  await opened(service);
  await service.receiveMail(mail('lineage-check'));
  await eventually(async () => {
    await service.advanceClock(2000);
    const rows = await service.sql('DB', 'SELECT parse_state FROM messages');
    expect(rows[0]?.['parse_state']).toBe('ready');
  });
  for (let day = 1; day <= 7; day++) {
    const date = new Date(Date.now() - (day + 2) * DAY).toISOString().slice(0, 10);
    const id = `00000000-0000-4000-8000-00000000000${day.toString()}`;
    const body = JSON.stringify({ format: 'mailhero.native-backup.v2', version: 2, cut_seq: 999_999, files: [] });
    objects.set(`snapshots-v2/${date}/${id}/manifest.json`, {
      size_bytes: Buffer.byteLength(body),
      content_hash: '0'.repeat(64),
      body,
    });
  }

  await service.restart({ env: { ...env, NATIVE_BACKUP_ENABLED: 'true' } });
  await service.advanceClock(DAY);
  await tells(service, 'second_copy_retention_held', 2000);
  await service.advanceClock(61 * DAY);
  expect(await reported(service)).not.toContain('second_copy_retention_held');
});
