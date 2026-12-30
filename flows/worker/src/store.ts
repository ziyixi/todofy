/** The definitions are files. SQLite owns progress, accepted requests and each outbound step's frozen inputs. */
import { MeteredStore } from '@ziyixi/worker-kit/store';
import type { Plan } from './definitions.ts';
import type { Fields, Scope } from './expressions.ts';

export const DAY = 86_400_000;
export const SCHEMA_VERSION = 1;
/** How long a run is kept, and with it what it was about: nothing older may start one again. */
export const HISTORY = 400 * DAY;
const SCHEMA = [
  "CREATE TABLE flows (id TEXT PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0, last_answer INTEGER, next_poll INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '', cursor TEXT NOT NULL DEFAULT '', window INTEGER NOT NULL DEFAULT 0)",
  `CREATE TABLE runs (
    id TEXT PRIMARY KEY, flow TEXT NOT NULL, subject TEXT, origin TEXT NOT NULL, started INTEGER NOT NULL,
    state TEXT NOT NULL, current TEXT NOT NULL, due INTEGER, ended INTEGER, title TEXT NOT NULL, line TEXT NOT NULL,
    uri TEXT NOT NULL, inputs TEXT NOT NULL, item TEXT NOT NULL, retryable INTEGER NOT NULL DEFAULT 0,
    UNIQUE(flow, subject))`,
  'CREATE INDEX run_queue ON runs(due) WHERE due IS NOT NULL',
  'CREATE INDEX run_order ON runs(started DESC,id DESC)',
  'CREATE INDEX run_flow ON runs(flow,started DESC,id DESC)',
  'CREATE INDEX run_state ON runs(state,started DESC,id DESC)',
  `CREATE TABLE run_steps (
    run_id TEXT NOT NULL, step TEXT NOT NULL, position INTEGER NOT NULL, state TEXT NOT NULL,
    started INTEGER NOT NULL, ended INTEGER, tries INTEGER NOT NULL, input TEXT NOT NULL, output TEXT NOT NULL,
    line TEXT NOT NULL, failure TEXT NOT NULL, cost INTEGER NOT NULL DEFAULT 0, reserved INTEGER NOT NULL DEFAULT 0,
    attempted INTEGER NOT NULL, PRIMARY KEY(run_id,step))`,
  'CREATE INDEX step_month ON run_steps(attempted)',
  'CREATE TABLE requests (request_id TEXT PRIMARY KEY, rpc TEXT NOT NULL, resource TEXT NOT NULL, response TEXT NOT NULL, at INTEGER NOT NULL)',
  'CREATE INDEX request_expiry ON requests(at)',
];
export type FlowRow = {
  id: string;
  paused: number;
  last_answer: number | null;
  next_poll: number;
  error: string;
  cursor: string;
  window: number;
};
export type Origin = 'page' | 'assistant' | 'share' | 'flow';
export type RunRow = {
  id: string;
  flow: string;
  subject: string | null;
  origin: Origin;
  started: number;
  state: 'running' | 'done' | 'failed' | 'quiet';
  current: string;
  due: number | null;
  ended: number | null;
  title: string;
  line: string;
  uri: string;
  inputs: string;
  item: string;
  retryable: number;
};
export type StepRow = {
  run_id: string;
  step: string;
  position: number;
  state: 'running' | 'done' | 'failed' | 'substituted';
  started: number;
  ended: number | null;
  tries: number;
  input: string;
  output: string;
  line: string;
  failure: string;
  cost: number;
  reserved: number;
  attempted: number;
};
type Start = { id: string; subject?: string; inputs: Fields; item: Fields; origin: Origin; now: number; title: string };
export type Started = RunRow | 'INVALID_INPUT' | 'FLOW_PAUSED' | 'DAILY_LIMIT';

/** The days a flow's model costs are summed over, its own limit's too. The whole app's budget is Model Router's. */
const COST_DAYS = 30;

export class Store extends MeteredStore {
  constructor(sql: SqlStorage) {
    super(sql, { requestTtlMs: HISTORY });
    this.upgradeSchema([SCHEMA]);
  }

  flow(id: string) {
    return this.one<FlowRow>('SELECT * FROM flows WHERE id=?', id);
  }

  paused(id: string, value: boolean, now: number): void {
    this.run(
      'INSERT INTO flows(id,paused,next_poll) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET paused=excluded.paused,next_poll=excluded.next_poll',
      id,
      Number(value),
      now,
    );
  }

  find(id: string) {
    return this.one<RunRow>('SELECT * FROM runs WHERE id=?', id);
  }

  stage(id: string, step: string) {
    return this.one<StepRow>('SELECT * FROM run_steps WHERE run_id=? AND step=?', id, step);
  }

  history(id: string) {
    return this.all<StepRow>('SELECT * FROM run_steps WHERE run_id=? ORDER BY position', id);
  }

  scope(run: RunRow): Scope {
    const steps: Record<string, Fields> = {};
    for (const row of this.history(run.id))
      if (row.state === 'done' || row.state === 'substituted') steps[row.step] = JSON.parse(row.output) as Fields;
    return {
      inputs: JSON.parse(run.inputs) as Fields,
      item: JSON.parse(run.item) as Fields,
      run: { start: run.started },
      steps,
    };
  }

  /** The caller holds one SQLite transaction for both the run and the request receipt. */
  start(plan: Plan, start: Start): Started {
    const { now, id, subject, inputs, item, origin, title } = start;
    const encoded = JSON.stringify(inputs);
    const flow = plan.id;
    if (subject !== undefined) {
      const seen = this.one<RunRow>('SELECT * FROM runs WHERE flow=? AND subject=?', flow, subject);
      if (seen) return seen;
    } else {
      const receipt = this.request(id, now);
      const existing = this.find(receipt?.response ?? id);
      if (existing)
        return existing.flow === flow && existing.inputs === encoded && existing.subject === null
          ? existing
          : 'INVALID_INPUT';
    }
    if (this.flow(flow)?.paused) return 'FLOW_PAUSED';
    if (subject === undefined) {
      const same = this.one<RunRow>(
        `SELECT * FROM runs WHERE flow=? AND subject IS NULL AND inputs=?
         AND (state='running' OR started>?) ORDER BY started DESC LIMIT 1`,
        flow,
        encoded,
        now - 600_000,
      );
      if (same) {
        this.putRequest(id, 'StartRun', flow, same.id, now);
        return same;
      }
    }
    const count = this.count('SELECT COUNT(*) n FROM runs WHERE flow=? AND started>=?', flow, now - (now % DAY));
    if (count >= plan.parsed.limits.runs_per_day) return 'DAILY_LIMIT';
    const row: RunRow = {
      id,
      flow,
      subject: subject ?? null,
      origin,
      started: now,
      state: 'running',
      current: plan.first,
      due: now,
      ended: null,
      title,
      line: '等待开始',
      uri: '',
      inputs: encoded,
      item: JSON.stringify(item),
      retryable: 0,
    };
    this.run(
      `INSERT INTO runs(id,flow,subject,origin,started,state,current,due,title,line,uri,inputs,item)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      flow,
      row.subject,
      origin,
      now,
      row.state,
      plan.first,
      now,
      title,
      row.line,
      '',
      encoded,
      row.item,
    );
    return row;
  }

  cost(id: string) {
    return this.count('SELECT COALESCE(SUM(cost),0) n FROM run_steps WHERE run_id=?', id);
  }

  recentCost(flow: string, now: number, includeReserved = false) {
    const sum = includeReserved ? 's.cost+s.reserved' : 's.cost';
    return this.count(
      `SELECT COALESCE(SUM(${sum}),0) n FROM run_steps s JOIN runs r ON r.id=s.run_id WHERE r.flow=? AND s.attempted>=?`,
      flow,
      now - COST_DAYS * DAY,
    );
  }

  retry(row: RunRow, now: number): RunRow | 'NOT_RETRYABLE' {
    if (row.state === 'running') return row;
    if (row.state !== 'failed' || !row.retryable) return 'NOT_RETRYABLE';
    this.run(
      "UPDATE run_steps SET state='running',started=?,ended=NULL,failure='' WHERE run_id=? AND step=?",
      now,
      row.id,
      row.current,
    );
    this.run("UPDATE runs SET state='running',due=?,ended=NULL,retryable=0,line='等待重试' WHERE id=?", now, row.id);
    return { ...row, state: 'running', due: now, ended: null, retryable: 0, line: '等待重试' };
  }

  clean(now: number): void {
    const end = now - HISTORY;
    const past = this.all<{ id: string }>(
      'SELECT id FROM runs WHERE started<? AND ended IS NOT NULL ORDER BY started LIMIT 50',
      end,
    );
    for (const { id } of past) {
      this.run('DELETE FROM run_steps WHERE run_id=?', id);
      this.run('DELETE FROM runs WHERE id=?', id);
    }
    this.run('DELETE FROM requests WHERE request_id IN (SELECT request_id FROM requests WHERE at<? LIMIT 100)', end);
  }

  allFlows(): FlowRow[] {
    return this.all<FlowRow>('SELECT * FROM flows');
  }

  savePoll(id: string, update: { lastAnswer?: number | null; nextPoll: number; error: string; window?: number }): void {
    const prev = this.flow(id);
    const paused = prev?.paused ?? 0;
    const lastAnswer = update.lastAnswer === undefined ? (prev?.last_answer ?? null) : update.lastAnswer;
    const window = update.window ?? prev?.window ?? 0;
    this.run(
      `INSERT INTO flows(id,paused,last_answer,next_poll,error,cursor,window) VALUES (?,?,?,?,?,'',?)
       ON CONFLICT(id) DO UPDATE SET last_answer=excluded.last_answer,next_poll=excluded.next_poll,
       error=excluded.error,window=excluded.window`,
      id,
      paused,
      lastAnswer,
      update.nextPoll,
      update.error,
      window,
    );
  }

  dueRuns(now: number, limit: number): RunRow[] {
    return this.all<RunRow>(
      "SELECT * FROM runs WHERE state='running' AND due IS NOT NULL AND due<=? ORDER BY due,started LIMIT ?",
      now,
      limit,
    );
  }

  nextDueRun(): number | null {
    return this.one<{ due: number | null }>('SELECT MIN(due) AS due FROM runs WHERE due IS NOT NULL')?.due ?? null;
  }

  saveStep(row: StepRow): void {
    this.putRow('run_steps', row);
  }

  saveRun(row: RunRow): void {
    this.putRow('runs', row);
  }

  listRuns(query: {
    flow?: string;
    state?: RunRow['state'];
    startMs?: number;
    endMs?: number;
    cursor?: { started: number; id: string };
    limit: number;
  }): RunRow[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (query.flow !== undefined) {
      where.push('flow=?');
      params.push(query.flow);
    }
    if (query.state !== undefined) {
      where.push('state=?');
      params.push(query.state);
    }
    if (query.startMs !== undefined) {
      where.push('started>=?');
      params.push(query.startMs);
    }
    if (query.endMs !== undefined) {
      where.push('started<?');
      params.push(query.endMs);
    }
    if (query.cursor !== undefined) {
      where.push('(started<? OR (started=? AND id<?))');
      params.push(query.cursor.started, query.cursor.started, query.cursor.id);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    return this.all<RunRow>(
      `SELECT * FROM runs ${clause} ORDER BY started DESC, id DESC LIMIT ?`,
      ...params,
      query.limit,
    );
  }

  summaryRows(query: {
    flow?: string;
    state?: RunRow['state'];
    startMs?: number;
    endMs?: number;
  }): { started: number; state: RunRow['state']; cost: number }[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (query.flow !== undefined) {
      where.push('r.flow=?');
      params.push(query.flow);
    }
    if (query.state !== undefined) {
      where.push('r.state=?');
      params.push(query.state);
    }
    if (query.startMs !== undefined) {
      where.push('r.started>=?');
      params.push(query.startMs);
    }
    if (query.endMs !== undefined) {
      where.push('r.started<?');
      params.push(query.endMs);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    return this.all<{ started: number; state: RunRow['state']; cost: number }>(
      `SELECT r.started, r.state, COALESCE(SUM(s.cost),0) AS cost
       FROM runs r LEFT JOIN run_steps s ON s.run_id=r.id
       ${clause} GROUP BY r.id ORDER BY r.started ASC`,
      ...params,
    );
  }

  oldestRunTime(): number | null {
    return this.one<{ started: number | null }>('SELECT MIN(started) AS started FROM runs')?.started ?? null;
  }

  activeCount(flow: string): number {
    return this.count("SELECT COUNT(*) n FROM runs WHERE flow=? AND state='running'", flow);
  }

  totalActive(): number {
    return this.count("SELECT COUNT(*) n FROM runs WHERE state='running'");
  }

  /** Of the last seven days: an older one is history on the runs page, not something to look at now. */
  failedCount(now: number): number {
    return this.count("SELECT COUNT(*) n FROM runs WHERE state='failed' AND ended>=?", now - 7 * DAY);
  }

  /** Why the runs that `failedCount` counts failed: their failed steps by failure code. */
  failures(now: number): Record<string, number> {
    const rows = this.all<{ failure: string; n: number }>(
      `SELECT s.failure, COUNT(*) n FROM runs r JOIN run_steps s ON s.run_id=r.id AND s.state='failed'
      WHERE r.state='failed' AND r.ended>=? GROUP BY s.failure`,
      now - 7 * DAY,
    );
    return Object.fromEntries(rows.map(({ failure, n }) => [failure, n]));
  }

  /** When the last failed step of these runs had begun; trying one again begins it anew. */
  lastFailure(now: number): number | null {
    const row = this.one<{ started: number | null }>(
      `SELECT MAX(s.started) AS started FROM runs r JOIN run_steps s ON s.run_id=r.id AND s.state='failed'
      WHERE r.state='failed' AND r.ended>=?`,
      now - 7 * DAY,
    );
    return row?.started ?? null;
  }

  lastRunTime(flow: string): number | null {
    return (
      this.one<{ started: number | null }>('SELECT MAX(started) AS started FROM runs WHERE flow=?', flow)?.started ??
      null
    );
  }

  afterRestore(now: number): void {
    this.run('UPDATE flows SET window=MAX(window,?), next_poll=?', now, now);
    this.run("UPDATE runs SET due=? WHERE state='running'", now);
  }
}
