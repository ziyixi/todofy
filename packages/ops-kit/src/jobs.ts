/**
 * An operation a job carries on (backup_now, backup_verify) as one OpHost of the ledger: the host adapter the apps whose
 * backup_now queues or starts the daily backup's own job share (Mailsort, Watch, Personal MCP). The app keeps what is
 * its own: what its facts read (which bucket, what makes its store empty, when a job is active), how it starts the job,
 * where the job's progress lives and why a run without a job ended; this adapter asks them in the ledger's order.
 */
import type { OpHost } from './ledger.ts';
import { backupNowRefusal } from './operations.ts';
import type { RunOpInput } from './wire.ts';

/** What backup_now decides by, read at the moment of the decision (the app's backup `manualFacts`). */
export interface BackupNowFacts {
  /** The BACKUPS bucket is bound: the deployment's only backup switch. */
  readonly configured: boolean;
  /** The store holds nothing a backup keeps (a new object waiting for its setup or restore): no job backs it up. */
  readonly empty: boolean;
  /** A job runs, a manual one waits for its first step, or the scheduled one is due. */
  readonly active: boolean;
  /** When the last complete backup finished (ms), or null. */
  readonly lastComplete: number | null;
}

/** Why an operation may not start now (a refusal code), or null, from the facts its host read for this decision. */
export type FactsRefusal<Facts> = (
  input: Pick<RunOpInput, 'target' | 'until'>,
  facts: Facts,
  startedToday: number,
  now: number,
) => string | null;

/**
 * backup_now's refusal over BackupNowFacts with the operation's daily cap (its `perUtcDay`), in the order every app
 * answers: `invalid_argument`, `backup_unconfigured` without the bucket, `store_empty`, `daily_cap`, `busy`,
 * `recent_backup`; or null. `startedToday` counts this UTC day's runs of it that were not refused.
 */
export function backupNowFactsRefusal(perUtcDay: number): FactsRefusal<BackupNowFacts> {
  return (input, facts, startedToday, now) =>
    backupNowRefusal(
      input,
      {
        blocked: !facts.configured ? 'backup_unconfigured' : facts.empty ? 'store_empty' : null,
        startedToday,
        perUtcDay,
        active: facts.active,
        lastComplete: facts.lastComplete,
      },
      now,
    );
}

/** What backup_verify decides by, read at the moment of the decision. */
export interface BackupVerifyFacts {
  /** The BACKUPS bucket is bound. */
  readonly configured: boolean;
  /** When the last complete backup finished (ms), or null: nothing to check. */
  readonly lastComplete: number | null;
  /** A backup job or a verification runs. */
  readonly active: boolean;
}

/**
 * backup_verify's refusal over BackupVerifyFacts with the operation's daily cap, in the order every app answers:
 * `invalid_argument`, `backup_unconfigured`, `backup_missing` before the first complete backup, `daily_cap`, `busy`; or
 * null.
 */
export function backupVerifyFactsRefusal(perUtcDay: number): FactsRefusal<BackupVerifyFacts> {
  return (input, facts, startedToday) => {
    if (input.target !== undefined || input.until !== undefined) return 'invalid_argument';
    if (!facts.configured) return 'backup_unconfigured';
    if (facts.lastComplete === null) return 'backup_missing';
    if (startedToday >= perUtcDay) return 'daily_cap';
    return facts.active ? 'busy' : null;
  };
}

/** The app's side of an operation a job carries on. */
export interface JobHost<Facts> {
  /** What the operation's refusal reads, at the moment of the decision. */
  facts(now: number): Facts;
  /** Queues or starts the run's job, inside the ledger's transaction once every check passed. */
  start(runId: string, now: number): void;
  /** The run's job while it waits or runs; null once it is neither. */
  progress(runId: string): 'queued' | 'running' | null;
  /** Why a run without a recorded end and without a job ended; `run_lost` without it. */
  lost?(): string;
}

/**
 * The ledger's OpHost of such an operation: its refusal over the facts the host reads now; a start that hands the run
 * to the job (nothing done at once, so the run reads `queued` or `running` while the job has it); and a run whose job is
 * gone without its end recorded (a restore of the backup this run was making, a binding that went away, a bug) read as
 * `failed` with the host's `lost` code.
 */
export function jobOpHost<Facts>(host: JobHost<Facts>, refusal: FactsRefusal<Facts>): OpHost {
  return {
    refusal: (request, startedToday, now) => refusal(request, host.facts(now), startedToday, now),
    start: (request, now) => {
      host.start(request.runId, now);
      return undefined;
    },
    progress: (runId) => {
      const state = host.progress(runId);
      return state === null ? { state: 'failed', code: host.lost?.() ?? 'run_lost' } : { state };
    },
  };
}
