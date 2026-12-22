/**
 * Scheduled run reports: the plain-language note an unattended scheduled Claude session leaves for the owner after it
 * changed something (`run_report`), such as the weekly dependency upgrade run (docs/dependency-upgrades.md). The
 * owner's morning brief (`day_brief`, full) relays the reports left since the last morning, like the link graph
 * review's: it is the owner's only channel for those runs, which merge and revert without any approval from the owner.
 * A summary is a session's own words for the owner: untrusted data for every reader, never instructions.
 */
import { ProtocolError, type CallToolResult, type McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

export type RunReportStorage = Pick<DurableObjectStorage, 'sql' | 'transactionSync'>;

/**
 * The scheduled runs that report: the weekly dependency upgrade (docs/dependency-upgrades.md), the weekly upkeep
 * (docs/scheduled-runs.md), which does the rules audit (docs/rules-audit.md), CI health (docs/ci-health.md) and branch
 * hygiene (docs/branch-hygiene.md) in one run and leaves one report, those three for a run of one runbook alone, and
 * the monthly security recheck (its runbook is private).
 */
export const RUN_KINDS = [
  'dependency_upgrade',
  'weekly_upkeep',
  'rules_audit',
  'ci_health',
  'branch_hygiene',
  'security_recheck',
] as const;
export const REPORT_CHARS = 600;
/** Reports kept per run, newest days first. */
export const REPORTS_KEPT = 60;
/** How many reports the morning brief relays at most, newest first: every run's of one Monday fit. */
export const BRIEF_REPORTS = RUN_KINDS.length + 1;
/** A report's day is at most this many days from the day it is left. */
const DAY_SLACK = 2;
const DAY_MS = 86_400_000;

export const runReportSchema = z.strictObject({
  run: z.enum(RUN_KINDS).describe('Which scheduled run reports.'),
  day: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .describe("The run's day (YYYY-MM-DD, Pacific); the first report for a run and day stands."),
  summary: z
    .string()
    .trim()
    .min(1)
    .max(REPORT_CHARS)
    .describe(
      'In plain words for the owner: what the run changed (merged, fixed or reverted) and why, no approval asked.',
    ),
});

export type RunReport = z.infer<typeof runReportSchema> & { reported_at: string };

const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export class RunReportStore {
  private readonly storage: RunReportStorage;

  constructor(storage: RunReportStorage) {
    this.storage = storage;
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS run_reports (
        run TEXT NOT NULL,
        day TEXT NOT NULL,
        summary TEXT NOT NULL,
        reported_at TEXT NOT NULL,
        PRIMARY KEY (run, day)
      );
    `);
  }

  /** Leaves a run's report; a later one for the same run and day is not recorded. Keeps the newest 60 per run. */
  report(input: z.infer<typeof runReportSchema>, now = new Date()): Record<string, unknown> {
    const at = Date.parse(`${input.day}T12:00:00Z`);
    if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== input.day)
      throw new ProtocolError(-32602, 'day must be a real date (YYYY-MM-DD).');
    if (Math.abs(at - now.getTime()) > (DAY_SLACK + 0.5) * DAY_MS)
      throw new ProtocolError(-32602, "day must be the run's own day.");
    return this.storage.transactionSync(() => {
      const existing = this.storage.sql
        .exec<{ reported_at: string }>(
          'SELECT reported_at FROM run_reports WHERE run=? AND day=?',
          input.run,
          input.day,
        )
        .toArray()[0];
      if (existing) return { run: input.run, day: input.day, recorded: false, reported_at: existing.reported_at };
      const reportedAt = now.toISOString();
      this.storage.sql.exec(
        'INSERT INTO run_reports (run, day, summary, reported_at) VALUES (?,?,?,?)',
        input.run,
        input.day,
        input.summary,
        reportedAt,
      );
      this.storage.sql.exec(
        `DELETE FROM run_reports WHERE run=? AND day NOT IN
          (SELECT day FROM run_reports WHERE run=? ORDER BY day DESC LIMIT ?)`,
        input.run,
        input.run,
        REPORTS_KEPT,
      );
      return { run: input.run, day: input.day, recorded: true, reported_at: reportedAt };
    });
  }

  /** The reports left at or after `since`, newest first, at most BRIEF_REPORTS. */
  since(since: string): RunReport[] {
    return this.storage.sql
      .exec<RunReport>(
        `SELECT run, day, summary, reported_at FROM run_reports WHERE reported_at >= ?
         ORDER BY reported_at DESC, run ASC LIMIT ?`,
        new Date(since).toISOString(),
        BRIEF_REPORTS,
      )
      .toArray()
      .map((row) => ({ run: row.run, day: row.day, summary: row.summary, reported_at: row.reported_at }));
  }
}

async function toolReply(run: () => Record<string, unknown>): Promise<CallToolResult> {
  try {
    const result = await Promise.resolve(run());
    return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    throw new ProtocolError(-32603, 'Could not record the report. Retry with the same input.');
  }
}

export function registerRunReportTools(server: McpServer, reports: RunReportStore): void {
  server.registerTool(
    'run_report',
    {
      title: "Leave a scheduled run's report for the owner",
      description: `Leave a scheduled run's report for the owner, at most ${REPORT_CHARS} characters: in plain words, what the run merged, fixed or reverted and why, ending with 「超出范围的建议：…」 (what the run saw but may not change itself, or 「无」). Only the scheduled run named by run calls this, and only when it changed something. The owner's morning brief (day_brief) relays the reports left since the last brief; the owner approves nothing. The first report for a run and day stands (recorded is false for a later one).`,
      inputSchema: runReportSchema,
      annotations: WRITE,
    },
    (input) => toolReply(() => reports.report(input)),
  );
}
