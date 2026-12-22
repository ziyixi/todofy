/** Checks, notifications and pages while a watched site, R2, Tasks or Home fails: the production bundle and its object. */
import { TaskInboxService } from '@ziyixi/proto/tasks/inbox/v1/task_inbox_pb';
import { Watch_NotifyPolicy } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { WatchUiService } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import {
  blackhole,
  expect,
  expectCall,
  onCall,
  reply,
  serviceTest,
  type RawReply,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

/** Past the next hourly check, wherever its jitter puts it. */
const HOUR = 80 * 60_000;
const CREATED = { taskId: 'task-1', subtaskIds: [], replayed: false };

/** The service with Storage's second copy at hand, which every Watch makes of its first backup. */
function start(context: ServiceTestContext, timeScale = 1): Promise<RunningService> {
  fakeBackupCopies(context.binding('BACKUP_COPIES'));
  return context.start({ timeScale });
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

const createWatch = (service: RunningService, watchId: string, uri: string) =>
  service.client(WatchUiService).createWatch({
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

/** Moves the clock and waits until `count` passes in all have checked a watch. */
async function checked(service: RunningService, ms: number, count: number): Promise<void> {
  await service.advanceClock(ms);
  await service.logged(/"event":"alarm","checks":[1-9]/u, count);
}

serviceTest('reports a change to Tasks', async (context) => {
  const { uri } = changingSite(context, 'news.example.com');
  const { createInboxTask } = context.mock('tasks', TaskInboxService);
  expectCall(createInboxTask).willOnce(reply(CREATED));
  const service = await start(context);
  await createWatch(service, 'news', uri);
  await checked(service, 2000, 1);
  await checked(service, HOUR, 2);
  await service.logged(/"event":"task".*"outcome":"done"/u);
});

serviceTest('goes on checking while Tasks never answers, and tells it later', async (context) => {
  const { uri } = changingSite(context, 'news.example.com');
  const { createInboxTask } = context.mock('tasks', TaskInboxService);
  expectCall(createInboxTask).willRepeatedly(blackhole());
  const service = await start(context, 0.05);
  await createWatch(service, 'news', uri);
  await checked(service, 2000, 1);
  await checked(service, HOUR, 2);
  await service.logged(/"event":"task".*"outcome":"retry"/u);
  await checked(service, HOUR, 3);
  expectCall(createInboxTask).willRepeatedly(reply(CREATED));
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
  onCall(context.mock('tasks', TaskInboxService).createInboxTask).willByDefault(reply(CREATED));
  const service = await start(context, 0.05);
  await createWatch(service, 'news', uri);
  await checked(service, 2000, 1);
  await checked(service, HOUR, 2);
});

serviceTest('gives up a backup whose bucket hangs, and goes on checking', async (context) => {
  const { uri } = changingSite(context, 'news.example.com');
  expectCall(context.binding('BACKUPS')).willRepeatedly(blackhole());
  onCall(context.mock('tasks', TaskInboxService).createInboxTask).willByDefault(reply(CREATED));
  const service = await start(context, 0.05);
  await createWatch(service, 'news', uri);
  // Checks wait for a running backup, which tries a failed step again after a minute, three times in all.
  for (const errors of [1, 2, 3]) {
    await service.advanceClock(61_000);
    await service.logged(new RegExp(`"backup":.*"errors":${String(errors)}`, 'u'));
  }
  await checked(service, 61_000, 1);
  await checked(service, HOUR, 2);
});

serviceTest('goes on checking while Storage never answers about the second copy', async (context) => {
  const { uri } = changingSite(context, 'news.example.com');
  expectCall(context.binding('BACKUP_COPIES')).willRepeatedly(blackhole());
  onCall(context.mock('tasks', TaskInboxService).createInboxTask).willByDefault(reply(CREATED));
  const service = await context.start({ timeScale: 0.02 });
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
