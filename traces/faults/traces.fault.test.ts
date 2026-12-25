/**
 * The trace store while Storage, R2 or the machine fails: the production bundle and its object, over days of the
 * Worker's own clock. Every span is invented.
 */
import type * as wire from '@ziyixi/proto/traces/query/v2/traces_query_service_wire';
import {
  blackhole,
  callReal,
  eventually,
  expect,
  expectCall,
  fail,
  serviceTest,
  untilUtc,
  type RunningService,
} from '@ziyixi/service-test';
import { backupFaults } from '@ziyixi/service-test/backup';
import { causes, reported, statusFaults } from '@ziyixi/service-test/status';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';
import { otlpExport } from '../worker/test/spans.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TOKEN = 'a-synthetic-token-of-the-exporters';

/** One request of a service, exported at `now`. */
async function send(service: RunningService, trace: number, now = Date.now()): Promise<number> {
  const body = JSON.stringify(otlpExport('mail-hero', [{ trace, id: trace, start: now - 1000, ms: 300 }]));
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
  return (await service.fetch('/v1/traces', { method: 'POST', headers, body })).status;
}

const requests = async (service: RunningService): Promise<number> => {
  const answer = (await service.call({ entrypoint: 'TracesApi' }, 'listRequests', {})) as wire.ListRequestsResponse;
  return answer.requests.length;
};

serviceTest('keeps the requests it has when the machine dies', async ({ binding, start }) => {
  fakeBackupCopies(binding('BACKUP_COPIES'));
  const service = await start();
  expect(await send(service, 1)).toBe(200);
  await service.kill();
  await service.restart();
  expect(await requests(service)).toBe(1);
});

serviceTest('takes exports over days in which Storage never answers', async ({ binding, start }) => {
  expectCall(binding('BACKUP_COPIES')).willRepeatedly(blackhole());
  const service = await start({ timeScale: 0.005 });
  for (const day of [0, 1, 2]) {
    expect(await send(service, day + 1, Date.now() + day * DAY)).toBe(200);
    await service.advanceClock(DAY);
  }
  await binding('BACKUP_COPIES').called();
  expect(await send(service, 4, Date.now() + 3 * DAY)).toBe(200);
});

serviceTest('keeps the closed days while Storage has no Dropbox to ask for the archive', async ({ binding, start }) => {
  const storage = fakeBackupCopies(binding('BACKUP_COPIES'));
  const refused = expectCall(binding('BACKUP_COPIES')).willRepeatedly(fail('NOT_CONFIGURED'));
  const service = await start();
  expect(await send(service, 1)).toBe(200);
  await service.advanceClock(3 * DAY);
  await eventually(() => expect(refused.calls).toBeGreaterThan(1));
  // An archived day would make this the archive, and the old one would never come back.
  expect(service.output).not.toContain('"archive"');
  expectCall(binding('BACKUP_COPIES')).willRepeatedly(storage.accept);
  await service.advanceClock(HOUR);
  await service.logged(/"archive":\{"day"/u);
});

serviceTest('archives a closed day once R2 takes files again', async ({ binding, start }) => {
  fakeBackupCopies(binding('BACKUP_COPIES'));
  expectCall(binding('BACKUPS'), { method: 'put' }).willOnce(fail()).willOnce(fail()).willRepeatedly(callReal());
  const service = await start();
  expect(await send(service, 1)).toBe(200);
  await service.advanceClock(2 * DAY);
  for (const failed of [1, 2]) {
    await service.logged(/"archive":\{"error":"archive"/u, failed);
    await service.advanceClock(10 * MINUTE);
  }
  await service.logged(/"archive":\{"day"/u);
});

serviceTest('archives a closed day although R2 once never answered', async ({ binding, start }) => {
  fakeBackupCopies(binding('BACKUP_COPIES'));
  expectCall(binding('BACKUPS'), { method: 'put' }).willOnce(blackhole()).willRepeatedly(callReal());
  const service = await start({ timeScale: 0.01 });
  expect(await send(service, 1)).toBe(200);
  await service.advanceClock(2 * DAY);
  await binding('BACKUPS').called();
  await service.advanceClock(MINUTE);
  await service.logged(/"archive":\{"error":"archive"/u);
  await service.advanceClock(10 * MINUTE);
  await service.logged(/"archive":\{"day"/u);
});

serviceTest('tells Home when no ingest token is configured', async ({ binding, start }) => {
  fakeBackupCopies(binding('BACKUP_COPIES'));
  const service = await start({ env: { INGEST_TOKEN_SHA256: '' } });
  expect(await send(service, 1)).toBe(401);
  expect(await reported(service)).toContain('ingest_not_configured');
});

serviceTest('tells Home when exports stop for three hours, until another arrives', async ({ binding, start }) => {
  fakeBackupCopies(binding('BACKUP_COPIES'));
  const service = await start();
  expect(await reported(service)).not.toContain('ingest_silent');
  expect(await send(service, 1)).toBe(200);
  expect(await reported(service)).not.toContain('ingest_silent');
  await service.advanceClock(3 * HOUR + MINUTE);
  expect(await reported(service)).toContain('ingest_silent');
  expect(await send(service, 2, Date.now() + 3 * HOUR + MINUTE)).toBe(200);
  expect(await reported(service)).not.toContain('ingest_silent');
});

serviceTest(
  'tells Home when a closed day stays unarchived for two days, until R2 recovers',
  async ({ binding, start }) => {
    fakeBackupCopies(binding('BACKUP_COPIES'));
    expectCall(binding('BACKUPS'), { method: 'put' }).willRepeatedly(fail());
    const service = await start();
    expect(await send(service, 1)).toBe(200);
    await service.advanceClock(3 * DAY);
    await service.logged(/"archive":\{"error":"archive"/u);
    expect(await reported(service)).toContain('archive_late');
    expect(await causes(service, 'archive_late')).toEqual(['archive_storage_error']);
    expectCall(binding('BACKUPS'), { method: 'put' }).willRepeatedly(callReal());
    await service.advanceClock(15 * MINUTE);
    await eventually(async () => {
      expect(await reported(service)).not.toContain('archive_late');
    });
  },
);

backupFaults({
  fill: async (service) => {
    // The index receives a row only after the first day closes. Keep retries clear of 01:17 UTC.
    const advance = untilUtc('12:00');
    await service.advanceClock(advance);
    expect(await send(service, 1, Date.now() + advance)).toBe(200);
    await service.advanceClock(12 * HOUR + 20 * MINUTE);
    await service.logged(/"archive":\{"day"/u);
  },
});

statusFaults('traces', [], ({ binding }) => {
  fakeBackupCopies(binding('BACKUP_COPIES'));
});
