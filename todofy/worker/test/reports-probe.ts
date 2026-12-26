/**
 * Test-only Worker that drives reports, the ledger's transition and retention directly (never shipped).
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type { JsonObject } from '@ziyixi/proto/protobuf';
import type { ApiError } from '../src/core/api-errors.ts';
import { REPORT_ON_DEMAND_BUDGET } from '../src/core/backoff.ts';
import type { EventState } from '../src/core/vocab.ts';
import type { Env } from '../src/env.ts';
import type { Result } from '../src/runtime/http.ts';
import * as ledger from '../src/runtime/ledger.ts';
import * as reports from '../src/runtime/reports.ts';
import { tickRetention } from '../src/runtime/retention.ts';

const JSON_TYPE = 'application/json; charset=utf-8';

function overlayEnv(env: Env, overrides: Record<string, unknown>): Env {
  return new Proxy(env, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && Object.hasOwn(overrides, prop)) return overrides[prop];
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });
}

function failingDb(db: D1Database, marker: string): D1Database {
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'prepare') {
        return (query: string) => {
          if (query.includes(marker)) throw new Error('injected D1 failure');
          return target.prepare(query);
        };
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

class ProbeBudget implements reports.ReportCoordinator {
  readonly calls: unknown[][] = [];
  private readonly env: Env;
  private readonly slots: boolean;
  private readonly tokens: boolean;
  private readonly failures: Readonly<Record<string, number>>;
  private readonly tokenLimit: number | null;

  constructor(
    env: Env,
    options: {
      readonly slots?: boolean;
      readonly tokens?: boolean;
      readonly failures?: Readonly<Record<string, number>>;
      readonly tokenLimit?: number | null;
    } = {},
  ) {
    this.env = env;
    this.slots = options.slots ?? true;
    this.tokens = options.tokens ?? true;
    this.failures = options.failures ?? {};
    this.tokenLimit = options.tokenLimit ?? null;
  }

  reportFailures(kind: string, topN: number, day: string): number {
    return this.failures[`${kind}/${topN}/${day}`] ?? 0;
  }

  countReportFailure(kind: string, topN: number, day: string): void {
    this.calls.push(['failure', kind, topN, day]);
  }

  takeReportSlot(now: number): boolean {
    this.calls.push(['slot', now]);
    return this.slots;
  }

  reserveTokens(tokens: number, now: number): boolean {
    this.calls.push(['reserve', tokens, now]);
    return this.tokens && (this.tokenLimit === null || tokens <= this.tokenLimit);
  }

  settleTokens(reserved: number, used: number, now: number): void {
    this.calls.push(['settle', reserved, used, now]);
  }

  recordStep(): void {
    // Metrics are the coordinator's business; the probe only drives the modules.
  }

  async computeReport(kind: string, topN: number, now: number): Promise<readonly [number, JsonObject | ApiError]> {
    try {
      return [
        200,
        await reports.computeReport({
          env: this.env,
          coordinator: this,
          kind,
          topN,
          now,
          budgetMs: REPORT_ON_DEMAND_BUDGET * 1000,
        }),
      ];
    } catch (error) {
      if (error instanceof reports.ReportError) return [error.status, error.code];
      throw error;
    }
  }
}

function toHttp(result: Result): Response {
  const wire = result.wire();
  const headers: Record<string, string> = { 'content-type': JSON_TYPE };
  if (wire.retry_after !== null) headers['retry-after'] = String(wire.retry_after);
  if (wire.error === null) return new Response(wire.body, { status: wire.status, headers });
  const envelope = { error: { ...wire.error, request_id: '0'.repeat(16) } };
  return new Response(JSON.stringify(envelope), { status: wire.status, headers });
}

interface ProbeBody {
  readonly vars?: Record<string, unknown>;
  readonly fail_sql?: string;
  readonly slots?: boolean;
  readonly tokens?: boolean;
  readonly failures?: Record<string, number>;
  readonly token_limit?: number | null;
  readonly statements?: [string, unknown[]][];
  readonly kind?: string;
  readonly top_n?: number;
  readonly now?: number;
  readonly budget_ms?: number;
  readonly source_id?: string;
  readonly event_id?: string;
  readonly held?: string;
  readonly unconfirmed?: string;
  readonly from_state?: string;
  readonly version?: number;
  readonly to?: string;
  readonly actor?: string;
  readonly code?: string;
  readonly action?: {
    readonly owner: string;
    readonly action_request_id: string;
    readonly kind: string;
    readonly request_hash: string;
  };
}

async function runComputeReport(env: Env, budget: ProbeBudget, args: ProbeBody): Promise<Record<string, unknown>> {
  try {
    return {
      report: await reports.computeReport({
        env,
        coordinator: budget,
        kind: args.kind ?? 'summary',
        topN: args.top_n ?? 0,
        now: args.now ?? 0,
        budgetMs: args.budget_ms ?? 0,
      }),
    };
  } catch (error) {
    if (error instanceof reports.ReportError) return { error: [error.status, error.code] };
    throw error;
  }
}

async function runLedgerTransition(db: D1Database, args: ProbeBody): Promise<Record<string, unknown>> {
  const row = await ledger.getEvent(db, args.source_id ?? '', args.event_id ?? '');
  if (row === null) throw new Error('the test names an event it stored');
  const snapshot: ledger.EventRow = {
    ...row,
    state: (args.from_state ?? row.state) as EventState,
    version: args.version ?? row.version,
  };
  const action = args.action
    ? {
        owner: args.action.owner,
        actionRequestId: args.action.action_request_id,
        kind: args.action.kind,
        requestHash: args.action.request_hash,
      }
    : null;
  const moved = await ledger.transition(db, snapshot, (args.to ?? '') as EventState, {
    actor: args.actor ?? 'worker',
    now: args.now ?? 0,
    code: args.code ?? '',
    action,
  });
  return { moved: moved !== null };
}

async function dispatchPost(
  path: string,
  baseEnv: Env,
  env: Env,
  budget: ProbeBudget,
  args: ProbeBody,
): Promise<Record<string, unknown> | null> {
  if (path === '/d1') {
    const results = await baseEnv.DB.batch(
      (args.statements ?? []).map(([query, params]) => baseEnv.DB.prepare(query).bind(...params)),
    );
    return { results: results.map((r) => r.results) };
  }
  if (path === '/reports/compute') return await runComputeReport(env, budget, args);
  if (path === '/reports/tick') return { next: await reports.tickReports(env, budget, args.now ?? 0) };
  if (path === '/reports/latest') return { latest: await reports.latestReports(baseEnv.DB) };
  if (path === '/ledger/recover') {
    await ledger.recoverInterrupted(baseEnv.DB, args.now ?? 0, {
      held: args.held ?? null,
      unconfirmed: args.unconfirmed ?? null,
      ended: null,
    });
    return {};
  }
  if (path === '/ledger/transition') return await runLedgerTransition(baseEnv.DB, args);
  if (path === '/retention/tick') return { more: await tickRetention(baseEnv.DB, env, args.now ?? 0) };
  return null;
}

export default class Default extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === '/health') return new Response('ok');
    if (request.method === 'GET' && (path === '/api/summary' || path === '/api/recommendation')) {
      const overrides = JSON.parse(request.headers.get('x-probe-vars') ?? '{}') as Record<string, unknown>;
      const env = overlayEnv(this.env, overrides);
      const kind = path.slice('/api/'.length);
      const query = url.search.startsWith('?') ? url.search.slice(1) : url.search;
      return toHttp(await reports.serveReport(env, new ProbeBudget(env), kind, query));
    }
    const args = await request.json<ProbeBody>();
    const overrides: Record<string, unknown> = { ...args.vars };
    if (args.fail_sql) overrides['DB'] = failingDb(this.env.DB, args.fail_sql);
    const env = overlayEnv(this.env, overrides);
    const budget = new ProbeBudget(env, {
      slots: args.slots ?? true,
      tokens: args.tokens ?? true,
      ...(args.failures === undefined ? {} : { failures: args.failures }),
      tokenLimit: args.token_limit ?? null,
    });
    const data = await dispatchPost(path, this.env, env, budget, args);
    if (data === null) return new Response('not found', { status: 404 });
    data['budget'] = budget.calls;
    return new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
  }
}
