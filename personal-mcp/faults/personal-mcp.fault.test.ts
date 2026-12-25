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
  replyHttp,
  serviceTest,
  trickle,
  type MockMethod,
  type RawReply,
  type RawRequest,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { backupFaults, emptyStore } from '@ziyixi/service-test/backup';
import { causes, guardFaults, reported, status, statusFaults } from '@ziyixi/service-test/status';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

const DAY = 24 * 60 * 60_000;
const CALLBACK = 'https://receiver.example.org';
const VERSION = '2026-07-28';

/** One raw MCP call, returning both result and JSON-RPC error without asserting success. */
async function mcp(service: RunningService, method: string, params: Record<string, unknown>) {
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
  return (await answer.json()) as { result?: Record<string, unknown>; error?: Record<string, unknown> };
}
/** One MCP call, as an assistant sends it; what it answers. */
async function call(service: RunningService, method: string, params: Record<string, unknown>) {
  const { result, error } = await mcp(service, method, params);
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
const SECRET = `whsec_${btoa('s'.repeat(32))}`;
const subscribe = (service: RunningService, name: string, url = `${CALLBACK}/callback`) =>
  call(service, 'events/subscribe', {
    name,
    arguments: {},
    delivery: { mode: 'webhook', url, secret: SECRET },
    ttlMs: null,
    cursor: null,
  });
const unsubscribe = (service: RunningService, name: string, url = `${CALLBACK}/callback`) =>
  call(service, 'events/unsubscribe', {
    name,
    arguments: {},
    delivery: { mode: 'webhook', url },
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

serviceTest('reports subscription_rejected when a subscription is refused, until one succeeds', async (context) => {
  const deliveries = callback(context);
  const service = await start(context);
  const rejected = await mcp(service, 'events/subscribe', {
    name: 'personal_cloud.test',
    arguments: {},
    delivery: { mode: 'webhook', url: 'https://unapproved.example.org/callback', secret: SECRET },
    ttlMs: null,
    cursor: null,
  });
  expect(rejected.error).toMatchObject({ code: -32015 });
  expect((await status(service)).signals).toContainEqual(
    expect.objectContaining({ code: 'subscription_rejected', metrics: { rpc_code: -32015 } }),
  );
  await subscribe(service, 'personal_cloud.test');
  await deliveries.called(1);
  expect(await reported(service)).not.toContain('subscription_rejected');
});

serviceTest(
  'reports source_unavailable when polling a subscribed source fails, until it answers again',
  async (context) => {
    callback(context);
    const { listChanges } = context.mock('tasks', TasksUiService);
    onCall(listChanges).willByDefault(reply({ nextPageToken: '1' }));
    const service = await start(context);
    await subscribe(service, 'task.changed');
    expect(await reported(service)).not.toContain('source_unavailable');
    expectCall(listChanges).willRepeatedly(fail('unavailable'));
    await service.advanceClock(61_000);
    await listChanges.called(2);
    await eventually(async () => {
      expect(await reported(service)).toContain('source_unavailable');
    });
    expect(await causes(service, 'source_unavailable')).toEqual(['source_unavailable']);
    expectCall(listChanges).willRepeatedly(reply({ nextPageToken: '2' }));
    await service.advanceClock(61_000);
    await eventually(async () => {
      expect(await reported(service)).not.toContain('source_unavailable');
    });
  },
);

serviceTest(
  'reports delivery_failed after retries exhaust against a failing callback, until unsubscribed',
  async (context) => {
    const deliveries = callback(context);
    const service = await start(context);
    await subscribe(service, 'personal_cloud.test');
    const before = deliveries.calls.length;
    onCall(deliveries).willByDefault(replyHttp(500));
    await tool(service, 'send_test_event', { request_id: crypto.randomUUID() });
    const attempts = async (): Promise<number> => {
      const answer = (await tool(service, 'connection_status')) as {
        structuredContent?: { status?: { last_delivery?: { attempts?: number } } };
      };
      return answer.structuredContent?.status?.last_delivery?.attempts ?? 0;
    };
    await deliveries.called(before + 1);
    await eventually(async () => {
      expect(await attempts()).toBe(1);
    });
    expect(await reported(service)).not.toContain('delivery_failed');
    await service.advanceClock(61_000);
    await deliveries.called(before + 2);
    await eventually(async () => {
      expect(await attempts()).toBe(2);
    });
    expect(await reported(service)).not.toContain('delivery_failed');
    await service.advanceClock(301_000);
    await deliveries.called(before + 3);
    await eventually(async () => {
      expect(await reported(service)).toContain('delivery_failed');
    });
    expect((await status(service)).signals).toContainEqual(
      expect.objectContaining({ code: 'delivery_failed', metrics: { count: 1 } }),
    );
    await unsubscribe(service, 'personal_cloud.test');
    expect(await reported(service)).not.toContain('delivery_failed');
  },
);

statusFaults('personal-mcp', [], copies, emptyStore);
guardFaults(copies, emptyStore);
backupFaults({ ready: emptyStore, fill: record });
