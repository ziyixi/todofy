/**
 * The ready fault tests of an app's daily backup (@ziyixi/backup-kit) and its second copy, over days of the Worker's own
 * clock. An app with the plugin `backup` passes them as they are. Home's status arms the Alarm, so nothing else is asked
 * of the app.
 *
 *   import { backupFaults } from '@ziyixi/service-test/backup';
 *   backupFaults();
 */
import { blackhole, crash, expect, expectCall, fail, serviceTest, type RunningService } from '@ziyixi/service-test';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const DONE = /\{"backup":\{"done":/u;
const STEP_FAILED = /\{"backup":\{"error":.*"step":"finish"/u;

export interface BackupFaults {
  /** The app's own bucket. */
  readonly bucket?: string;
  /** Its binding to Storage's BackupObjects. */
  readonly copies?: string;
}

/** What Home does every few minutes: it asks for the status, which sets a missing Alarm. */
const asked = (service: RunningService): Promise<unknown> => service.call({ entrypoint: 'Ops' }, 'status');

/** The tests every app with a daily backup passes: whatever fails, there is a complete backup every day. */
export function backupFaults({ bucket = 'BACKUPS', copies = 'BACKUP_COPIES' }: BackupFaults = {}): void {
  serviceTest('backs up at once, then every day', async ({ binding, start }) => {
    fakeBackupCopies(binding(copies));
    const service = await start();
    await asked(service);
    await service.logged(DONE);
    await service.advanceClock(DAY);
    await service.logged(DONE, 2);
  });

  serviceTest('backs up the next day although Storage never answers about the second copy', async (test) => {
    expectCall(test.binding(copies)).willRepeatedly(blackhole());
    const service = await test.start({ timeScale: 0.005 });
    await asked(service);
    await service.logged(DONE);
    await test.binding(copies).called();
    await service.advanceClock(DAY);
    await service.logged(DONE, 2);
  });

  serviceTest('finishes the backup when R2 fails twice on the way', async ({ binding, start }) => {
    fakeBackupCopies(binding(copies));
    expectCall(binding(bucket), { method: 'put', key: /manifest\.json$/ })
      .willOnce(fail())
      .willOnce(fail());
    const service = await start();
    await asked(service);
    await service.logged(STEP_FAILED);
    await service.advanceClock(MINUTE);
    await service.logged(STEP_FAILED, 2);
    await service.advanceClock(MINUTE);
    await service.logged(DONE);
    expect(service.output).not.toContain('"failed"');
  });

  serviceTest('goes on with the second copy after a crash that lost Storage’s answer', async ({ binding, start }) => {
    const { objects, accept } = fakeBackupCopies(binding(copies));
    expectCall(binding(copies), { method: 'create' }).willOnce(crash({ after: accept }));
    const service = await start();
    await asked(service);
    await service.crashed();
    await service.restart();
    await asked(service);
    await service.logged(/copied/u);
    expect([...objects.keys()].at(-1)).toMatch(/manifest\.json$/u);
  });
}
