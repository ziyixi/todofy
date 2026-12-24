/** Single-host durable receipt ledger; atomic sequence admission and bounded metadata history. */
import { DurableObject } from 'cloudflare:workers';
import {
  FleetStatusSchema,
  ListJobRunsResponseSchema,
  ListNodesResponseSchema,
  SummarizeNodeMetricsResponseSchema,
} from '@ziyixi/proto/fleet/ui/v1/fleet_ui_service_pb';
import { NodeSchema } from '@ziyixi/proto/fleet/ui/v1/node_pb';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import type * as ops from '@ziyixi/proto/ops/v1/ops_wire';
import type { Env } from './env.ts';
import { statusSnapshot } from './health.ts';
import { jobRecords } from './job-records.ts';
import { JOBS_READ_MAX, JobRunStore, runView } from './job-runs.ts';
import { RUNS_READ_MAX } from './limits.ts';
import { MetricStore, type RangeName } from './metrics.ts';
import { ReleaseStore } from './releases.ts';
import type { App } from './apps.ts';
import { freshness, parseReport, reportCodes, ReceiptError, type Report } from './report.ts';
export const OBJECT_NAME = 'fleet-v1';

type Stored = { sequence: number; hash: string; received_at: number; report: string; codes: string };

export class FleetState extends DurableObject<Env> {
  private readonly metrics: MetricStore;
  private readonly jobRuns: JobRunStore;
  private readonly releases: ReleaseStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS snapshot (
      id INTEGER PRIMARY KEY CHECK (id=1), epoch INTEGER NOT NULL, sequence INTEGER NOT NULL,
      hash TEXT NOT NULL, received_at INTEGER NOT NULL, report TEXT NOT NULL, codes TEXT NOT NULL
    )`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, code TEXT NOT NULL
    )`);
    this.metrics = new MetricStore(ctx.storage.sql);
    this.jobRuns = new JobRunStore(ctx.storage.sql);
    this.releases = new ReleaseStore(ctx.storage.sql);
  }

  private latest(): Stored | null {
    const rows = this.ctx.storage.sql.exec<Stored>(
      'SELECT sequence, hash, received_at, report, codes FROM snapshot WHERE id=1 AND epoch=?',
      Number(this.env.HOST_EPOCH),
    );
    return rows.toArray()[0] ?? null;
  }

  accept(text: string, hash: string, now: number): { accepted: boolean; sequence: number } {
    const report = parseReport(text, this.env.HOST_KEY, this.env.HOST_EPOCH, now);
    return this.ctx.storage.transactionSync(() => {
      const previous = this.latest();
      if (previous && report.sequence <= previous.sequence) {
        if (report.sequence === previous.sequence && hash === previous.hash) {
          return { accepted: false, sequence: report.sequence };
        }
        throw new ReceiptError('receipt_replay', 409);
      }
      this.trackChanges(previous, report, now);
      this.ctx.storage.sql.exec(
        `
        INSERT INTO snapshot(id,epoch,sequence,hash,received_at,report,codes) VALUES (1,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET epoch=excluded.epoch,sequence=excluded.sequence,
          hash=excluded.hash,received_at=excluded.received_at,report=excluded.report,codes=excluded.codes
      `,
        report.epoch,
        report.sequence,
        hash,
        now,
        JSON.stringify(report),
        JSON.stringify(reportCodes(report)),
      );
      this.ctx.storage.sql.exec('DELETE FROM changes WHERE id <= (SELECT MAX(id)-256 FROM changes)');
      // Telemetry history never blocks the heartbeat: a failed sample rolls back alone (a nested transaction is a
      // savepoint) and the report still lands.
      try {
        this.ctx.storage.transactionSync(() => {
          if (report.metrics)
            this.metrics.ingest(report.host_key, report.metrics, Date.parse(report.observation_time), now);
          else this.metrics.prune(now);
        });
      } catch {
        console.error(JSON.stringify({ event: 'fleet_metrics', status: 'skipped' }));
      }
      try {
        this.ctx.storage.transactionSync(() => {
          this.jobRuns.ingest(report.workload_inventory?.jobs ?? [], Date.parse(report.observation_time));
          this.releases.ingest(report.runtime, now);
        });
      } catch {
        console.error(JSON.stringify({ event: 'fleet_history', status: 'skipped' }));
      }
      return { accepted: true, sequence: report.sequence };
    });
  }

  private trackChanges(previous: Stored | null, report: Report, now: number): void {
    const codes = reportCodes(report);
    const priorCodes: string[] = previous ? (JSON.parse(previous.codes) as string[]) : [];
    const added = codes.filter((code) => !priorCodes.includes(code));
    const resolved = priorCodes.filter((code) => !codes.includes(code));
    for (const code of added) {
      this.change(code, now);
    }
    for (const code of resolved) {
      this.change(`resolved_${code}`, now);
    }
    if (!previous) {
      this.change('first_receipt', now);
    }
  }

  private change(code: string, now: number): void {
    this.ctx.storage.sql.exec('INSERT INTO changes(at,code) VALUES (?,?)', now, code);
  }

  view(now: number): string {
    const doc = this.latest();
    const changes = this.ctx.storage.sql
      .exec<{ at: number; code: string }>('SELECT at,code FROM changes ORDER BY id DESC LIMIT 32')
      .toArray();
    const value = {
      name: 'fleetStatus',
      generate_time: new Date(now).toISOString(),
      freshness: freshness(doc?.received_at ?? null, now),
      ...(doc
        ? {
            receive_time: new Date(doc.received_at).toISOString(),
            report: JSON.parse(doc.report) as Report,
          }
        : {}),
      changes: changes.map((item) => ({
        observation_time: new Date(item.at).toISOString(),
        code: item.code,
      })),
      build_sha: this.env.BUILD_SHA ?? '',
      releases: this.releases.recent(),
    };
    const snapshot = fromWire(FleetStatusSchema, value, { strict: true }).message;
    return JSON.stringify(toWire(FleetStatusSchema, snapshot));
  }

  /** Wire JSON of `nodes/{node}`, or null for a node without metrics. */
  node(node: string): string | null {
    const view = this.metrics.node(node);
    return view && JSON.stringify(toWire(NodeSchema, fromWire(NodeSchema, view, { strict: true }).message));
  }

  nodes(): string {
    const value = { nodes: this.metrics.nodes(), next_page_token: '' };
    return JSON.stringify(
      toWire(ListNodesResponseSchema, fromWire(ListNodesResponseSchema, value, { strict: true }).message),
    );
  }

  /** Wire JSON of a summary ending at `end`, or null for a node without metrics. */
  summarize(node: string, range: RangeName, end: number, metrics: readonly string[]): string | null {
    const summary = this.metrics.summarize(node, range, end, metrics);
    if (!summary) return null;
    const value = {
      name: `nodes/${node}`,
      range,
      start_time: new Date(summary.start).toISOString(),
      end_time: new Date(summary.end).toISOString(),
      step_seconds: summary.step,
      series: summary.series,
    };
    const message = fromWire(SummarizeNodeMetricsResponseSchema, value, { strict: true }).message;
    return JSON.stringify(toWire(SummarizeNodeMetricsResponseSchema, message));
  }

  /** The jobs `-` stands for: those the latest report lists, and the recorded ones when its list was not read whole. */
  private everyJob(since: number): string[] {
    const latest = this.latest();
    const inventory = latest ? (JSON.parse(latest.report) as Report).workload_inventory : undefined;
    const listed = (inventory?.jobs ?? []).map((row) => row.workload_key);
    if (inventory?.state === 'observed') return listed;
    return [...new Set([...listed, ...this.jobRuns.jobs(since, JOBS_READ_MAX)])].slice(0, JOBS_READ_MAX);
  }

  /**
   * Wire JSON of a job's runs, or of every job's (`-`). A job no report ever ran is an empty list: the owner API cannot
   * tell it from one whose runs are all older than `since`.
   */
  runs(job: string, limit: number, since: number): string {
    const jobs = job === '-' ? this.everyJob(since) : [job];
    const read = Math.min(limit || RUNS_READ_MAX, RUNS_READ_MAX);
    const value = {
      job_runs: jobs.flatMap((key) => this.jobRuns.runs(key, read, since)).map(runView),
      next_page_token: '',
    };
    return JSON.stringify(
      toWire(ListJobRunsResponseSchema, fromWire(ListJobRunsResponseSchema, value, { strict: true }).message),
    );
  }

  status(app: App, now: number): ops.OpsStatus {
    const doc = this.latest();
    const report: Report | null = doc ? (JSON.parse(doc.report) as Report) : null;
    return statusSnapshot(app, report, doc?.received_at ?? null, now, {
      publicHost: this.env.PUBLIC_HOST,
      jobs: jobRecords(app, report?.workload_inventory?.jobs ?? [], (job, limit) => this.jobRuns.runs(job, limit), now),
      since: (code) =>
        this.ctx.storage.sql
          .exec<{ at: number }>('SELECT at FROM changes WHERE code=? ORDER BY id DESC LIMIT 1', code)
          .toArray()[0]?.at ?? null,
    });
  }
}
