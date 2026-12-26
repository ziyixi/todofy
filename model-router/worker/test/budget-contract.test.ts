/**
 * Multi-step ledger traces exported by contracts/model-budget-v1/ModelBudget.lean replayed against the real Model
 * Router SQLite Store (all production migrations, Store.start/finish/startBatch/settleBatch/cycleCallerTotal/
 * runningCount) and admit(). Verifies both the binding-caller D1 in-flight path (ordinary-only traces) and the
 * private-caller interleaved ordinary + reserved-batch ledger path across every step of every trace.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { GenerateRequestSchema, UsageSchema } from '@ziyixi/proto/modelrouter/inference/v1/inference_pb';
import type { RequestRecord } from '@ziyixi/proto/modelrouter/inference/v1/console_pb';
import { admit } from '../src/budget.ts';
import { running } from '../src/generation.ts';
import { Store, timestamp } from '../src/store.ts';
import type { Env } from '../src/types.ts';

interface TraceStep {
  readonly op: 'start' | 'finish' | 'abort' | 'reserve' | 'settle';
  readonly cost?: number;
  readonly amount?: number;
  readonly admit: boolean;
  readonly spent: number;
  readonly reserved: number;
  readonly inflight: number;
}

interface BudgetTrace {
  readonly id: number;
  readonly cap: number;
  readonly inflight_limit: number;
  readonly per_call: number;
  readonly ordinary_only: boolean;
  readonly bound: number;
  readonly final_spent: number;
  readonly steps: readonly TraceStep[];
}

interface ExportedContract {
  readonly contract: string;
  readonly statement: string;
  readonly unit: string;
  readonly traces: readonly BudgetTrace[];
}

const exported = JSON.parse(
  readFileSync(new URL('../../../contracts/model-budget-v1/cases.json', import.meta.url), 'utf8'),
) as ExportedContract;

const migrationsDir = fileURLToPath(new URL('../../migrations/', import.meta.url));
const MIGRATIONS = readdirSync(migrationsDir)
  .filter((file) => file.endsWith('.sql'))
  .sort()
  .map((file) => readFileSync(new URL(`../../migrations/${file}`, import.meta.url), 'utf8'));

/** Every trace runs in one cycle, at a fixed time in it. */
const NOW = Date.UTC(2027, 0, 15, 12, 0, 0);
const CYCLE = { name: '2026-12-23', startMs: Date.UTC(2026, 11, 24), endMs: Date.UTC(2027, 0, 24) };
const MODEL = 'claude-haiku-5-5';
const SAMPLE_REQ = create(GenerateRequestSchema, { model: MODEL, input: 'synthetic trace call' });

interface BoundStmt {
  readonly query: string;
  readonly values: (string | number | null)[];
  bind(...bindings: (string | number | null)[]): BoundStmt;
  first(column?: string): Promise<unknown>;
  all(): Promise<{ results: unknown[] }>;
  run(): Promise<{ meta: { changes: number } }>;
}

/** Minimal D1Database shim backed by real SQLite (`node:sqlite`) with every production migration applied. */
function memoryStore(): { store: Store; close: () => void } {
  const sql = new DatabaseSync(':memory:');
  for (const migration of MIGRATIONS) sql.exec(migration);
  const makeStmt = (query: string, values: (string | number | null)[] = []): BoundStmt => ({
    query,
    values,
    bind(...bindings: (string | number | null)[]) {
      return makeStmt(query, bindings);
    },
    first(column?: string) {
      const row = sql.prepare(query).get(...values) as Record<string, unknown> | undefined;
      if (!row) return Promise.resolve(null);
      return Promise.resolve(column !== undefined ? (row[column] ?? null) : row);
    },
    all() {
      return Promise.resolve({ results: sql.prepare(query).all(...values) });
    },
    run() {
      const result = sql.prepare(query).run(...values);
      return Promise.resolve({ meta: { changes: Number(result.changes) } });
    },
  });
  const db = {
    prepare: (query: string) => makeStmt(query),
    batch: async (statements: readonly BoundStmt[]) => {
      const results = [];
      for (const stmt of statements) results.push(await stmt.run());
      return results;
    },
  };
  const bodies = {
    put: () => Promise.resolve(null),
    get: () => Promise.resolve(null),
  };
  const store = new Store({ DB: db, REQUEST_BODIES: bodies } as unknown as Env);
  return {
    store,
    close: () => {
      sql.close();
    },
  };
}

function makeRunning(app: string, id: string, batch: boolean, cost?: number): RequestRecord {
  const { value, trace } = running({
    name: `requests/${id}`,
    model: MODEL,
    app,
    provider: 'anthropic',
    started: NOW,
    batch,
    feature: '',
  });
  trace.contentAvailable = false;
  if (cost !== undefined) {
    trace.generation = {
      ...value,
      usage: create(UsageSchema, { billingKind: 'api', estimatedCostMicrousd: cost }),
    };
  }
  return trace;
}

function makeEnded(trace: RequestRecord, state: 'succeeded' | 'failed', cost?: number): RequestRecord {
  const base = trace.generation;
  if (!base) throw new Error('missing generation');
  const usage =
    cost === undefined
      ? create(UsageSchema, { billingKind: 'api' })
      : create(UsageSchema, { billingKind: 'api', estimatedCostMicrousd: cost });
  return {
    ...trace,
    state,
    completedAt: timestamp(NOW + 100),
    durationMs: 100,
    generation: { ...base, usage },
  };
}

/** Replays an ordinary-only trace using Store.start/finish and D1 Store.runningCount (binding-caller path). */
async function replayOrdinaryTrace(trace: BudgetTrace): Promise<void> {
  const { store, close } = memoryStore();
  const app = 'todofy';
  const active: RequestRecord[] = [];
  let seq = 0;
  try {
    for (const step of trace.steps) {
      const spentBefore = await store.cycleCallerTotal(app, CYCLE);
      const inflightBefore = await store.runningCount(app, NOW);
      if (step.op === 'start') {
        const verdict = admit(trace.cap, trace.inflight_limit, spentBefore, inflightBefore) === 'admit';
        expect(verdict, `trace ${String(trace.id)} start admit`).toBe(step.admit);
        if (verdict) {
          const rec = makeRunning(app, `ord-${String(++seq)}`, false);
          await store.start(rec, SAMPLE_REQ);
          active.push(rec);
        }
      } else if (step.op === 'finish' || step.op === 'abort') {
        const rec = active.shift();
        if (rec) {
          const ended = makeEnded(
            rec,
            step.op === 'abort' ? 'failed' : 'succeeded',
            step.op === 'abort' ? undefined : step.cost,
          );
          await store.finish(ended, SAMPLE_REQ);
        }
      }
      expect(await store.cycleCallerTotal(app, CYCLE), `trace ${String(trace.id)} spent`).toBe(step.spent);
      expect(await store.runningCount(app, NOW), `trace ${String(trace.id)} inflight`).toBe(step.inflight);
    }
    expect(await store.cycleCallerTotal(app, CYCLE)).toBeLessThanOrEqual(trace.bound);
  } finally {
    close();
  }
}

/** Replays an interleaved ordinary + reserved-batch trace through real Store batch & spend SQL (private-caller path). */
async function replayInterleavedTrace(trace: BudgetTrace): Promise<void> {
  const { store, close } = memoryStore();
  const app = 'private-jobs';
  let inflight = 0;
  const batches: { amount: number; rec: RequestRecord }[] = [];
  let seq = 0;
  try {
    for (const step of trace.steps) {
      const spentBefore = await store.cycleCallerTotal(app, CYCLE);
      if (step.op === 'start') {
        const verdict = admit(trace.cap, trace.inflight_limit, spentBefore, inflight) === 'admit';
        expect(verdict, `trace ${String(trace.id)} start admit`).toBe(step.admit);
        if (verdict) inflight += 1;
      } else if (step.op === 'finish' || step.op === 'abort') {
        if (inflight > 0) {
          inflight -= 1;
          const rec = makeRunning(app, `call-${String(++seq)}`, false);
          await store.start(rec, SAMPLE_REQ);
          const ended = makeEnded(
            rec,
            step.op === 'abort' ? 'failed' : 'succeeded',
            step.op === 'abort' ? undefined : step.cost,
          );
          await store.finish(ended, SAMPLE_REQ);
        }
      } else if (step.op === 'reserve') {
        const amount = step.amount ?? 0;
        const verdict = admit(trace.cap, trace.inflight_limit, spentBefore, inflight, amount) === 'admit';
        expect(verdict, `trace ${String(trace.id)} reserve admit`).toBe(step.admit);
        if (verdict) {
          const id = `batch-${String(++seq)}`;
          const rec = makeRunning(app, id, true, amount);
          await store.startBatch(rec, `msgbatch_${id}`, 1);
          batches.push({ amount, rec });
        }
      } else {
        const batch = batches.shift();
        if (batch) {
          expect(batch.amount).toBe(step.amount);
          const settled = await store.settleBatch(makeEnded(batch.rec, 'succeeded', step.cost ?? 0));
          expect(settled).toBe(true);
        }
      }
      expect(await store.cycleCallerTotal(app, CYCLE), `trace ${String(trace.id)} spent`).toBe(step.spent);
      const reservedNow = batches.reduce((sum, item) => sum + item.amount, 0);
      expect(reservedNow, `trace ${String(trace.id)} reserved`).toBe(step.reserved);
      expect(inflight, `trace ${String(trace.id)} inflight`).toBe(step.inflight);
    }
    const finalSpent = await store.cycleCallerTotal(app, CYCLE);
    expect(finalSpent).toBe(trace.final_spent);
    expect(finalSpent).toBeLessThanOrEqual(trace.bound);
  } finally {
    close();
  }
}

describe('ModelBudget multi-step ledger traces against real Router Store', () => {
  it('validates exported contract metadata and trace coverage', () => {
    expect(exported).toMatchObject({ contract: 'model-budget-v1', unit: 'microusd' });
    expect(exported.statement).toMatch(/^[0-9a-f]{64}$/);
    expect(exported.traces.length).toBeGreaterThanOrEqual(150);
    expect(exported.traces.filter((t) => t.ordinary_only).length).toBeGreaterThanOrEqual(30);
    expect(exported.traces.filter((t) => !t.ordinary_only).length).toBeGreaterThanOrEqual(100);
  });

  it('replays all ordinary-only traces against D1 Store.runningCount and Store.cycleCallerTotal', async () => {
    for (const trace of exported.traces.filter((t) => t.ordinary_only)) {
      await replayOrdinaryTrace(trace);
    }
  });

  it('replays all 150 interleaved ordinary and reserved-batch traces against real Store batch SQL', async () => {
    for (const trace of exported.traces) {
      await replayInterleavedTrace(trace);
    }
  });
});
