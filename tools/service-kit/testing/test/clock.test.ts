/** What `timeScale` shortens in a Worker: the wait for a dependency that is silent on purpose, never that for a slow one. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { blackhole, delay, reply, trickle, type Action } from '../src/actions.ts';
import { BindingMocks } from '../src/binding-mock.ts';
import { HttpFake, type RawReply } from '../src/http-fake.ts';
import { expectCall, Mocks } from '../src/mock.ts';
import { SelfHostedWorker } from '../src/self-hosted.ts';
import { WorkerService, type WorkerProgram } from '../src/worker.ts';

const FILES = 'https://files.example.com';
/** Waits for R2, for a host on the internet or for another Worker, with a limit of `?limit=` milliseconds. */
const WORKER = `
async function within(limit, call) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('late')), limit); });
  try { return await Promise.race([call, late]); } finally { clearTimeout(timer); }
}
var worker_default = {
  async fetch(request, env) {
    const { pathname, searchParams } = new URL(request.url);
    const limit = Number(searchParams.get('limit'));
    try {
      if (pathname === '/binding') await within(limit, env.FILES.head('a'));
      else {
        const asked = pathname === '/worker' ? env.NEXT : globalThis;
        await (await asked.fetch('${FILES}/a', { signal: AbortSignal.timeout(limit) })).text();
      }
      return new Response('answered');
    } catch (error) {
      return new Response(error.name === 'TimeoutError' ? 'late' : error.message);
    }
  }
};
export {
  worker_default as default
};
`;
const OPTIONS = {
  compatibilityDate: '2026-06-01',
  compatibilityFlags: [],
  bindings: {},
  d1Databases: {},
  r2Buckets: { FILES: { id: 'files' } },
  kvNamespaces: {},
  ratelimits: {},
  durableObjects: {},
  serviceBindings: { NEXT: { name: 'next' } },
  selfHosted: {
    name: 'clock',
    compatibility_date: '2026-06-01',
    vars: {},
    r2_buckets: [{ binding: 'FILES', bucket_name: 'files' }],
  },
};
/** Longer than a test may take, and at SCALE a second. */
const LIMIT_MS = 100_000;
const SCALE = 0.0001;

describe.each([
  ['Cloudflare', WorkerService],
  ['workerd by itself', SelfHostedWorker],
])('the shortened time of a Worker on %s', { concurrent: false }, (_where, Runner) => {
  let home: string;
  let mocks: Mocks;
  let host: HttpFake;
  let bindings: BindingMocks;
  let service: WorkerProgram;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'clock-'));
    await writeFile(join(home, 'index.js'), WORKER);
    await writeFile(join(home, 'options.json'), JSON.stringify(OPTIONS));
    mocks = new Mocks();
    const parts = { mocks, crash: () => Promise.resolve() };
    host = new HttpFake('files', parts);
    await host.listen();
    bindings = new BindingMocks({ FILES: 'r2', NEXT: 'service' }, new Map(), parts);
    service = new Runner({
      launch: { name: 'clock', options: join(home, 'options.json'), bundle: home, migrations: {}, vars: {} },
      mocks: bindings,
      origins: {},
      standIns: new Map(),
      hosts: new Map([[FILES, host.origin]]),
    });
    await service.start({ timeScale: SCALE });
  });
  afterEach(async () => {
    bindings.close();
    await service.dispose();
    await host.close();
    await rm(home, { recursive: true });
  });

  /** What the Worker says after a call that ends as `action` says, and how long it took. */
  async function asks(where: 'binding' | 'worker' | 'host', action: Action<unknown, never>, limit = LIMIT_MS) {
    if (where === 'host') expectCall(host.route('GET', '/a')).willOnce(action as Action<unknown, RawReply>);
    else expectCall(bindings.get(where === 'binding' ? 'FILES' : 'NEXT')).willOnce(action);
    const at = performance.now();
    const said = await (await service.fetch(`/${where}?limit=${String(limit)}`, {})).text();
    mocks.verify();
    return { said, ms: performance.now() - at };
  }
  /** An answer that is on its way, on a machine that is busy. */
  const slowly = (ms: number) => reply(() => sleep(ms, {} as never));

  for (const where of ['binding', 'host'] as const) {
    it(`gives up on a silent ${where} early`, async () => {
      const { said, ms } = await asks(where, blackhole());
      expect(said).toBe('late');
      expect(ms).toBeGreaterThan(990);
      expect(ms).toBeLessThan(LIMIT_MS / 5);
    });

    it(`gives up on a ${where} that is slow on purpose`, async () => {
      expect((await asks(where, delay(LIMIT_MS, reply({} as never)))).said).toBe('late');
    });

    it(`waits for a ${where} that will answer, however busy the machine is`, async () => {
      const { said, ms } = await asks(where, slowly(2500));
      expect(said).toBe('answered');
      expect(ms).toBeGreaterThan(2400);
    });

    it(`waits for no ${where} longer than in production`, async () => {
      const { said, ms } = await asks(where, slowly(6000), 1500);
      expect(said).toBe('late');
      expect(ms).toBeGreaterThan(1400);
      expect(ms).toBeLessThan(5900);
    });
  }

  for (const where of ['worker', 'host'] as const)
    it(`gives up on a ${where} whose answer trickles in, and the test hears of it`, async () => {
      const { said, ms } = await asks(where, trickle());
      expect(said).toBe('late');
      expect(ms).toBeLessThan(LIMIT_MS / 5);
      const asked = where === 'host' ? host.route('GET', '/a') : bindings.get('NEXT');
      expect(await asked.abandoned()).toBeGreaterThan(900);
    });

  it('gives up on a silent call while another one is answered', async () => {
    expectCall(host.route('GET', '/a')).willOnce(slowly(2500) as Action<unknown, RawReply>);
    const slow = service.fetch(`/host?limit=${String(LIMIT_MS)}`, {});
    expect((await asks('binding', blackhole())).said).toBe('late');
    expect(await (await slow).text()).toBe('answered');
  });
});
