/** What the platform sees of its server while the cluster, Newsletter or Fleet hangs, answers nonsense or is gone. */
import { createHmac } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RuntimeService } from '@ziyixi/proto/platform/runtime/v1/runtime_service_pb';
import {
  blackhole,
  crash,
  cutAfter,
  expect,
  expectCall,
  garbage,
  onCall,
  reply,
  replyHttp,
  serviceTest,
  succeeded,
  type MockMethod,
  type RawReply,
  type RawRequest,
  type RunningService,
} from '@ziyixi/service-test';
import { fakeTraces } from '@ziyixi/service-test/traces';

type Route = MockMethod<RawRequest, RawReply>;
type MockRoute = (id: string, method: string, path: string) => Route;

const SHA = 'a'.repeat(40);
const IMAGE = `ghcr.io/example/app@sha256:${'b'.repeat(64)}`;
const TRACE = '0af7651916cd43dd8448eb211c80319c';
const REQUEST = 'a233fd9a-19d5-4f61-960d-884e1a490b8a';
const NAMESPACE = '/namespaces/personal-cloud';
const RECEIPT = '/api/internal/fleet/v1/receipt';
const json = (value: unknown): RawReply => ({
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(value),
});
const answer = (value: unknown) => reply<RawRequest, RawReply>(json(value));
const nameOf = ({ path }: RawRequest): string => path.split('/').at(-1) ?? '';

const deployment = (name: string) => ({
  metadata: { generation: 7 },
  spec: { replicas: 1, template: { spec: { containers: [{ name, image: IMAGE }] } } },
  status: { observedGeneration: 7, replicas: 1, readyReplicas: 1, updatedReplicas: 1, availableReplicas: 1 },
});
const pods = (name: string) => ({
  metadata: {},
  items: [
    {
      metadata: {},
      spec: { containers: [{ name, image: IMAGE }] },
      status: {
        phase: 'Running',
        conditions: [{ type: 'Ready', status: 'True' }],
        containerStatuses: [{ name, ready: true, imageID: IMAGE, state: { running: {} } }],
      },
    },
  ],
});
const ENGINE = {
  version: 1,
  worker_healthy: true,
  drain_state: 'active',
  queued_count: 0,
  inflight_count: 1,
  unknown_count: 0,
  build_source_sha: SHA,
  release_request_id: REQUEST,
};

/** A server where every workload runs what was released, and the services on it that say so. */
function server(mockRoute: MockRoute) {
  const releases = mockRoute('kubernetes', 'GET', `/api/v1${NAMESPACE}/configmaps/*`);
  const deployments = mockRoute('kubernetes', 'GET', `/apis/apps/v1${NAMESPACE}/deployments/*`);
  const running = mockRoute('kubernetes', 'GET', `/api/v1${NAMESPACE}/pods`);
  const engine = mockRoute('newsletter', 'GET', '/internal/monitoring/status');
  const pages = mockRoute('services', 'GET', '/healthz');
  onCall(releases).willByDefault(
    answer({ data: { request_id: REQUEST, source_sha: SHA, image: IMAGE, phase: 'activated' } }),
  );
  onCall(deployments).willByDefault(reply((request: RawRequest) => json(deployment(nameOf(request)))));
  onCall(running).willByDefault(
    reply(({ query }: RawRequest) => json(pods((query['labelSelector'] ?? '').replace('app=', '')))),
  );
  onCall(engine).willByDefault(answer(ENGINE));
  onCall(pages).willByDefault(
    answer({ status: 'ok', service: 'books-convert', source_sha: SHA, release_request_id: REQUEST }),
  );
  return { releases, deployments, running, engine, pages, traces: fakeTraces(mockRoute) };
}

async function workload(service: RunningService, key: string) {
  const found = await service.client(RuntimeService).getWorkload({ name: `workloads/${key}` });
  return [found.processState, found.healthState, found.release?.state];
}

serviceTest('says a workload runs what was released', async ({ mockRoute, start }) => {
  server(mockRoute);
  const service = await start();
  expect(await workload(service, 'newsletter')).toEqual(['running', 'healthy', 'ready']);
  expect(await workload(service, 'books-convert')).toEqual(['running', 'healthy', 'ready']);
  // The page names another service, so it says nothing about this one.
  expect(await workload(service, 'codex-gateway')).toEqual(['running', 'unknown', 'unknown']);
});

serviceTest('says so without a disk of its own', async ({ mockRoute, start }) => {
  server(mockRoute);
  const service = await start();
  expect(await workload(service, 'newsletter')).toEqual(['running', 'healthy', 'ready']);
  expect(await readdir(service.dataDir)).toEqual([]);
});

serviceTest('answers in time that it does not know while the cluster hangs', async ({ mockRoute, start, limits }) => {
  const { releases } = server(mockRoute);
  expectCall(releases).willRepeatedly(blackhole());
  const service = await start({ timeScale: 0.05 });
  // It asks about one workload after the other; the observer, which waits for the answer, does so for this long.
  const status = await service
    .client(RuntimeService, { signal: AbortSignal.timeout(limits('runtime').attempt_ms) })
    .getNodeStatus({ name: 'nodeStatus' });
  expect(status.state).toBe('unavailable');
  expect(new Set(status.workloads.map(({ processState }) => processState))).toEqual(new Set(['unknown']));
  expect((await service.fetch('/healthz')).status).toBe(200);
});

for (const [what, action] of [
  ['nonsense', garbage()],
  ['half an answer', cutAfter<RawRequest, RawReply>(40, answer(deployment('newsletter')))],
  ['a refusal', replyHttp(403, '{"kind":"Status","message":"the private words of the cluster"}')],
] as const)
  serviceTest(`takes ${what} from the cluster for no answer`, async ({ mockRoute, start }) => {
    const { deployments } = server(mockRoute);
    expectCall(deployments, ({ path }) => path.endsWith('/newsletter')).willRepeatedly(action);
    const service = await start();
    const body = await (await service.fetch('/api/v1/workloads/newsletter')).text();
    expect(JSON.parse(body)).toMatchObject({ process_state: 'unknown', release: { state: 'unknown' } });
    expect(body + service.output).not.toContain('private words');
    expect(await workload(service, 'books-convert')).toEqual(['running', 'healthy', 'ready']);
  });

serviceTest('a silent Newsletter costs only what it alone can say', async ({ mockRoute, start }) => {
  const { engine } = server(mockRoute);
  expectCall(engine).willRepeatedly(blackhole());
  const service = await start({ timeScale: 0.05 });
  expect(await workload(service, 'newsletter')).toEqual(['running', 'unknown', 'unknown']);
  expect(await workload(service, 'books-convert')).toEqual(['running', 'healthy', 'ready']);
});

/** What the observer reads, all of it empty, and the Fleet it reports to. */
function fleet(mockRoute: MockRoute) {
  const { engine, traces } = server(mockRoute);
  const nothing = { metadata: {}, items: [] };
  for (const path of [
    '/api/v1/nodes',
    '/api/v1/pods',
    '/apis/apps/v1/deployments',
    '/apis/batch/v1/cronjobs',
    '/apis/metrics.k8s.io/v1beta1/pods',
    '/apis/kustomize.toolkit.fluxcd.io/v1/namespaces/flux-system/kustomizations',
    '/apis/source.toolkit.fluxcd.io/v1/namespaces/flux-system/*',
  ])
    onCall(mockRoute('kubernetes', 'GET', path)).willByDefault(answer(nothing));
  const nodes = mockRoute('kubernetes', 'GET', '/api/v1/nodes');
  onCall(mockRoute('newsletter', 'GET', '/internal/monitoring/daily-run')).willByDefault(replyHttp(404));
  const runtime = mockRoute('runtime', 'GET', '/api/v1/nodeStatus');
  onCall(runtime).willByDefault(replyHttp(503));
  const receipts = mockRoute('fleet', 'POST', RECEIPT);
  const accept = reply(({ body }: RawRequest) =>
    json({ version: 'fleet-receipt-v1', accepted: true, sequence: reportOf(body).sequence }),
  );
  onCall(receipts).willByDefault(accept);
  return { engine, nodes, runtime, receipts, accept, traces };
}

const reportOf = (body: Uint8Array) =>
  JSON.parse(Buffer.from(body).toString()) as {
    readonly sequence: number;
    readonly cluster: { readonly state: string };
    readonly newsletter: { readonly state: string };
  };

async function observer(start: (options: object) => Promise<RunningService>, timeScale?: number) {
  const service = await start({});
  const directory = join(service.dataDir, 'observer');
  // These retry checks use an existing disk with a known last sequence.
  await mkdir(directory, { mode: 0o700 });
  await writeFile(join(directory, 'state.json'), '{"sequence":0}');
  await service.restart({ env: { FLEET_STATE_DIR: directory }, ...(timeScale === undefined ? {} : { timeScale }) });
  return { service, state: () => readFile(join(directory, 'state.json'), 'utf8') };
}

serviceTest('a report is signed, and says what did not answer', async ({ mockRoute, start }) => {
  const { engine, nodes, receipts } = fleet(mockRoute);
  expectCall(engine).willRepeatedly(blackhole());
  expectCall(nodes).willRepeatedly(blackhole());
  const { service } = await observer(start, 0.05);
  succeeded(await service.run(['observer']));
  const { headers, body } = (await receipts.called()).input;
  const key = Buffer.from('a5'.repeat(32), 'hex');
  expect(headers['x-fleet-signature']).toBe(createHmac('sha256', key).update(body).digest('hex'));
  expect(reportOf(body)).toMatchObject({ sequence: 1, newsletter: { state: 'unavailable' } });
  expect(reportOf(body).cluster.state).not.toBe('ready');
});

serviceTest('a report Fleet took before the power went is sent again as it was', async ({ mockRoute, start }) => {
  const { receipts, accept } = fleet(mockRoute);
  expectCall(receipts).willOnce(crash({ after: accept }));
  const { service, state } = await observer(start);
  expect((await service.run(['observer'])).signal).toBe('SIGKILL');
  expect(await state()).toContain('"pending"');
  succeeded(await service.run(['observer']));
  succeeded(await service.run(['observer']));
  const [first, again, next] = receipts.calls.map(({ input }) => Buffer.from(input.body).toString());
  expect(again).toBe(first);
  expect(reportOf(Buffer.from(next ?? '')).sequence).toBe(2);
  expect(await state()).toBe('{"sequence":2}');
});

serviceTest('nonsense, a refusal and silence from Fleet are no receipt', async ({ mockRoute, start }) => {
  const { receipts } = fleet(mockRoute);
  expectCall(receipts).willOnce(garbage()).willOnce(replyHttp(409)).willOnce(blackhole());
  const { service, state } = await observer(start, 0.05);
  for (let tries = 0; tries < 3; tries += 1) {
    const { code, output } = await service.run(['observer']);
    expect([code, output.trim()]).toEqual([1, expect.stringContaining('"status":"failed"')]);
    expect(await state()).toContain('"sequence":1,"pending"');
  }
});

serviceTest('a full disk sends no report whose number could be used again', async ({ mockRoute, start }) => {
  const { receipts } = fleet(mockRoute);
  const { service } = await observer(start);
  await service.restart({ env: { FLEET_STATE_DIR: join(service.dataDir, 'observer') }, maxFileBytes: 512 });
  expect((await service.run(['observer'])).code).toBe(1);
  expect(receipts.calls).toHaveLength(0);
});

serviceTest('a report is one trace: what it read, the daemon beside it and Fleet', async ({ mockRoute, start }) => {
  const { receipts, traces } = fleet(mockRoute);
  const { service } = await observer(start);
  const traceparent = `00-${TRACE}-b7ad6b7169203331-01`;
  await service.fetch('/api/v1/workloads/books-convert', { headers: { traceparent } });
  // As Deploy asks, every few seconds and without a trace: nothing of it is recorded.
  expect((await service.fetch('/api/v1/nodeStatus')).status).toBe(200);
  succeeded(await service.run(['observer']));
  await service.stop();

  const inside = (parent: string) => {
    const spans = traces.spans.filter(({ name }) => name.startsWith(parent));
    return new Set(
      traces.spans.filter(({ parentSpanId }) => spans.some(({ spanId }) => spanId === parentSpanId)).map((s) => s.name),
    );
  };
  expect(inside('observer.report')).toEqual(
    new Set(['call.fleet', 'call.kubernetes', 'call.newsletter', 'call.runtime']),
  );
  expect(inside('GET.api.v1.workloads')).toEqual(new Set(['call.kubernetes', 'call.newsletter', 'call.services']));
  expect(traces.spans.filter(({ traceId }) => traceId === TRACE).length).toBeGreaterThan(2);
  expect(traces.spans.filter(({ parentSpanId }) => !parentSpanId).map(({ name }) => name)).toEqual(['observer.report']);
  const report = traces.spans.find(({ name }) => name === 'observer.report');
  expect((await receipts.called()).input.headers['traceparent']).toContain(report?.traceId);
});

serviceTest('a silent trace store costs neither a report nor an answer', async ({ mockRoute, start }) => {
  const { traces } = fleet(mockRoute);
  expectCall(traces.exports).willRepeatedly(blackhole());
  const { service } = await observer(start);
  expect(await workload(service, 'books-convert')).toEqual(['running', 'healthy', 'ready']);
  const at = performance.now();
  succeeded(await service.run(['observer']));
  expect((await service.stop()).code).toBe(0);
  expect(performance.now() - at).toBeLessThan(9000);
});
