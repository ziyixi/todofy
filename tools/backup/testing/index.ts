/**
 * The ready fault tests of an app's daily backup (@ziyixi/backup-kit) and its second copy, over days of the Worker's own
 * clock. An app with the plugin `backup` passes them as they are. Home's status arms the Alarm, so nothing else is asked
 * of the app; Home itself, which nobody asks, names its own (`asked`). An app without a second copy says `copies: null`:
 * the tests of the copy are left out.
 *
 *   import { backupFaults } from '@ziyixi/service-test/backup';
 *   backupFaults();
 */
import { RpcStatusError } from '@ziyixi/proto/http-client';
import {
  blackhole,
  crash,
  expect,
  expectCall,
  fail,
  serviceTest,
  waitFor,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

const MINUTE = 60_000;
/** The next daily backup is less than two days away, whatever the time of day it is due. */
const NEXT_BACKUP = 47 * 60 * MINUTE;
const DAY = 24 * 60 * MINUTE;
const DONE = /\{"backup":\{"done":/u;
const STEP_FAILED = /\{"backup":\{"error":.*"step":"finish"/u;
const NO_BACKUP = /\{"restore":\{"not_started":"backup_not_found"\}\}/u;

/** A new store must finish looking for its backup before a fault test can write its first row.
 * A read of a nonexistent operation answers unavailable during restore and not_found only when ready.
 */
export async function emptyStore(service: RunningService): Promise<void> {
  await service.call({ entrypoint: 'Ops' }, 'status');
  const read = async () => {
    await service.advanceClock(1000);
    await expect(service.call({ entrypoint: 'Ops' }, 'getOpRun', 'op-2026-10-02-0000dead')).rejects.toThrow(
      /not_found/u,
    );
  };
  await waitFor(read, { timeout: 10_000 });
}

/**
 * Passes the hour in which a new store waits for Storage to say whether it holds a copy. Every store refuses its app in
 * that hour; what an app refuses after it is the app's own wait for a Storage that has no Dropbox yet (`expecting`).
 */
export async function pastFirstHour(service: RunningService): Promise<void> {
  await service.call({ entrypoint: 'Ops' }, 'status');
  const settled = async () => {
    await service.advanceClock(10 * MINUTE);
    expect(service.output).toMatch(NO_BACKUP);
  };
  await waitFor(settled, { timeout: 10_000 });
}

/**
 * Makes the first write of an app whose new store refuses its calls while it looks for a backup (`RESTORE_RUNNING`): again
 * every ten minutes of the store's clock, until a little after the hour it waits for a silent Storage. After that only the
 * machine's time goes on, for a look that was still at work when the write came.
 */
export async function firstWrite(service: RunningService, write: () => Promise<unknown>): Promise<void> {
  const refused = async (): Promise<boolean> => {
    try {
      await write();
      return false;
    } catch (error) {
      if (!(error instanceof RpcStatusError) || error.status.reason !== 'RESTORE_RUNNING') throw error;
      return true;
    }
  };
  for (let waited = 0; waited < 70; waited += 10) {
    if (!(await refused())) return;
    await service.advanceClock(10 * MINUTE);
  }
  const taken = async () => {
    expect(await refused()).toBe(false);
  };
  await waitFor(taken, { timeout: 10_000 });
}

export interface BackupFaults {
  /** The app's own bucket. */
  readonly bucket?: string;
  /** Its binding to Storage's BackupObjects. */
  readonly copies?: string | null;
  /** Default answers of what else the app's Alarm asks while the days pass. */
  readonly others?: (test: ServiceTestContext) => void;
  /** Gives the app its first rows, when its store starts empty: there is nothing to back up before. */
  readonly fill?: (service: RunningService) => Promise<unknown>;
  /** A store that must find out whether a backup exists before accepting its first row. */
  readonly ready?: (service: RunningService) => Promise<void>;
  /** What sets a missing Alarm: the status, which Home asks for every few minutes, unless the app says otherwise. */
  readonly asked?: (service: RunningService) => Promise<unknown>;
}

/** The tests every app with a daily backup passes: whatever fails, there is a complete backup every day. */
export function backupFaults({
  bucket = 'BACKUPS',
  copies = 'BACKUP_COPIES',
  others = () => undefined,
  fill,
  ready,
  asked = (service) => service.call({ entrypoint: 'Ops' }, 'status'),
}: BackupFaults = {}): void {
  /** Until the first backup is due: at once, or at the daily start after the first rows came. */
  const firstBackup = async (service: RunningService): Promise<void> => {
    await asked(service);
    if (fill === undefined) return;
    await fill(service);
    await service.advanceClock(DAY);
  };

  /** The usual answers of what the app's Alarm asks. */
  const answers = (test: ServiceTestContext): void => {
    others(test);
    if (copies !== null) fakeBackupCopies(test.binding(copies));
  };

  serviceTest('backs up, then again every day', async (test) => {
    answers(test);
    const service = await test.start();
    await ready?.(service);
    await firstBackup(service);
    await service.logged(DONE);
    await service.advanceClock(NEXT_BACKUP);
    await service.logged(DONE, 2);
  });

  serviceTest('finishes the backup when R2 fails on the way, and then does not answer', async (test) => {
    const { binding, start } = test;
    answers(test);
    expectCall(binding(bucket), { method: 'put', key: /manifest\.json$/ })
      .willOnce(fail())
      .willOnce(blackhole());
    const service = await start({ timeScale: 0.005 });
    await ready?.(service);
    await firstBackup(service);
    await service.logged(STEP_FAILED);
    await service.advanceClock(MINUTE);
    await service.logged(STEP_FAILED, 2);
    await service.advanceClock(MINUTE);
    await service.logged(DONE);
    // It is given up only when the clock passes the app's daily time while it is at work, because the test started just
    // before that time or the first backup began before `firstBackup` let its day go by. The new day's backup then takes
    // its place, and is the one that finishes.
    expect(service.output.replaceAll('"failed":"job_too_late"', '')).not.toContain('"failed"');
  });

  if (copies === null) return;

  serviceTest('backs up the next day although Storage never answers about the second copy', async (test) => {
    others(test);
    const peer = test.binding(copies);
    if (ready) fakeBackupCopies(peer);
    else expectCall(peer).willRepeatedly(blackhole());
    const service = await test.start({ timeScale: 0.005 });
    await ready?.(service);
    const initial = ready ? peer.calls.length : 0;
    if (ready) expectCall(peer).willRepeatedly(blackhole());
    await firstBackup(service);
    await service.logged(DONE);
    await peer.called(initial + 1);
    await service.advanceClock(NEXT_BACKUP);
    await service.logged(DONE, 2);
  });

  serviceTest('goes on with the second copy after a crash that lost Storage’s answer', async (test) => {
    const { binding, start } = test;
    others(test);
    const { objects, accept } = fakeBackupCopies(binding(copies));
    expectCall(binding(copies), { method: 'create' }).willOnce(crash({ after: accept }));
    const service = await start();
    await ready?.(service);
    await firstBackup(service);
    await service.crashed();
    await service.restart();
    await asked(service);
    await service.logged(/copied/u);
    expect([...objects.keys()].at(-1)).toMatch(/manifest\.json$/u);
  });
}
