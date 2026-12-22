/**
 * An app's backup, whole, in the Durable Object that keeps its clock: the daily job (job.ts), its second copy into
 * Dropbox (@ziyixi/backup-copy), the check of the newest one (check.ts), the operations Home starts (`backup_now`,
 * `backup_verify`; @ziyixi/ops-kit's run ledger) and what the app's status says of all of it. The app names what it
 * backs up and its bindings, and calls `step` in its Alarm:
 *
 *   this.backup = backupHost(ctx.storage, {
 *     job: d1Backup(env.DB, {...}), bucket: env.BACKUPS, copies: env.BACKUP_COPIES, operations: OPERATION_TABLE,
 *   });
 *
 * One of the three takes a step at a time: the check and the copy wait while a job runs. Every state is in the object's
 * KV and the ledger in its SQLite (`op_runs`), so no D1 backup holds them. An app that keeps the runs itself (Home, whose
 * operation queue does) names no operations: there is no ledger then, and it starts and reads a check with `startCheck`,
 * `checkProgress` and `lastCheck`.
 *
 * Its own module, because it needs @ziyixi/ops-kit and the protos, and the rest of the kit neither.
 */
import {
  copyDue,
  copyFacts,
  copySignals,
  evidenceSource,
  newestOf,
  partObjects,
  runCopy,
  type BackupObjects,
  type CopyDeps,
  type CopyFacts,
} from '@ziyixi/backup-copy';
import {
  backupNowFactsRefusal,
  backupVerifyFactsRefusal,
  durableSql,
  joinParts,
  jobOpHost,
  OP_RUNS_SCHEMA,
  OpLedger,
  readOutcome,
  runOutcome,
  type OperationFacts,
  type OpHost,
  type OpRunOutcome,
} from '@ziyixi/ops-kit';
import type { Job as JobReport } from '@ziyixi/proto/common/jobs/v1/jobs_wire';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import { checkDue, checking, checkProgress, lastCheck, runCheck, startCheck, type CheckResult } from './check.ts';
import {
  BACKUP_ROOT,
  BACKUP_STALE_MS,
  backupOps,
  LATEST,
  type BackupFacts,
  type BackupJob,
  type BackupStorage,
} from './job.ts';
import { manifestParts, verifyOps } from './verify.ts';

export { checking, checkProgress, checkStarted, lastCheck, startCheck, type CheckResult } from './check.ts';

export interface BackupHostConfig {
  /** What is backed up, and when: `d1Backup` or `sqlBackup`. */
  readonly job: BackupJob;
  /** The app's own private bucket: without it nothing is backed up, checked or copied. */
  readonly bucket: R2Bucket | undefined;
  /** Storage's BackupObjects: without it there is no second copy, and the status does not name one. */
  readonly copies?: BackupObjects | undefined;
  /** The app's generated operation table: `backup_now` and `backup_verify` run when it names them; without it no ledger. */
  readonly operations?: Readonly<Record<string, OperationFacts>>;
  /** What runs the table's other operations: their runs are in the same ledger. */
  readonly hosts?: Readonly<Record<string, OpHost>>;
}

/** What a status says of the backup; null parts have nothing to say. */
export interface BackupReport {
  readonly backup: BackupFacts | null;
  readonly verify: CheckResult | null;
  readonly copy: CopyFacts | null;
  /** The scheduled job's record, when it was asked for; none without the bucket. */
  readonly job?: JobReport | undefined;
}

export interface BackupHost {
  /** When the next step is due: Infinity for none. The app sets its Alarm for it. */
  due(): number;
  /** Takes the steps due at `now`. */
  step(now: number): Promise<void>;
  /** With a time, the scheduled job's record at that time is in it: what a status asks for. */
  report(now?: number): BackupReport;
  /** ops.catalog.v1: the recorded run of the input's run_id, or a new one, refused or started; `due` is then now. */
  runOp(input: unknown, now: number): OpRunOutcome;
  /** ops.catalog.v1: where the run is, or not_found. */
  getOpRun(runId: unknown, now: number): OpRunOutcome;
}

/** The second copy's inputs now: the newest complete backup, as its manifest names its parts and files. */
export function copyDeps(storage: BackupStorage, { job, bucket, copies }: BackupHostConfig): CopyDeps {
  const objects = (manifest: string, prefix: string) =>
    partObjects(manifestParts(manifest, prefix, job.format, job.families));
  return {
    kv: storage.kv,
    copies,
    source: {
      bucket,
      ...(job.evidence ? evidenceSource(job.format) : { objects }),
      pullRoot: BACKUP_ROOT,
      pullLatest: LATEST,
    },
    newest: newestOf(job.backupStatus(storage, bucket).facts),
  };
}

export function backupHost(storage: BackupStorage, config: BackupHostConfig): BackupHost {
  const { job, bucket, operations = {} } = config;
  const facts = (): BackupFacts | null => job.backupStatus(storage, bucket).facts;

  const hosts: Record<string, OpHost> = { ...config.hosts };
  // Without the bucket a job takes no step: a run that waits for one has ended.
  const lost = () => (bucket ? 'run_lost' : 'backup_unconfigured');
  const now = operations['backup_now'];
  if (now)
    hosts['backup_now'] = jobOpHost(
      {
        facts: () => {
          const manual = job.manualFacts(storage, bucket);
          return { ...manual, active: manual.active || checking(storage) };
        },
        start: (runId, time) => {
          job.startManual(storage, runId, time);
        },
        progress: (runId) => (bucket ? job.manualProgress(storage, runId) : null),
        lost,
      },
      backupNowFactsRefusal(now.perUtcDay ?? Infinity),
    );
  const verify = operations['backup_verify'];
  if (verify)
    hosts['backup_verify'] = jobOpHost(
      {
        facts: () => {
          const { configured, lastComplete, active } = job.manualFacts(storage, bucket);
          return { configured, lastComplete, active: active || checking(storage) };
        },
        start: (runId, time) => {
          startCheck(storage, runId, time);
        },
        progress: (runId) => checkProgress(storage, runId),
        lost,
      },
      backupVerifyFactsRefusal(verify.perUtcDay ?? Infinity),
    );
  const recorded = config.operations !== undefined;
  if (recorded) for (const statement of OP_RUNS_SCHEMA) storage.sql.exec(statement);
  const ledger = new OpLedger({
    sql: durableSql(storage.sql),
    transact: (fn) => storage.transactionSync(fn),
    failureCode: 'backup_failed',
    hosts,
  });

  const copy = () => copyDeps(storage, config);
  const running = () => facts()?.status === 'running';

  return {
    due: () => Math.min(job.backupStatus(storage, bucket).due, checkDue(storage, bucket), copyDue(copy(), running())),
    async step(time) {
      const ended = (end: Parameters<OpLedger['finish']>[0]) => {
        if (recorded) ledger.finish(end, time);
      };
      await job.runBackup(storage, bucket, time, ended);
      await runCheck(storage, bucket, job, time, ended);
      await runCopy(copy(), time, running());
    },
    report: (time) => ({
      backup: facts(),
      verify: bucket ? lastCheck(storage) : null,
      copy: copyFacts(copy()),
      ...(bucket && time !== undefined ? { job: job.jobReport(storage, time) } : {}),
    }),
    runOp: (input, time) => runOutcome(() => ledger.run(input, time)),
    getOpRun: (runId, time) => readOutcome(runId, (id) => ledger.read(id, time)),
  };
}

const SEVERITY = { critical: Severity.CRITICAL, warning: Severity.WARNING };

/** What each part of the backup says, with the app's own severities: its counters and its conditions. */
export function backupParts<S>(
  { backup, verify, copy }: BackupReport,
  now: number,
  severity: { critical: S; warning: S },
) {
  return [
    backupOps(backup, now, severity),
    verifyOps(verify, severity.warning),
    copySignals(copy, now, BACKUP_STALE_MS, severity.warning),
  ] as const;
}

/** A status's part about the backup (@ziyixi/ops-kit `joinParts`): counters, signals, the last backup's time, the job. */
export function backupReport(report: BackupReport, now: number) {
  return joinParts(...backupParts(report, now, SEVERITY), { jobs: report.job ? [report.job] : [] });
}
