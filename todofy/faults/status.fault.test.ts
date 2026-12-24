/** What the core tells Home about itself: each error raised by what causes it. */
import {
  blackhole,
  expect,
  expectCall,
  onCall,
  serviceTest,
  untilUtc,
  waitFor,
  type RunningService,
} from '@ziyixi/service-test';
import { CORE, deliver, mailArrives, MINUTE, modelWell, neighbours, pass, summedUp } from './core.ts';

const HOUR = 60 * MINUTE;

interface Told {
  readonly codes: string[];
  readonly counters: Readonly<Record<string, number>>;
}

async function told(service: RunningService): Promise<Told> {
  const { ok } = (await service.call(CORE, 'ops_status')) as {
    ok: { signals: { code: string }[]; counters: Record<string, number> };
  };
  return { codes: ok.signals.map(({ code }) => code), counters: ok.counters };
}

serviceTest('says that Home made it do less, and that an operation paused it, until both end', async (context) => {
  neighbours(context);
  const service = await context.start();
  await waitFor(
    async () => {
      expect((await told(service)).codes).not.toContain('maintenance_mode');
    },
    { timeout: 20_000 },
  );
  const until = new Date(Date.now() + HOUR).toISOString();
  const shed = { level: 'shed', reason: 'synthetic', until };
  expect(await service.call(CORE, 'ops_set_guard', JSON.stringify(shed))).toHaveProperty('ok');
  const run = {
    run_id: '0b9f6c1e-6d0f-4a52-9c1e-2f4f0a6d7e12',
    op: 'pause_processing',
    target: null,
    until,
    reason: 'synthetic',
    via: 'owner_home',
  };
  expect(await service.call(CORE, 'ops_run_op', JSON.stringify(run))).toMatchObject({ ok: { state: 'succeeded' } });
  expect((await told(service)).codes).toEqual(expect.arrayContaining(['guard_shed', 'op_paused']));
  await service.advanceClock(HOUR + MINUTE);
  const { codes } = await told(service);
  expect(codes).not.toContain('guard_shed');
  expect(codes).not.toContain('op_paused');
});

serviceTest('says that mail waits because processing is switched off, and how that ends', async (context) => {
  modelWell(context);
  neighbours(context);
  const service = await context.start({ env: { PROCESSING_PAUSED: 'true' } });
  await mailArrives(service);
  await service.advanceClock(2 * HOUR);
  expect((await told(service)).codes).toEqual(expect.arrayContaining(['due_backlog', 'processing_paused']));
  await service.restart({});
  await pass(service, undefined, MINUTE);
  await summedUp(service);
  const { codes } = await told(service);
  expect(codes).not.toContain('due_backlog');
  expect(codes).not.toContain('processing_paused');
});

serviceTest("says how much of the day's tokens is used", async (context) => {
  modelWell(context);
  neighbours(context);
  const service = await context.start();
  await mailArrives(service);
  await summedUp(service);
  const { codes, counters } = await told(service);
  expect(codes).not.toContain('gemini_budget_80');
  const used = counters['gemini_used_tokens'] ?? 0;
  expect(used).toBeGreaterThan(0);
  const budget = (part: number) => ({ GEMINI_DAILY_TOKEN_BUDGET: String(Math.round(used / part)) });
  await service.restart({ env: budget(0.85) });
  expect((await told(service)).codes).toContain('gemini_budget_80');
  await service.restart({ env: budget(0.97) });
  expect((await told(service)).codes).toContain('gemini_budget_95');
});

serviceTest('says that a backup is running while it is', async (context) => {
  modelWell(context);
  neighbours(context);
  const service = await context.start();
  await service.advanceClock(untilUtc('09:00'));
  expect(await deliver(service)).toBe(204);
  await summedUp(service);
  expect((await told(service)).codes).not.toContain('backup_active');
  onCall(context.binding('BACKUPS')).willByDefault(blackhole());
  await service.advanceClock(65 * MINUTE);
  expectCall(context.binding('BACKUPS')).willRepeatedly(blackhole());
  // It waits for the bucket until the test ends the service.
  void pass(service, undefined, MINUTE).catch(() => undefined);
  await waitFor(
    async () => {
      expect((await told(service)).codes).toContain('backup_active');
    },
    { timeout: 10_000 },
  );
});
