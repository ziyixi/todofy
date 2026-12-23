/**
 * TaskJobs, Tasks' scheduled work: a SQLite Durable Object (binding JOBS, one object `jobs-v1`) that arms its own
 * Alarm; there is no cron. Each wake runs the jobs that are due (schedule.ts), then the reminders, then the step of the
 * backup that is due, and sleeps until the next one: a second later while a backup runs. The GTD day is decided from D1;
 * the object keeps only what it can lose. Home's Ops.status() calls status(), which arms the Alarm when none is set or
 * brings it forward to a backup step due sooner, so a lost Alarm comes back at the next tick and a newly bound bucket
 * gets its first backup then.
 *
 * The backup (@ziyixi/backup-kit `d1StoreHost`; ../../docs/backup.md) is the daily job over backup.ts's tables, its second
 * copy into Dropbox, the check of the newest one, the operations of ops.catalog.v1 that start them (op-runs.ts), and the
 * restore of an empty database. Until that is over nothing here writes to D1, and gate.ts refuses the API. Its state and
 * the run ledger are this object's, not D1's: no backup holds them and a restore leaves them alone.
 *
 * Reminders (reminders.ts) are this object's too: the VAPID key pair, the devices and their progress.
 * Each wake runs them after the jobs; a wake that pushed leaves the backup's step to the next wake, a second later. Task
 * mutations call remindersChanged(), which wakes the object at once when a device listens, so an edited time is read
 * again.
 *
 * So is the Mac app's last report of its version (mac-app.ts, key `mac_app`), with the update feed's newest release,
 * which a report reads at most hourly; the status reports an app that keeps running behind it.
 */
import { DurableObject } from 'cloudflare:workers';
import { d1StoreHost, type D1StoreHost } from '@ziyixi/backup-kit/d1-store';
import type { StoreReport } from '@ziyixi/backup-kit/store';
import type { OpRunOutcome } from '@ziyixi/ops-kit';
import { TASKS_BACKUP, TASKS_RESTORE } from './backup.ts';
import {
  changeSettings,
  deleteDevice,
  deviceView,
  moveSettings,
  readDevices,
  readSettings,
  remindersChanged,
  runReminders,
  saveDevice,
  testDevice,
  vapidKeys,
  type DeviceRecord,
  type DeviceView,
  type ReminderValues,
} from './reminders.ts';
import { withLimits } from './dependencies.ts';
import type { Env } from './env.ts';
import { feedDue, readFeed, recordReport, type MacAppReport, type MacAppState } from './mac-app.ts';
import { OPERATION_TABLE } from './op-runs.ts';
import { RETRY_MS, runJobs } from './schedule.ts';

const MAC_APP_KEY = 'mac_app';
export interface JobsStatus {
  /** When the object first ran (ms). */
  since: number;
  /** The backup, its second copy and its last check, and whether an empty database waits for its backup. */
  report: StoreReport;
  /** The Mac app's last report and the update feed's newest release (mac-app.ts); null before a report. */
  mac_app: MacAppState | null;
}
export class TaskJobs extends DurableObject<Env> {
  private readonly backup: D1StoreHost;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, withLimits(env));
    this.backup = d1StoreHost(ctx.storage, {
      db: this.env.DB,
      backup: TASKS_BACKUP,
      restore: TASKS_RESTORE,
      bucket: this.env.BACKUPS,
      copies: this.env.BACKUP_COPIES,
      operations: OPERATION_TABLE,
    });
  }

  /** ops.catalog.v1 runOp(input): the ledger records or answers the run; a started one arms the Alarm at once. */
  async runOp(input: unknown): Promise<OpRunOutcome> {
    await this.serves().catch(() => false);
    const run = this.backup.runOp(input, Date.now());
    if ('ok' in run && run.ok.finished_at === null) await this.wake();
    return run;
  }

  /** ops.catalog.v1 getOpRun(runId): not_found when this object has no such run. */
  getOpRun(runId: string): OpRunOutcome {
    return this.backup.getOpRun(runId, Date.now());
  }

  /** Whether D1 may be read and written: not before an empty database has its backup back (gate.ts). */
  async serves(): Promise<boolean> {
    const open = await this.backup.serves(Date.now());
    if (!open) await this.armBackup();
    return open;
  }

  /** Arms the Alarm when none is set or a step of the backup is due sooner. */
  private async armBackup(): Promise<void> {
    const now = Date.now();
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null) await this.ctx.storage.setAlarm(now);
    else {
      const due = this.backup.due(now);
      if (due < alarm) await this.ctx.storage.setAlarm(Math.max(due, now));
    }
  }

  /** Home's tick calls it through Ops.status(), so a lost Alarm comes back. */
  async status(): Promise<JobsStatus> {
    const now = Date.now();
    let since = await this.ctx.storage.get<number>('since');
    if (since === undefined) {
      since = now;
      await this.ctx.storage.put('since', since);
    }
    // A database that does not answer is the status's own finding (ops.ts).
    await this.backup.serves(now).catch(() => false);
    await this.armBackup();
    return {
      since,
      report: this.backup.report(now),
      mac_app: this.ctx.storage.kv.get<MacAppState>(MAC_APP_KEY) ?? null,
    };
  }

  /** Records the Mac app's report, reading the update feed first when it is due (FEED_READ_MS). */
  async reportMacApp(report: MacAppReport): Promise<MacAppState> {
    const kv = this.ctx.storage.kv;
    const previous = kv.get<MacAppState>(MAC_APP_KEY);
    const feed = feedDue(previous, Date.now()) ? await readFeed() : undefined;
    const state = recordReport(previous, report, feed, Date.now());
    kv.put(MAC_APP_KEY, state);
    return state;
  }

  /** The reminder settings and the key a device subscribes with. */
  async reminderSettings(): Promise<ReminderValues & { webPushKey: string }> {
    const kv = this.ctx.storage.kv;
    const [settings, keys] = await Promise.all([readSettings(this.env.DB, kv), vapidKeys(kv)]);
    return { ...settings, webPushKey: keys.publicKey };
  }

  /** Applies only the named fields to the stored settings. */
  async updateReminderSettings(change: Partial<ReminderValues>): Promise<ReminderValues & { webPushKey: string }> {
    await changeSettings(this.env.DB, this.ctx.storage.kv, change);
    await this.wake();
    return this.reminderSettings();
  }

  pushDevices(): DeviceView[] {
    return readDevices(this.ctx.storage.kv).map(deviceView);
  }

  /** Saves a device; null when a new one would pass MAX_DEVICES. */
  async savePushDevice(
    input: Omit<DeviceRecord, 'createTime' | 'lastPushTime' | 'lastError'>,
  ): Promise<DeviceView | null> {
    const device = saveDevice(this.ctx.storage.kv, input, Date.now());
    if (!device) return null;
    await this.wake();
    return deviceView(device);
  }

  deletePushDevice(id: string): boolean {
    return deleteDevice(this.ctx.storage.kv, id);
  }

  /** The device after one test push; null when it is unknown or its push service no longer knows it. */
  async testPushDevice(id: string): Promise<DeviceView | null> {
    const device = await testDevice(this.env, this.ctx.storage.kv, id, Date.now());
    return device ? deviceView(device) : null;
  }

  /** A task changed: the next reminder is read again, at once when a device listens. */
  async remindersChanged(): Promise<void> {
    if (remindersChanged(this.ctx.storage.kv)) await this.wake();
  }

  private async wake(): Promise<void> {
    const now = Date.now();
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > now) await this.ctx.storage.setAlarm(now);
  }

  /** Arms the wake's next Alarm, unless a call during the wake armed an earlier one (getAlarm() sees only those). */
  private async sleepUntil(time: number): Promise<void> {
    const armed = await this.ctx.storage.getAlarm();
    await this.ctx.storage.setAlarm(armed === null ? time : Math.min(armed, time));
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    if (!(await this.backup.serves(now).catch(() => false))) {
      await this.backup.step(now);
      await this.sleepUntil(this.backup.due(now));
      return;
    }
    const settled = (work: Promise<number>) => work.catch(() => now + RETRY_MS);
    const jobs = await settled(runJobs(this.env, now));
    // Reminders read their settings and a D1 batch and push at most PUSH_BUDGET times; a wake that pushed ends here.
    const reminders = await runReminders(this.env, this.ctx.storage.kv, now).catch(() => ({
      next: now + RETRY_MS,
      pushes: 0,
    }));
    if (reminders.pushes > 0) {
      await this.sleepUntil(Math.min(jobs, reminders.next, now + 1000));
      return;
    }
    // A release can leave settings but no devices. Transfer them before the first backup, retrying on the next
    // scheduled wake if D1 fails. Other jobs still get their turn.
    const backup = await settled(
      moveSettings(this.env.DB, this.ctx.storage.kv)
        .then(() => this.backup.step(now))
        .then(() => this.backup.due(now)),
    );
    await this.sleepUntil(Math.min(jobs, reminders.next, backup));
  }
}
