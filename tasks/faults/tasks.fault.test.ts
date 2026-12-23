/** Requests, reminders and the daily backup while D1, Todofy, a push service, R2, Storage or Home never answers. */
import { RpcStatusError } from '@ziyixi/proto/http-client';
import { MailService } from '@ziyixi/proto/todofy/mail/v1/mail_service_pb';
import { TasksUiService } from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import {
  blackhole,
  expect,
  expectCall,
  onCall,
  reply,
  serviceTest,
  untilUtc,
  type MockMethod,
  type RawReply,
  type RawRequest,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { backupFaults } from '@ziyixi/service-test/backup';
import { loginFaults } from '@ziyixi/service-test/login';
import { programsFaults } from '@ziyixi/service-test/programs';
import { statusFaults } from '@ziyixi/service-test/status';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

const MINUTE = 60_000;
const MAIL = { name: 'mailItems/mail-1', id: 'mail-1', title: 'Synthetic mail', etag: 'v1', pending: true };

/** Todofy answers how many mails wait, which the Alarm asks once a day. */
function mailCounts(context: ServiceTestContext): void {
  onCall(context.mock('todofy', MailService).getMailInbox).willByDefault(reply({ name: 'mailInbox' }));
}

/** A new empty account must hear from Storage before serving Tasks. */
function dependencies(context: ServiceTestContext): void {
  mailCounts(context);
  fakeBackupCopies(context.binding('BACKUP_COPIES'));
}

function start(context: ServiceTestContext, timeScale = 0.05): Promise<RunningService> {
  dependencies(context);
  return context.start({ timeScale });
}

/** Home's hourly status arms the jobs object, which then runs its first alarm. */
const wake = (service: RunningService): Promise<unknown> => service.call({ entrypoint: 'Ops' }, 'status');

const base64url = (bytes: ArrayBuffer | Uint8Array): string => Buffer.from(bytes as Uint8Array).toString('base64url');

/** A browser that receives reminders, and its push service. */
async function device({ mockHost }: ServiceTestContext, origin: string) {
  const pushes: MockMethod<RawRequest, RawReply> = mockHost(origin, 'POST', '/device');
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pushDevice = {
    displayName: 'Synthetic phone',
    endpoint: `${origin}/device`,
    p256dh: base64url(await crypto.subtle.exportKey('raw', pair.publicKey)),
    auth: base64url(crypto.getRandomValues(new Uint8Array(16))),
  };
  const save = (service: RunningService) => service.client(TasksUiService).createPushDevice({ pushDevice });
  return { pushes, save };
}

/** A task with a time `ms` from now. */
function timedTask(service: RunningService, ms: number) {
  const due = new Date(Date.now() + ms).toISOString();
  return service.client(TasksUiService).createTask({
    requestId: crypto.randomUUID(),
    task: { title: 'Synthetic call', dueDate: due.slice(0, 10), dueDatetime: due, dueTimezone: 'UTC' },
  });
}

serviceTest('refuses a request in time while D1 hangs, and stores a repeated write once', async (context) => {
  const service = await start(context, 0.05);
  const tasks = service.client(TasksUiService);
  const create = { requestId: crypto.randomUUID(), task: { title: 'Synthetic task' } };
  expectCall(context.binding('DB'), { method: 'batch', sql: /INSERT INTO tasks/u }).willOnce(blackhole());
  await expect(tasks.createTask(create)).rejects.toMatchObject({ status: { reason: 'UNAVAILABLE' } });
  const made = await tasks.createTask(create);
  expect((await tasks.createTask(create)).id).toBe(made.id);
  expect(await service.sql('DB', 'SELECT count(*) AS n FROM tasks')).toEqual([{ n: 1 }]);
});

serviceTest('answers in time while Todofy hangs, and makes one task of a mail it asks about again', async (context) => {
  const { getMailItem, listMailItems, markMailConverted } = context.mock('todofy', MailService);
  expectCall(listMailItems).willRepeatedly(blackhole());
  expectCall(getMailItem).willRepeatedly(reply(MAIL));
  expectCall(markMailConverted)
    .willOnce(blackhole())
    .willOnce(reply({ ...MAIL, pending: false }));
  const service = await start(context, 0.1);
  expect((await service.fetch('/api/mail/v1/mailItems')).status).toBe(503);
  const convert = { eventId: 'mail-1', etag: 'v1', requestId: crypto.randomUUID() };
  const tasks = service.client(TasksUiService);
  await expect(tasks.convertMailItem(convert)).rejects.toMatchObject({ status: { reason: 'UNAVAILABLE' } });
  await tasks.convertMailItem(convert);
  expect(await service.sql('DB', 'SELECT count(*) AS n FROM tasks')).toEqual([{ n: 1 }]);
});

serviceTest('reminds the other devices while one push service hangs', async (context) => {
  const listening = await device(context, 'https://web.push.apple.com');
  const silent = await device(context, 'https://fcm.googleapis.com');
  expectCall(silent.pushes).willRepeatedly(blackhole());
  expectCall(listening.pushes).willRepeatedly(reply({ status: 201 }));
  const service = await start(context);
  await listening.save(service);
  await silent.save(service);
  await timedTask(service, 60 * MINUTE);
  await service.advanceClock(60 * MINUTE);
  await listening.pushes.called();
});

for (const binding of ['BACKUPS', 'BACKUP_COPIES'])
  serviceTest(`reminds in time while ${binding} hangs`, async (context) => {
    const { pushes, save } = await device(context, 'https://web.push.apple.com');
    expectCall(pushes).willRepeatedly(reply({ status: 201 }));
    const service = await start(context);
    // Fail the dependency on an active account, after its initial check for old data.
    await timedTask(service, 60 * MINUTE);
    const dependency = context.binding(binding);
    const before = dependency.calls.length;
    expectCall(dependency).willRepeatedly(blackhole());
    await save(service);
    await wake(service);
    await dependency.called(before + 1);
    await service.advanceClock(60 * MINUTE);
    await pushes.called();
  });

serviceTest('backs up while Todofy never counts its mail', async (context) => {
  const service = await start(context);
  await service.client(TasksUiService).createTask({ requestId: crypto.randomUUID(), task: { title: 'Synthetic' } });
  const { getMailInbox } = context.mock('todofy', MailService);
  expectCall(getMailInbox).willRepeatedly(blackhole());
  await wake(service);
  await service.logged(/"done":"backups\//u);
  // Two days on at 20:00 UTC, when it is past 06:00 in the account's time zone: the day's count and a backup are due.
  const asked = getMailInbox.calls.length;
  await service.advanceClock(new Date().setUTCHours(68, 0, 0, 0) - Date.now());
  await getMailInbox.called(asked + 1);
  await service.logged(/"done":"backups\//u, 2);
});

serviceTest('serves the page without the switcher while Home is silent', async (context) => {
  expectCall(context.binding('SHELL')).willRepeatedly(blackhole());
  const service = await start(context, 0.1);
  const answer = await service.fetch('/', { signal: AbortSignal.timeout(5000) });
  expect(answer.status).toBe(200);
  expect(await answer.text()).toContain('<div id="root">');
});

serviceTest(
  'passes the Mail page on to a program that has all of the page, and only what the page asks',
  async (context) => {
    const { getMailItem } = context.mock('todofy', MailService);
    expectCall(getMailItem).willOnce(reply(MAIL)).willRepeatedly(blackhole());
    const service = await start(context, 0.1);
    const over = (access: string) =>
      service.client(MailService, { binding: { entrypoint: 'TasksApi', props: { access } } });
    expect(await over('read').getMailItem({ name: MAIL.name })).toMatchObject({ title: MAIL.title });
    await expect(over('read').getMailItem({ name: MAIL.name })).rejects.toMatchObject({
      status: { reason: 'UNAVAILABLE' },
    });
    await expect(over('mcp').getMailItem({ name: MAIL.name })).rejects.toMatchObject({
      status: { reason: 'NOT_FOUND' },
    });
    await expect(over('read-write').dismissMailItems({ eventIds: [MAIL.id] })).rejects.toMatchObject({
      status: { reason: 'NOT_FOUND' },
    });
  },
);

loginFaults('/api/tasks/v1/catalog', dependencies);
programsFaults(
  'TasksApi',
  TasksUiService,
  {
    read: (api) => api.getCatalog({ name: 'catalog' }),
    change: (api) => api.createLabel({ requestId: crypto.randomUUID(), label: { title: 'Synthetic' } }),
  },
  dependencies,
);
statusFaults('tasks', ['DB'], dependencies);

backupFaults({
  others: mailCounts,
  async asked(service) {
    // Move to 12:00 UTC before Ops.status() arms TaskJobs, so fill() never crosses the 10:00 UTC daily slot
    // and backup retries stay clear of the next day's 10:00 UTC run.
    await service.advanceClock(untilUtc('12:00'));
    await service.call({ entrypoint: 'Ops' }, 'status');
  },
  async fill(service) {
    const client = service.client(TasksUiService);
    const create = { requestId: crypto.randomUUID(), task: { title: 'Synthetic backup task' } };
    try {
      await client.createTask(create);
    } catch (error) {
      if (!(error instanceof RpcStatusError) || error.status.reason !== 'RESTORE_RUNNING') throw error;
      await service.advanceClock(65 * MINUTE);
      await client.createTask(create);
    }
  },
});
