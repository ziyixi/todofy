/** Checks, notifications and pages while a watched site, R2, Tasks or Home fails: the production bundle and its object. */
import { Watch_NotifyPolicy } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { WatchUiService } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import {
  blackhole,
  expect,
  expectCall,
  onCall,
  reply,
  serviceTest,
  untilUtc,
  type RawReply,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { emptyStore } from '@ziyixi/service-test/backup';
import { loginFaults } from '@ziyixi/service-test/login';
import { fakeTaskInbox, reminderFaults } from '@ziyixi/service-test/notify';
import { programsFaults } from '@ziyixi/service-test/programs';
import { statusFaults } from '@ziyixi/service-test/status';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

/** Past the next hourly check, wherever its jitter puts it. */
const HOUR = 80 * 60_000;
const DAY = 24 * 60 * 60_000;
/** Whole days back to when Watch told the owner itself, before TOLD_BY_FLOWS_FROM. */
const BEFORE_FLOWS = -Math.max(1, Math.ceil((Date.now() - Date.parse('2026-12-24T07:00:00Z')) / DAY) + 1) * DAY;

/** The service with Storage's second copy at hand, which every Watch makes of its first backup. */
async function start(context: ServiceTestContext, timeScale = 1): Promise<RunningService> {
  fakeBackupCopies(context.binding('BACKUP_COPIES'));
  const service = await context.start({ timeScale });
  await emptyStore(service);
  return service;
}

/** A synthetic site whose page says something else every time it is read. */
function changingSite({ mockHost }: ServiceTestContext, host: string) {
  const origin = `https://${host}`;
  onCall(mockHost(origin, 'GET', '/robots.txt')).willByDefault(reply<unknown, RawReply>({ status: 404 }));
  const page = mockHost(origin, 'GET', '/');
  let version = 0;
  onCall(page).willByDefault(
    reply<unknown, RawReply>(() => ({
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: `<!doctype html><title>Synthetic</title><main><p>Version ${String((version += 1))} of a page.</p></main>`,
    })),
  );
  return { page, uri: `${origin}/` };
}

const newWatch = (watchId: string, uri: string) => ({
  watchId,
  requestId: crypto.randomUUID(),
  watch: {
    displayName: `Synthetic ${watchId}`,
    uri,
    checkIntervalMinutes: 60,
    notifyPolicy: Watch_NotifyPolicy.URGENT,
    stability: { skipConfirmation: true },
  },
});
const createWatch = (service: RunningService, watchId: string, uri: string) =>
  service.client(WatchUiService).createWatch(newWatch(watchId, uri));

/** Moves the clock and waits until `count` passes in all have checked a watch. */
async function checked(service: RunningService, ms: number, count: number): Promise<void> {
  await service.advanceClock(ms);
  await service.logged(/"event":"alarm","checks":[1-9]/u, count);
}

serviceTest('goes on checking while Tasks never answers, and tells it later', async (context) => {
  const { uri } = changingSite(context, 'news.example.com');
  const inbox = fakeTaskInbox(context.mock);
  expectCall(inbox.create).willRepeatedly(blackhole());
  const service = await start(context, 0.05);
  await service.advanceClock(BEFORE_FLOWS);
  await createWatch(service, 'news', uri);
  await checked(service, 2000, 1);
  await checked(service, HOUR, 2);
  await service.logged(/"event":"task".*"outcome":"retry"/u);
  await checked(service, HOUR, 3);
  expectCall(inbox.create).willRepeatedly(inbox.accept);
  await checked(service, HOUR, 4);
  await service.logged(/"event":"task".*"outcome":"done"/u);
});

serviceTest('checks the other sites while one never answers', async (context) => {
  const silent = changingSite(context, 'silent.example.org');
  const { uri } = changingSite(context, 'news.example.com');
  expectCall(silent.page).willRepeatedly(blackhole());
  const service = await start(context, 0.05);
  await createWatch(service, 'silent', silent.uri);
  await createWatch(service, 'news', uri);
  await service.advanceClock(2000);
  const client = service.client(WatchUiService);
  await expect
    .poll(async () => (await client.getWatch({ name: 'watches/news' })).health?.lastSuccessTime, { timeout: 10_000 })
    .toBeDefined();
  expect((await client.getWatch({ name: 'watches/silent' })).health?.lastSuccessTime).toBeUndefined();
});

serviceTest('goes on checking while the evidence bucket hangs', async (context) => {
  const { uri } = changingSite(context, 'news.example.com');
  expectCall(context.binding('EVIDENCE_STORE')).willRepeatedly(blackhole());
  fakeTaskInbox(context.mock);
  const service = await start(context, 0.05);
  await createWatch(service, 'news', uri);
  // Past the daily backup, which would come between the two checks and wait for the bucket as well.
  await checked(service, untilUtc('12:00'), 1);
  await checked(service, HOUR, 2);
});

serviceTest('gives up a backup whose bucket hangs, and goes on checking', async (context) => {
  const { uri } = changingSite(context, 'news.example.com');
  fakeTaskInbox(context.mock);
  const service = await start(context, 0.05);
  expectCall(context.binding('BACKUPS')).willRepeatedly(blackhole());
  // The empty store has already completed its first slot. Add data just before the next 11:23 UTC backup.
  await service.advanceClock(untilUtc('11:20'));
  await createWatch(service, 'news', uri);
  // Checks wait for a running backup, which tries a failed step again after a minute, three times in all, and starts
  // over an hour later.
  for (const run of [1, 2]) {
    for (const errors of [1, 2, 3]) {
      const first = run === 1 ? 5 * 60_000 : HOUR;
      await service.advanceClock(errors === 1 ? first : 61_000);
      await service.logged(new RegExp(`"backup":.*"errors":${String(errors)}`, 'u'), run);
    }
    await checked(service, 61_000, run);
  }
});

serviceTest('goes on checking while Storage never answers about the second copy', async (context) => {
  const { uri } = changingSite(context, 'news.example.com');
  fakeTaskInbox(context.mock);
  const service = await start(context, 0.02);
  expectCall(context.binding('BACKUP_COPIES')).willRepeatedly(blackhole());
  await createWatch(service, 'news', uri);
  await checked(service, 2000, 1);
  await checked(service, HOUR, 2);
});

serviceTest('serves the page without the switcher while Home is silent', async ({ binding, start: startService }) => {
  expectCall(binding('SHELL')).willRepeatedly(blackhole());
  const service = await startService({ timeScale: 0.1 });
  const answer = await service.fetch('/', { signal: AbortSignal.timeout(5000) });
  expect(answer.status).toBe(200);
  expect(await answer.text()).toContain('<div id="app">');
});

/** One change of a watched page, which its reader is told about. */
async function change(service: RunningService): Promise<void> {
  await emptyStore(service);
  await service.advanceClock(BEFORE_FLOWS);
  await createWatch(service, 'news', 'https://news.example.com/');
  await checked(service, 2000, 1);
  await checked(service, HOUR, 2);
}

/** A new store looks for a backup in the second copies too, as soon as anything is asked of it. */
const copies = (test: ServiceTestContext): void => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
};
const others = (test: ServiceTestContext): void => {
  copies(test);
  changingSite(test, 'news.example.com');
};
reminderFaults('/api/v1/watches', change, others);
programsFaults(
  'WatchApi',
  WatchUiService,
  {
    ready: emptyStore,
    read: (api) => api.listWatches({}),
    change: (api) => api.createWatch(newWatch('news', 'https://news.example.com/')),
  },
  others,
);
loginFaults('/api/v1/watches', copies);
statusFaults('watch', [], copies, emptyStore);
