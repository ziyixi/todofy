import worker, { Inference, RouterEngine, Ops } from '../../src/index.ts';
import { backupStep, newBackup, DRILL_PASS_INTERVAL_MS, type BackupCursor, type DrillState } from '../../src/backup.ts';
import type { Env } from '../../src/types.ts';

export { Inference, RouterEngine, Ops };

type TestableRouterEngine = RouterEngine & {
  setTestBackupTime(time: number): Promise<void>;
  setTestDailyCursor(started: number, stepped: number): Promise<void>;
  setTestDrillDue(): Promise<void>;
};
(RouterEngine.prototype as TestableRouterEngine).setTestBackupTime = async function (this: RouterEngine, time: number) {
  const ctx = (this as unknown as { ctx: DurableObjectState }).ctx;
  await ctx.storage.delete('backup');
  await ctx.storage.put('last-backup', { time, requests: 0, bodies: 0, body_bytes: 0 });
};
// A daily job as the cron left it and its Alarm last advanced it, without arming the Alarm.
(RouterEngine.prototype as TestableRouterEngine).setTestDailyCursor = async function (
  this: RouterEngine,
  started: number,
  stepped: number,
) {
  const ctx = (this as unknown as { ctx: DurableObjectState }).ctx;
  await ctx.storage.put('backup', { ...newBackup(started), stepped_ms: stepped });
};

// The last drill ended a month ago, so the next Alarm (armed now) runs the next one.
(RouterEngine.prototype as TestableRouterEngine).setTestDrillDue = async function (this: RouterEngine) {
  const ctx = (this as unknown as { ctx: DurableObjectState }).ctx;
  const state = await ctx.storage.get<DrillState>('restore-drill');
  if (!state?.last) throw new Error('synthetic_drill_not_ended');
  await ctx.storage.put('restore-drill', {
    ...state,
    last: { ...state.last, ended_ms: state.last.ended_ms - DRILL_PASS_INTERVAL_MS },
  });
  await ctx.storage.setAlarm(Date.now());
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    if (pathname === '/__test/backup-step') {
      return Response.json(await backupStep(env, await request.json<BackupCursor>()));
    }
    if (pathname === '/__test/set-backup-time') {
      const { time } = await request.json<{ time: number }>();
      const engine = env.ENGINE.get(env.ENGINE.idFromName('router-v1')) as DurableObjectStub<TestableRouterEngine>;
      await engine.setTestBackupTime(time);
      return new Response(null, { status: 204 });
    }
    if (pathname === '/__test/set-daily-cursor') {
      const { started, stepped } = await request.json<{ started: number; stepped: number }>();
      const engine = env.ENGINE.get(env.ENGINE.idFromName('router-v1')) as DurableObjectStub<TestableRouterEngine>;
      await engine.setTestDailyCursor(started, stepped);
      return new Response(null, { status: 204 });
    }
    if (pathname === '/__test/drill-due') {
      const engine = env.ENGINE.get(env.ENGINE.idFromName('router-v1')) as DurableObjectStub<TestableRouterEngine>;
      await engine.setTestDrillDue();
      return new Response(null, { status: 204 });
    }
    if (pathname === '/__test/advance-clock') {
      const { ms } = await request.json<{ ms: number }>();
      const now = Date.now.bind(Date);
      Date.now = () => now() + ms;
      return new Response(null, { status: 204 });
    }
    if (pathname === '/__test/cleanup') {
      await worker.scheduled({} as ScheduledController, env);
      return new Response(null, { status: 204 });
    }
    return worker.fetch(request, env);
  },
};
