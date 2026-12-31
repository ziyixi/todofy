/** Checks and pages while a watched site, R2, Storage or Home fails: the production bundle and its object. */
import { WatchUiService } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import {
  blackhole,
  expect,
  expectCall,
  onCall,
  reply,
  serviceTest,
  untilUtc,
  waitFor,
  type RawReply,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { emptyStore } from '@ziyixi/service-test/backup';
import { loginFaults } from '@ziyixi/service-test/login';
import { programsFaults } from '@ziyixi/service-test/programs';
import { lastFailure, pauseFaults, reported, status, statusFaults } from '@ziyixi/service-test/status';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

/** Past the next hourly check, wherever its jitter puts it. */
const HOUR = 80 * 60_000;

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
  const service = await start(context, 0.05);
  await createWatch(service, 'news', uri);
  // Past the daily backup, which would come between the two checks and wait for the bucket as well.
  await checked(service, untilUtc('12:00'), 1);
  await checked(service, HOUR, 2);
});

serviceTest('gives up a backup whose bucket hangs, and goes on checking', async (context) => {
  const { uri } = changingSite(context, 'news.example.com');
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

/** A new store looks for a backup in the second copies too, as soon as anything is asked of it. */
const copies = (test: ServiceTestContext): void => {
  fakeBackupCopies(test.binding('BACKUP_COPIES'));
};
const others = (test: ServiceTestContext): void => {
  copies(test);
  changingSite(test, 'news.example.com');
};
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
pauseFaults('pause_checks', copies, emptyStore);

serviceTest('says how many watches are broken and why, and names none', async (context) => {
  const site = changingSite(context, 'news.example.com');
  const service = await start(context, 0.05);
  await createWatch(service, 'news', site.uri);
  // Past the daily backup, for which a check would wait.
  await checked(service, untilUtc('12:00'), 1);
  onCall(site.page).willByDefault(reply<unknown, RawReply>({ status: 500, body: '' }));
  for (const check of [2, 3, 4]) {
    expect(await reported(service)).not.toContain('watches_broken');
    await checked(service, 3 * HOUR, check);
  }
  const { signals } = await status(service);
  const metrics = signals.find(({ code }) => code === 'watches_broken')?.metrics;
  const last = expect.any(Number) as number;
  expect(metrics).toEqual({ count: 1, cause_http_error: 1, last_failure_ms: last });
  // Its next check tells whether a repair helped, up to a week later (the card's proof_hours).
  await checked(service, 7 * HOUR, 5);
  expect(await lastFailure(service, 'watches_broken')).toBeGreaterThan(metrics?.last_failure_ms ?? Infinity);
});

serviceTest('says that its scheduler stands still, until a check has run again', async (context) => {
  const { uri } = changingSite(context, 'news.example.com');
  const service = await start(context, 0.05);
  await createWatch(service, 'news', uri);
  // Past the daily backup, for which a check would wait.
  await checked(service, untilUtc('12:00'), 1);
  expect(await reported(service)).not.toContain('scheduler_stale');
  // Here the object arms no alarm of its own, so once the armed alarm fires it leaves none set.
  await service.restart({ env: { DEV_MANUAL_ALARMS: 'true' }, timeScale: 0.05 });
  await service.advanceClock(HOUR);
  await waitFor(
    async () => {
      expect(await service.call({ binding: 'WATCH', object: 'watch-v1' }, 'alarmAt')).toBeNull();
    },
    { timeout: 10_000 },
  );
  await service.advanceClock(10 * HOUR);
  expect(await reported(service)).toContain('scheduler_stale');
  // Pass fresh options so DEV_MANUAL_ALARMS is cleared; opsStatus() then re-arms the lost alarm.
  await service.restart({ timeScale: 0.05 });
  await waitFor(
    async () => {
      expect(await reported(service)).not.toContain('scheduler_stale');
    },
    { timeout: 20_000 },
  );
});
