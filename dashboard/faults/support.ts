/** Home as every fault test here starts it: the apps it watches healthy, and its rounds run by hand. */
import {
  act,
  fail,
  onCall,
  reply,
  waitFor,
  type Action,
  type BindingCall,
  type Dependency,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

export const MINUTE = 60_000;
export const ROUND = 30 * MINUTE;
/** Its one Durable Object. */
export const HOME = { binding: 'HOME', object: 'home-v1' };

/** The dependencies whose state Home reads on every round, and the app each one answers for. */
export const apps = ({ dependencies }: ServiceTestContext): { readonly app: string; readonly binding: string }[] =>
  dependencies
    .filter(({ service }) => service === 'ops.v1.OpsService')
    .map(({ id, name }: Dependency) => ({ app: id.replaceAll('_', '-'), binding: name }));

/** A healthy app's answers: its state, nothing deferred, and no canary under way. */
export const healthy = (app: string): Action<BindingCall, unknown> =>
  act(({ method }) =>
    method === 'status'
      ? reply({
          version: 'ops-v1',
          app,
          generated_at: new Date().toISOString(),
          health: 'ok',
          modes: { maintenance: false },
          guard: { level: 'normal', reason: null, until: null, set_at: null, deferred: [] },
          signals: [],
          counters: {},
          last_backup_at: null,
          ui_url: `https://${app}.example.com/`,
          capabilities: [],
        })
      : fail('unavailable'),
  );

/** Every app healthy, the website never synced and Storage taking copies, until a test says otherwise. */
export function allHealthy(context: ServiceTestContext): void {
  for (const { app, binding } of apps(context)) onCall(context.binding(binding)).willByDefault(healthy(app));
  onCall(context.binding('WEBSITE_SYNC')).willByDefault(fail('unavailable'));
  fakeBackupCopies(context.binding('BACKUP_COPIES'));
}

/** The first scheduled tick arms recovery, even when there is nothing to pull. Access is tested separately. */
export async function ready(service: RunningService): Promise<void> {
  await service.cron('*/30 * * * *');
  await waitFor(
    async () => {
      await service.advanceClock(1000);
      await service.call(HOME, 'view', 'home', false, null);
    },
    { timeout: 10_000 },
  );
}

/** One round, as the cron trigger runs it half an hour after the one before. */
export async function round(service: RunningService): Promise<void> {
  await service.advanceClock(ROUND);
  await service.cron('*/30 * * * *');
}
