/** Tool calls, deliveries and the daily backup while an app, the callback, R2 or Storage never answers. */
import { TasksUiService } from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { WatchUiService } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import {
  blackhole,
  callReal,
  eventually,
  expect,
  expectCall,
  fail,
  onCall,
  reply,
  serviceTest,
  trickle,
  type MockMethod,
  type RawReply,
  type RawRequest,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { backupFaults, emptyStore } from '@ziyixi/service-test/backup';
import { guardFaults, statusFaults } from '@ziyixi/service-test/status';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

const DAY = 24 * 60 * 60_000;
const CALLBACK = 'https://receiver.example.org';
const VERSION = '2026-07-28';

/** One MCP call, as an assistant sends it; what it answers. */
async function call(service: RunningService, method: string, params: Record<string, unknown>) {
  const answer = await service.fetch('/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': VERSION,
      'mcp-method': method,
      ...(typeof params.name === 'string' && { 'mcp-name': params.name }),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': VERSION,
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'synthetic-test', version: '1.0.0' },
        },
      },
    }),
  });
  const { result, error } = (await answer.json()) as { result?: Record<string, unknown>; error?: unknown };
  expect(error).toBeUndefined();
  return result;
}
const tool = (service: RunningService, name: string, args: Record<string, unknown> = {}) =>
  call(service, 'tools/call', { name, arguments: args });
/** A record of the store's own: without one it has nothing to back up. */
const record = (service: RunningService) =>
  tool(service, 'inbox_add', {
    kind: 'suggestion',
    source: 'synthetic_run',
    title: 'Synthetic item',
    detail: 'Synthetic detail',
  });
const subscribe = (service: RunningService, name: string) =>
  call(service, 'events/subscribe', {
    name,
    arguments: {},
    delivery: { mode: 'webhook', url: `${CALLBACK}/callback`, secret: `whsec_${btoa('s'.repeat(32))}` },
    ttlMs: null,
    cursor: null,
  });

/** The assistant's callback: it answers the check of a new subscription and accepts every event. */
function callback({ mockHost }: ServiceTestContext): MockMethod<RawRequest, RawReply> {
  const deliveries = mockHost(CALLBACK, 'POST', '/callback');
  onCall(deliveries).willByDefault(
    reply<RawRequest, RawReply>(({ body }) => {
      const { type, challenge } = JSON.parse(new TextDecoder().decode(body)) as { type?: string; challenge?: string };
      return type === 'verification' ? { body: JSON.stringify({ challenge }) } : { status: 204 };
    }),
  );
  return deliveries;
}

function copies({ binding }: ServiceTestContext): void {
  fakeBackupCopies(binding('BACKUP_COPIES'));
}

async function start(context: ServiceTestContext): Promise<RunningService> {
  copies(context);
  const service = await context.start({ timeScale: 0.05 });
  await emptyStore(service);
  return service;
}

serviceTest('answers a tool in time while its app hangs, and goes on serving the others', async (context) => {
  const watch = context.binding('ASSISTANT_WATCH');
  expectCall(watch).willOnce(blackhole());
  const service = await start(context);
  expect(await tool(service, 'watch_list')).toMatchObject({ isError: true });
  expect(await tool(service, 'connection_status')).not.toMatchObject({ isError: true });
});

serviceTest(
  'answers a Mail Hero archive tool with MAIL_HERO_UNAVAILABLE while Mail Hero hangs, and keeps serving other tools',
  async (context) => {
    const mailHero = context.binding('ASSISTANT_MAIL_HERO');
    expectCall(mailHero).willOnce(blackhole());
    const service = await start(context);
    expect(await tool(service, 'mail_archive_search')).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'MAIL_HERO_UNAVAILABLE' } },
    });
    expect(await tool(service, 'connection_status')).not.toMatchObject({ isError: true });
  },
);

serviceTest('answers a tool in time while the answer of its app trickles in without an end', async (context) => {
  const watch = context.binding('ASSISTANT_WATCH');
  expectCall(watch).willOnce(trickle());
  const service = await start(context);
  expect(await tool(service, 'watch_list')).toMatchObject({ isError: true });
  expect(await watch.abandoned()).toBeGreaterThan(900);
});

serviceTest('answers a Work tool in time while the Watch it links hangs', async (context) => {
  const { pollWatchEvents } = context.mock('watch', WatchUiService);
  expectCall(pollWatchEvents).willRepeatedly(blackhole());
  const service = await start(context);
  const create = (links: { type: string; ref: string }[]) =>
    tool(service, 'work_create', {
      request_id: crypto.randomUUID(),
      title: 'Synthetic work',
      goal: 'Synthetic goal',
      scope: 'Synthetic scope',
      completion_criteria: 'Synthetic criteria',
      next_action: 'Synthetic step',
      links,
    });
  const linked = create([{ type: 'watch', ref: 'watches/w-1' }]);
  await pollWatchEvents.called();
  expect(await linked).toMatchObject({ isError: true });
  expect(await create([])).not.toMatchObject({ isError: true });
});

serviceTest('delivers an event while the app another subscription checks hangs', async (context) => {
  const deliveries = callback(context);
  const { listChanges } = context.mock('tasks', TasksUiService);
  onCall(listChanges).willByDefault(reply({ nextPageToken: '1' }));
  const service = await start(context);
  await subscribe(service, 'task.changed');
  await subscribe(service, 'personal_cloud.test');
  const before = deliveries.calls.length;
  expectCall(listChanges).willRepeatedly(blackhole());
  await service.advanceClock(61_000);
  await listChanges.called(2);
  await tool(service, 'send_test_event', { request_id: crypto.randomUUID() });
  await deliveries.called(before + 1);
});

for (const binding of ['BACKUPS', 'BACKUP_COPIES'])
  serviceTest(`delivers an event while ${binding} hangs`, async (context) => {
    const deliveries = callback(context);
    const service = await start(context);
    await subscribe(service, 'personal_cloud.test');
    await record(service);
    const before = deliveries.calls.length;
    expectCall(context.binding(binding)).willRepeatedly(blackhole());
    await service.advanceClock(DAY);
    await context.binding(binding).called();
    await tool(service, 'send_test_event', { request_id: crypto.randomUUID() });
    await deliveries.called(before + 1);
  });

serviceTest('writes when the assistant is at work after a task changed, again when R2 fails', async (context) => {
  const service = await start(context);
  const bucket = context.binding('BACKUPS');
  const lists = () => bucket.calls.filter(({ input }) => input.method === 'put' && input.key === 'busy-times.json');
  expectCall(bucket, { method: 'put', key: 'busy-times.json' }).willOnce(fail()).willRepeatedly(callReal());
  await tool(service, 'schedule_set', { task: 'synthetic', name: 'Synthetic task', cron: '30 7 * * *' });
  await service.logged(/busy_times_not_written/u);
  await service.advanceClock(60_000);
  await eventually(() => {
    expect(lists()).toHaveLength(2);
  });
  expect(JSON.stringify(lists().at(-1)?.input.args)).toContain('07:30');
});

statusFaults('personal-mcp', [], copies, emptyStore);
guardFaults(copies, emptyStore);
backupFaults({ ready: emptyStore, fill: record });
