/**
 * Ops (contracts/ops-v1): Home's view of Tasks through its service binding, never a public route. The change feed and the
 * newest GTD day's counts come from one D1 batch, and the jobs object says how its backup does and which Mac app runs
 * (mac-app.ts); asking it arms its Alarm when none is set (jobs.ts), the one write ops-v1 allows. A quiet task list is
 * healthy. Maintenance reports a database awaiting restore. With capability `op_catalog` the same entrypoint answers ops.catalog.v1 (op-runs.ts) from
 * the jobs object's run ledger.
 */
import { verifyOps } from '@ziyixi/backup-kit';
import { storeReport } from '@ziyixi/backup-kit/store';
import { joinParts, type SignalFacts, writeStatus } from '@ziyixi/ops-kit';
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { within } from '@ziyixi/worker-kit/dependency';
import { STATUS_WAIT_MS } from './dependencies.ts';
import { jobsObject, type Env } from './env.ts';
import type { DayRow } from './gtd.ts';
import type { JobsStatus } from './jobs.ts';
import { macAppOps } from './mac-app.ts';
import { CAPABILITIES } from './op-runs.ts';
import { SIGNALS } from './signals.ts';

const HOUR_MS = 3_600_000;
/** gtd_stale: no day counted for this long. */
export const GTD_STALE_MS = 48 * HOUR_MS;
const MODES = { maintenance: false };

/**
 * The newest GTD day's counters (the Inbox, overdue tasks, the last week's completions) and `gtd_stale` when no day
 * was counted for GTD_STALE_MS. Without a counted day, the stale time runs from the jobs object's first run (`since`).
 */
function gtdFacts(rows: DayRow[], since: number | undefined, now: number) {
  const counters: Record<string, number> = {};
  const signals: SignalFacts<'gtd_stale'>[] = [];
  const all = rows.find((row) => row.scope === 'all');
  const inbox = rows.find((row) => row.scope === 'inbox');
  if (inbox) Object.assign(counters, { inbox_open: inbox.open, inbox_oldest_days: inbox.oldest_days });
  if (all) counters.overdue = all.overdue;
  if (all?.completed_7d !== null && all?.completed_7d !== undefined) counters.completed_7d = all.completed_7d;
  const counted = all?.computed_at ?? since;
  if (counted !== undefined && now - counted > GTD_STALE_MS)
    signals.push({
      code: 'gtd_stale',
      metrics: { age_hours: Math.floor((now - counted) / HOUR_MS) },
    });
  return { counters, signals };
}

/** The change feed's newest entry, and the newest GTD day. */
async function readDatabase({ DB: db }: Env): Promise<{ sequence: number; days: DayRow[] }> {
  const [latest, days] = await db.batch([
    db.prepare('SELECT sequence FROM changes ORDER BY sequence DESC LIMIT 1'),
    db.prepare('SELECT * FROM gtd_days WHERE day=(SELECT max(day) FROM gtd_days)'),
  ]);
  return {
    sequence: (latest?.results[0] as { sequence: number } | undefined)?.sequence ?? 0,
    days: (days?.results ?? []) as unknown as DayRow[],
  };
}

/** What a read answers, or null when it fails or takes longer than STATUS_WAIT_MS. */
const read = <T>(what: string, call: () => Promise<T>): Promise<T | null> =>
  within(what, STATUS_WAIT_MS, Promise.resolve().then(call)).catch(() => null);

async function status(env: Env): Promise<wire.OpsStatus> {
  const now = Date.now();
  const [jobs, database] = await Promise.all([
    read<JobsStatus>('TaskJobs', () => jobsObject(env).status()),
    read('D1', () => readDatabase(env)),
  ]);
  const frame = {
    app: 'tasks',
    cards: SIGNALS,
    now,
    host: env.PUBLIC_HOST,
    milliseconds: true,
    capabilities: CAPABILITIES,
    knownModes: MODES,
  };
  // A jobs object that does not answer leaves the rest of the status as it is; without D1 Tasks is down.
  return writeStatus(frame, () => {
    if (!database) throw new Error('unavailable');
    const parts = [
      { counters: { database_ready: 1, change_sequence: database.sequence } },
      gtdFacts(database.days, jobs?.since, now),
      ...(jobs ? [storeReport(jobs.report, now), verifyOps(jobs.report.verify), macAppOps(jobs.mac_app, now)] : []),
    ];
    return { modes: { maintenance: jobs?.report.restoring ?? false }, ...joinParts(...parts) };
  });
}

export const Ops = opsEntrypoint<Env>({
  status,
  runs: {
    runOp: (env, input) => jobsObject(env).runOp(input),
    getOpRun: (env, runId) => jobsObject(env).getOpRun(runId),
  },
});
