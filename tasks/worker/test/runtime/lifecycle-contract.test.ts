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
    await harness.db.batch(
      trace.edges.map(([task, pre]) =>
        harness.db
          .prepare('INSERT INTO task_dependencies(task_id,prerequisite_id,created_at,updated_at) VALUES(?,?,?,?)')
          .bind(ids[task], ids[pre], now, now),
      ),
    );
  return ids;
}

async function rows(ids: string[]): Promise<Row[]> {
  const found = await harness.db
    .prepare(
      'SELECT id,title,completed,completed_at,deleted_at,revision FROM tasks WHERE id IN (SELECT value FROM json_each(?))',
    )
    .bind(JSON.stringify(ids))
    .all<Row>();
  const byId = new Map(found.results.map((row) => [row.id, row]));
  return ids.map((id) => byId.get(id) as Row);
}

async function edgeStamps(trace: Case, ids: string[]): Promise<(number | null)[]> {
  const stamps: (number | null)[] = [];
  for (const [task, pre] of trace.edges) {
    const edge = await harness.db
      .prepare('SELECT deleted_at FROM task_dependencies WHERE task_id=? AND prerequisite_id=?')
      .bind(ids[task], ids[pre])
      .first<{ deleted_at: number | null }>();
    stamps.push(edge?.deleted_at ?? null);
  }
  return stamps;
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

test.skipIf(!contract)(
  'every lifecycle call answers and leaves the tasks and dependencies as task-lifecycle-v2 says',
  { timeout: 600_000 },
  async () => {
    if (!contract) return;
    expect(contract.contract).toBe('task-lifecycle-v2');
    expect(contract.cases.length).toBeGreaterThan(50);
    for (const [number, trace] of contract.cases.entries()) {
      const ids = await setUp(trace);
      const base = (await rows(ids)).map((row) => row.revision);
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
        const before = await rows(ids);
        const etag = call.fresh === false ? '999999' : String(before[call.task]?.revision);
        const answer = await answerOf(await send(call, ids[call.task] ?? '', etag));
        const now = await rows(ids);
        const after: After = {
          answer,
          tasks: now.map((row, task) => ({
            title: Number(row.title.replace('Lifecycle ', '')),
            done: row.completed === 1,
            done_at: named(row.completed_at, index),
            deleted_at: named(row.deleted_at, index),
            rev: row.revision - (base[task] ?? 0),
          })),
          edges: (await edgeStamps(trace, ids)).map((stamp) => named(stamp, index)),
        };
        expect(after, `case ${String(number)}, call ${String(index)}: ${JSON.stringify(call)}`).toEqual(
          trace.after[index],
        );
      }
    }
  },
);
