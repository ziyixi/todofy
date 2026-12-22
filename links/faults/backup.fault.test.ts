/** The daily backup and its second copy while R2, Storage or the machine fails, over days of the Worker's own clock. */
import { blackhole, crash, expect, expectCall, fail, serviceTest, type RunningService } from '@ziyixi/service-test';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

const MINUTES = 60_000;
const DAY = 24 * 60 * MINUTES;
const BACKUP = { binding: 'BACKUP_ALARM', object: 'backup-v1' };
const step = (name: string): RegExp => new RegExp(`"step":"${name}"`, 'u');

/** Runs the Alarm that is due after `ms` and waits for the step it logs. */
async function next(service: RunningService, ms: number, name: string, count = 1): Promise<void> {
  await service.advanceClock(ms);
  await service.logged(step(name), count);
}

/** The first backup, from arming the Alarm to its manifest. */
async function firstBackup(service: RunningService): Promise<void> {
  await service.call(BACKUP, 'arm', true);
  await service.logged(step('plan'));
  await next(service, 5 * MINUTES, 'export');
  await next(service, 5 * MINUTES, 'finish');
}

serviceTest('backs up every day', async ({ binding, start }) => {
  fakeBackupCopies(binding('BACKUP_COPIES'));
  const service = await start();
  await firstBackup(service);
  await next(service, DAY, 'plan', 2);
  await next(service, 5 * MINUTES, 'export', 2);
  await next(service, 5 * MINUTES, 'finish', 2);
});

serviceTest(
  'backs up the next day although Storage never answered about the second copy',
  async ({ binding, start }) => {
    expectCall(binding('BACKUP_COPIES')).willRepeatedly(blackhole());
    const service = await start({ timeScale: 0.005 });
    await service.call(BACKUP, 'arm', true);
    await service.logged(step('plan'));
    await next(service, 5 * MINUTES, 'export');
    await service.advanceClock(5 * MINUTES);
    await binding('BACKUP_COPIES').called();
    await next(service, DAY, 'plan', 2);
  },
);

serviceTest('finishes the backup when R2 fails twice on the way', async ({ binding, start }) => {
  fakeBackupCopies(binding('BACKUP_COPIES'));
  const service = await start();
  await service.call(BACKUP, 'arm', true);
  await service.logged(step('plan'));
  expectCall(binding('BACKUPS'), { method: 'put', key: /manifest\.json$/ })
    .willOnce(fail())
    .willOnce(fail());
  await next(service, 5 * MINUTES, 'export');
  await next(service, 5 * MINUTES, 'finish', 1);
  await next(service, 5 * MINUTES, 'finish', 2);
  await next(service, 5 * MINUTES, 'finish', 3);
  expect(service.output).not.toContain('"failed"');
});

serviceTest('goes on with the second copy after a crash that lost Storage’s answer', async ({ binding, start }) => {
  const { objects, accept } = fakeBackupCopies(binding('BACKUP_COPIES'));
  expectCall(binding('BACKUP_COPIES'), { method: 'create' }).willOnce(crash({ after: accept }));
  const service = await start();
  await service.call(BACKUP, 'arm', true);
  await service.logged(step('plan'));
  await next(service, 5 * MINUTES, 'export');
  await service.advanceClock(5 * MINUTES);
  await service.crashed();
  await service.restart();
  await service.call(BACKUP, 'arm', true);
  await service.logged(/copied/);
  expect([...objects.keys()].at(-1)).toMatch(/manifest\.json$/);
});
