import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { startHarness, type Harness } from './harness.ts';

// The traces contracts/task-lifecycle-v2 exports (built by Lean, so only Bazel has the file): every call's answer and
// the trace's tasks and dependencies after it, which the Worker must match exactly.
interface Call {
  call: 'edit' | 'complete' | 'reopen' | 'delete' | 'undelete';
  task: number;
  fresh?: boolean;
  title?: number;
}
interface ModelTask {
  title: number;
  done: boolean;
  done_at: number | null;
  deleted_at: number | null;
  rev: number;
}
interface After {
  answer: string;
  tasks: ModelTask[];
  edges: (number | null)[];
}
interface Case {
  parents: (number | null)[];
  edges: [number, number][];
  calls: Call[];
  after: After[];
}
interface Row {
  id: string;
  title: string;
  completed: number;
  completed_at: number | null;
  deleted_at: number | null;
  revision: number;
}

const CASES_PATH = resolve(import.meta.dirname, '../../../../contracts/task-lifecycle-v2/cases.json');
const contract =
  process.env.TEST_SRCDIR || existsSync(CASES_PATH)
    ? (JSON.parse(readFileSync(CASES_PATH, 'utf8')) as {
        contract: string;
        statement: string;
        answers: string[];
        cases: Case[];
      })
    : undefined;

const HISTORY_PATH = resolve(import.meta.dirname, '../../../../contracts/task-lifecycle-v3/cases.json');
interface HistoryCase {
  withdraw: boolean;
  current: boolean;
  earlier: boolean;
  imported: boolean;
}

let harness: Harness;
beforeAll(async () => {
  harness = await startHarness();
});
afterAll(async () => {
  await harness.dispose();
});

const pause = () => new Promise((done) => setTimeout(done, 3));

/** The contract's answer for a response: the status, and for a 400 the reason, so a bad request never passes. */
async function answerOf(response: Response): Promise<string> {
  const text = await response.text();
  if (response.status === 200) return 'ok';
  if (response.status === 404) return 'not_found';
  if (response.status === 409) return 'conflict';
  if (response.status === 400 && text.includes('PRECONDITION_FAILED')) return 'precondition';
  return `${String(response.status)} ${text}`;
}

/**
 * Runs a batch whose statements stay referenced until it answers: Miniflare frees a statement's proxy once the test
 * drops it, and a batch that reaches workerd after that fails.
 */
async function batch(statements: D1PreparedStatement[]): Promise<D1Result<Record<string, unknown>>[]> {
  const results = await harness.db.batch<Record<string, unknown>>(statements);
  expect(results).toHaveLength(statements.length);
  return results;
}

async function setUp(trace: Case): Promise<string[]> {
  const ids: string[] = [];
  for (const [index, parent] of trace.parents.entries()) {
    const response = await harness.mutate('POST', `/api/tasks/v1/tasks?request_id=${randomUUID()}`, {
      title: `Lifecycle ${String(index)}`,
      ...(parent === null ? {} : { parent_id: ids[parent] }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    ids.push(((await response.json()) as { id: string }).id);
  }
  const now = Date.now();
  if (trace.edges.length)
    await batch(
      trace.edges.map(([task, pre]) =>
        harness.db
          .prepare('INSERT INTO task_dependencies(task_id,prerequisite_id,created_at,updated_at) VALUES(?,?,?,?)')
          .bind(ids[task], ids[pre], now, now),
      ),
    );
  return ids;
}

/** The trace's tasks and when each of its dependencies was deleted, both in the trace's order. */
async function snapshot(trace: Case, ids: string[]): Promise<{ rows: Row[]; edges: (number | null)[] }> {
  const list = JSON.stringify(ids);
  const [tasks, dependencies] = await batch([
    harness.db
      .prepare(
        'SELECT id,title,completed,completed_at,deleted_at,revision FROM tasks WHERE id IN (SELECT value FROM json_each(?))',
      )
      .bind(list),
    harness.db
      .prepare(
        'SELECT task_id,prerequisite_id,deleted_at FROM task_dependencies WHERE task_id IN (SELECT value FROM json_each(?))',
      )
      .bind(list),
  ]);
  const byId = new Map((tasks?.results as unknown as Row[]).map((row) => [row.id, row]));
  const edges = dependencies?.results as { task_id: string; prerequisite_id: string; deleted_at: number | null }[];
  return {
    rows: ids.map((id) => byId.get(id) as Row),
    edges: trace.edges.map(([task, pre]) => {
      const edge = edges.find((item) => item.task_id === ids[task] && item.prerequisite_id === ids[pre]);
      if (!edge) throw new Error('A dependency is gone');
      return edge.deleted_at;
    }),
  };
}

async function send(call: Call, id: string, etag: string): Promise<Response> {
  const name = `tasks/${id}`;
  const requestId = randomUUID();
  switch (call.call) {
    case 'edit':
      return harness.mutate('PATCH', `/api/tasks/v1/${name}?request_id=${requestId}&update_mask=title&etag=${etag}`, {
        title: `Lifecycle ${String(call.title)}`,
        etag,
      });
    case 'complete':
    case 'reopen':
      return harness.mutate('POST', `/api/tasks/v1/${name}:${call.call}`, { etag, request_id: requestId });
    case 'delete':
      return harness.mutate('DELETE', `/api/tasks/v1/${name}?etag=${etag}&request_id=${requestId}`);
    case 'undelete':
      return harness.mutate('POST', `/api/tasks/v1/${name}:undelete`, { request_id: requestId });
  }
}

/** Traces share nothing but the database, so this many run at once. */
const CONCURRENT_TRACES = 8;

async function replay(trace: Case, number: number): Promise<void> {
  const ids = await setUp(trace);
  let current = (await snapshot(trace, ids)).rows;
  const base = current.map((row) => row.revision);
  // Each call writes one time; the contract numbers it by the call (call k at k + 1), so a time is named by the
  // first call after which it appears.
  const times = new Map<number, number>();
  const named = (stamp: number | null, call: number) => {
    if (stamp === null) return null;
    if (!times.has(stamp)) times.set(stamp, call + 1);
    return times.get(stamp) ?? null;
  };
  for (const [index, call] of trace.calls.entries()) {
    await pause();
    const etag = call.fresh === false ? '999999' : String(current[call.task]?.revision);
    const answer = await answerOf(await send(call, ids[call.task] ?? '', etag));
    const now = await snapshot(trace, ids);
    current = now.rows;
    const after: After = {
      answer,
      tasks: current.map((row, task) => ({
        title: Number(row.title.replace('Lifecycle ', '')),
        done: row.completed === 1,
        done_at: named(row.completed_at, index),
        deleted_at: named(row.deleted_at, index),
        rev: row.revision - (base[task] ?? 0),
      })),
      edges: now.edges.map((stamp) => named(stamp, index)),
    };
    expect(after, `case ${String(number)}, call ${String(index)}: ${JSON.stringify(call)}`).toEqual(trace.after[index]);
  }
}

test.skipIf(!contract)('history follows the v3 cases for plain reopen and for Undo of a whole subtree', async () => {
  const history = JSON.parse(readFileSync(HISTORY_PATH, 'utf8')) as { contract: string; cases: HistoryCase[] };
  expect(history.contract).toBe('task-lifecycle-v3');
  expect(history.cases).toHaveLength(2);
  for (const expected of history.cases) {
    const [parent, child] = await setUp({ parents: [null, 0], edges: [], calls: [], after: [] });
    if (!parent || !child) throw new Error('Expected a parent and child');
    const name = `/api/tasks/v1/tasks/${parent}`;
    const read = async () => (await (await harness.fetch(name)).json()) as { etag: string };
    const original = randomUUID();
    const current = randomUUID();
    const close = async (requestId: string) => {
      const { etag } = await read();
      expect(await answerOf(await harness.mutate('POST', `${name}:complete`, { etag, request_id: requestId }))).toBe(
        'ok',
      );
    };
    const reopen = async (target?: string) => {
      const { etag } = await read();
      return answerOf(
        await harness.mutate('POST', `${name}:reopen`, {
          etag,
          request_id: randomUUID(),
          ...(target === undefined ? {} : { undo_completion_id: target }),
        }),
      );
    };
    await close(original);
    expect(await reopen()).toBe('ok');
    await close(current);
    const imported = `${current}:imported`;
    await harness.db
      .prepare(
        'INSERT INTO completions(id,task_id,title,completed_at,imported) SELECT ?, task_id, title, completed_at, 1 FROM completions WHERE id=?',
      )
      .bind(imported, `${current}:${parent}`)
      .run();
    expect(await reopen(original)).toBe('precondition');
    expect(await reopen(expected.withdraw ? current : undefined)).toBe('ok');
    const left = await harness.db
      .prepare('SELECT id FROM completions WHERE task_id IN (?,?)')
      .bind(parent, child)
      .all<{ id: string }>();
    const ids = new Set(left.results.map((row) => row.id));
    for (const task of [parent, child]) {
      expect(ids.has(`${current}:${task}`)).toBe(expected.current);
      expect(ids.has(`${original}:${task}`)).toBe(expected.earlier);
    }
    expect(ids.has(imported)).toBe(expected.imported);
  }
});

test.skipIf(!contract)(
  'every lifecycle call answers and leaves the tasks and dependencies as task-lifecycle-v2 says',
  { timeout: 600_000 },
  async () => {
    if (!contract) return;
    expect(contract.contract).toBe('task-lifecycle-v2');
    expect(contract.cases.length).toBeGreaterThan(50);
    let replayed = 0;
    const traces = contract.cases.entries();
    await Promise.all(
      Array.from({ length: CONCURRENT_TRACES }, async () => {
        for (const [number, trace] of traces) {
          await replay(trace, number);
          replayed++;
        }
      }),
    );
    expect(replayed).toBe(contract.cases.length);
  },
);
