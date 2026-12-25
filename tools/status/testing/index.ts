/**
 * The ready fault tests of an app's status (contracts/ops-v1), asked as Home asks it: through the entrypoint `Ops`, with
 * Home's patience. An app with the plugin `status` passes them as they are.
 *
 *   import { statusFaults } from '@ziyixi/service-test/status';
 *   statusFaults('links', ['DB', 'BACKUPS']);
 */
import { Health, OpsService, type OpsStatus } from '@ziyixi/proto/ops/v1/ops_pb';
import {
  blackhole,
  expect,
  expectCall,
  fail,
  serviceTest,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';

/** Home waits 10 s for a status (dashboard/worker/src/ops-client.ts), here as short as `timeScale` makes such a limit. */
const TIME_SCALE = 0.02;
const HOME_WAITS_MS = 1000 + 9000 * TIME_SCALE;
/** What starting the first request costs on a slow machine, on top. */
const SLACK_MS = 1000;

/** The app's status, checked against the contract as Home reads it. */
export function status(service: RunningService): Promise<OpsStatus> {
  return service.client(OpsService, { entrypoint: 'Ops' }).status({});
}

/** The errors the app reports. */
export async function reported(service: RunningService): Promise<string[]> {
  return (await status(service)).signals.map(({ code }) => code).sort();
}

/** Why the app says it reports `code`: its codes, the most frequent first (ops-kit `causeMetrics`). */
export async function causes(service: RunningService, code: string): Promise<string[]> {
  const metrics = (await status(service)).signals.find((signal) => signal.code === code)?.metrics ?? {};
  return Object.keys(metrics).flatMap((name) => (name.startsWith('cause_') ? [name.slice('cause_'.length)] : []));
}

/**
 * The tests every app with a status passes. `reads` names the bindings the status reads: while one of them fails or is
 * silent, the status says so instead of failing or being late itself. `others` answers what else the app asks once it
 * runs.
 */
export function statusFaults(
  app: string,
  reads: readonly string[],
  others: (test: ServiceTestContext) => void = () => undefined,
  ready?: (service: RunningService) => Promise<void>,
): void {
  serviceTest('tells Home how it is, and refuses a guard it does not understand', async (test) => {
    others(test);
    const service = await test.start();
    expect(await status(service)).toMatchObject({ version: 'ops-v1', app });
    await ready?.(service);
    expect((await status(service)).health).not.toBe(Health.DOWN);
    await expect(service.call({ entrypoint: 'Ops' }, 'setGuard', { level: 'nonsense' })).rejects.toThrow(
      /invalid_input/u,
    );
  });

  for (const name of reads) {
    serviceTest(`tells Home that something is wrong while ${name} fails or is silent`, async (test) => {
      others(test);
      const { binding, start } = test;
      expectCall(binding(name)).willRepeatedly(fail());
      const service = await start({ timeScale: TIME_SCALE });
      const failing = await status(service);
      expect(failing.health).not.toBe(Health.OK);
      expect(failing.signals).not.toEqual([]);
      expectCall(binding(name)).willRepeatedly(blackhole());
      const late = new Promise((resolve) => setTimeout(resolve, HOME_WAITS_MS + SLACK_MS, 'late'));
      expect(await Promise.race([status(service), late])).toMatchObject({ app, health: failing.health });
    });
  }
}

const HOUR = 3_600_000;
const inAnHour = (): string => new Date(Date.now() + HOUR).toISOString();

/** An app with a guard says that it does less for as long as Home asked for it. */
export function guardFaults(
  others: (test: ServiceTestContext) => void = () => undefined,
  ready?: (service: RunningService) => Promise<void>,
): void {
  serviceTest('tells Home that it does less, until the time Home named', async (test) => {
    others(test);
    const service = await test.start();
    await ready?.(service);
    const shed = { level: 'shed', reason: 'synthetic', until: inAnHour() };
    await service.call({ entrypoint: 'Ops' }, 'setGuard', shed);
    expect(await reported(service)).toContain('guard_shed');
    await service.advanceClock(HOUR + 1000);
    expect(await reported(service)).not.toContain('guard_shed');
  });
}

/** An app whose operation `op` pauses some of its work says so for as long as the pause lasts. */
export function pauseFaults(
  op: string,
  others: (test: ServiceTestContext) => void = () => undefined,
  ready?: (service: RunningService) => Promise<void>,
): void {
  serviceTest('tells Home that some of its work is paused, until the pause ends', async (test) => {
    others(test);
    const service = await test.start();
    await ready?.(service);
    const run = {
      run_id: 'op-2026-12-24-0000aaaa',
      op,
      target: null,
      until: inAnHour(),
      reason: 'synthetic',
      via: 'owner_home',
    };
    expect(await service.call({ entrypoint: 'Ops' }, 'runOp', run)).toMatchObject({ state: 'succeeded' });
    expect(await reported(service)).toContain('op_paused');
    await service.advanceClock(HOUR + 1000);
    expect(await reported(service)).not.toContain('op_paused');
  });
}
