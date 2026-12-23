/** The entry while an app, R2, Storage, Home, Access or the machine fails: the production bundle and its object. */
import { ApiUiService } from '@ziyixi/proto/api/ui/v1/api_ui_service_pb';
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
  trickle,
  waitFor,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { backupFaults } from '@ziyixi/service-test/backup';
import { fakeAccess, loginFaults } from '@ziyixi/service-test/login';
import { statusFaults } from '@ziyixi/service-test/status';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

const HOUR = 3_600_000;
const WATCHES = '/call/watch/api/v1/watches';
const LINKS = '/call/links/_/api/v1/links';
const patience = () => ({ signal: AbortSignal.timeout(5000) });

const page = (service: RunningService) =>
  service.client(ApiUiService, { headers: { 'content-type': 'application/json' } });

/**
 * A program that may change Watch and read the links; its key. A new entry first asks Storage whether there is a backup
 * of itself; one that hears nothing asks again for an hour before it opens.
 */
async function program(service: RunningService): Promise<string> {
  const grant = { readApps: ['links'], changeApps: ['watch'] };
  const make = () =>
    waitFor(
      () =>
        page(service).createProgram({ program: { title: 'An invented one', grant }, requestId: crypto.randomUUID() }),
      { timeout: 3000 },
    );
  try {
    return (await make()).key;
  } catch {
    await service.advanceClock(1.1 * HOUR);
    return (await make()).key;
  }
}

const read = (service: RunningService, key: string, path: string): Promise<Response> =>
  service.fetch(path, { headers: { authorization: `Bearer ${key}` }, ...patience() });

const change = (service: RunningService, key: string, path: string): Promise<Response> =>
  service.fetch(path, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'idempotency-key': 'number-1' },
    body: '{}',
    ...patience(),
  });

const entryTest = (name: string, body: (test: ServiceTestContext) => Promise<void>): void => {
  serviceTest(name, async (test) => {
    fakeBackupCopies(test.binding('BACKUP_COPIES'));
    await body(test);
  });
};

entryTest(
  'answers in time while the app a program calls is silent, and calls the others',
  async ({ binding, start }) => {
    expectCall(binding('PROGRAMS_WATCH')).willRepeatedly(blackhole());
    expectCall(binding('PROGRAMS_LINKS')).willRepeatedly(replyHttp(200));
    const service = await start({ timeScale: 0.01 });
    const key = await program(service);
    const [watch, links] = await Promise.all([read(service, key, WATCHES), read(service, key, LINKS)]);
    expect([watch.status, links.status]).toEqual([503, 200]);
    expect((await change(service, key, WATCHES)).status).toBe(503);
  },
);

entryTest('gives up on an app whose answer trickles in, and asks it again', async ({ binding, start }) => {
  const watch = binding('PROGRAMS_WATCH');
  expectCall(watch).willOnce(trickle()).willOnce(replyHttp(200));
  const service = await start({ timeScale: 0.01 });
  const key = await program(service);
  expect((await change(service, key, WATCHES)).status).toBe(503);
  expect((await change(service, key, WATCHES)).status).toBe(200);
});

entryTest('asks an app again whose answer was lost with the machine', async ({ binding, start }) => {
  const watch = binding('PROGRAMS_WATCH');
  expectCall(watch).willOnce(crash()).willOnce(replyHttp(200));
  const service = await start();
  const key = await program(service);
  await expect(change(service, key, WATCHES)).rejects.toThrow();
  await service.crashed();
  await service.restart();
  // Watch knows a repeated request by the request_id this number stands for.
  expect((await change(service, key, WATCHES)).status).toBe(200);
  expect((await change(service, key, WATCHES)).headers.get('idempotency-replayed')).toBe('true');
  expect(watch.calls).toHaveLength(2);
});

entryTest('does not repeat a lost call the app would do twice', async ({ binding, start }) => {
  const watch = binding('PROGRAMS_WATCH');
  expectCall(watch).willOnce(crash());
  const service = await start();
  const key = await program(service);
  await expect(change(service, key, `${WATCHES}:preview`)).rejects.toThrow();
  await service.crashed();
  await service.restart();
  const again = await change(service, key, `${WATCHES}:preview`);
  expect(again.status).toBe(409);
  expect(await again.text()).toContain('ANSWER_UNKNOWN');
});

serviceTest('lets programs call while Storage and R2 fail', async ({ binding, start }) => {
  expectCall(binding('PROGRAMS_LINKS')).willRepeatedly(replyHttp(200));
  expectCall(binding('BACKUP_COPIES')).willRepeatedly(fail('PERMISSION_DENIED'));
  const service = await start();
  const key = await program(service);
  expectCall(binding('BACKUPS')).willRepeatedly(fail());
  await service.advanceClock(48 * HOUR);
  expect((await read(service, key, LINKS)).status).toBe(200);
});

entryTest('shows its page while Home does not say which private apps there are', async ({ binding, start }) => {
  expectCall(binding('SHELL')).willRepeatedly(blackhole());
  const answer = await (await start({ timeScale: 0.1 })).fetch('/', patience());
  expect(await answer.text()).toContain('<title>程序入口</title>');
});

entryTest('opens nothing of the owner’s to a key, and nothing at all to a wrong one', async ({ mockHost, start }) => {
  const { env } = await fakeAccess(mockHost);
  const service = await start({ host: 'https://api.ziyixi.science', env });
  const key = `pcloud_${'0'.repeat(32)}_${'A'.repeat(43)}`;
  for (const path of ['/api/v1/programs', '/api/v1/calls', WATCHES, '/directory', '/openapi/watch.json'])
    await eventually(async () => expect([path, (await read(service, key, path)).status]).toEqual([path, 401]));
});

backupFaults({ fill: program });
loginFaults('https://api.ziyixi.science/', ({ binding }) => {
  expectCall(binding('SHELL')).willRepeatedly(reply([]));
});
statusFaults('api', [], ({ binding }) => {
  fakeBackupCopies(binding('BACKUP_COPIES'));
});
