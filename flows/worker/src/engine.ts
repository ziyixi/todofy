/**
 * Flow runner: compiles checked-in definitions once, polls automatic triggers, and advances due runs one step at a time.
 * Outbound inputs are frozen into SQLite before any remote call; retries use deterministic UUIDv5 request IDs.
 */
import { Effect } from '@ziyixi/proto/common/effect/v1/effect_pb';
import { uuid5 } from '@ziyixi/worker-kit/task-input';
import { method } from './catalog.ts';
import { duration, compile, type Plan, type Step } from './definitions.ts';
import rows from './definitions.json' with { type: 'json' };
import type { Env } from './env.ts';
import { asText, lookup, matches, render, type Fields, type Scope } from './expressions.ts';
import { MAX_RUNS_PER_TICK, RETRY_BASE_MS, RETRY_MAX_MS, START_STUCK_MS, WATCH_LOOKBACK_MS } from './limits.ts';
import { askModel, callMethod, fallbackOutput, pollSource, type NodeOutcome } from './nodes.ts';
import { HISTORY, type RunRow, type Store } from './store.ts';

export const PLANS: readonly Plan[] = rows
  .map(compile)
  .toSorted((a, b) => a.parsed.title.localeCompare(b.parsed.title, 'zh-CN'));
export const PLAN_BY_ID: ReadonlyMap<string, Plan> = new Map(PLANS.map((plan) => [plan.id, plan]));

export type Transact = <T>(fn: () => T) => T;

/** How a remote step came to its result. `held`: it would have changed another app, and was not carried out. */
type Ending = 'done' | 'substituted' | 'held';

interface StepContext {
  readonly store: Store;
  readonly transact: Transact;
  readonly plan: Plan;
  readonly run: RunRow;
  readonly step: Step;
  readonly env: Env;
  readonly now: number;
}

interface FailureRecord {
  readonly store: Store;
  readonly run: RunRow;
  readonly step: Step;
  readonly position: number;
  readonly started: number;
  readonly tries: number;
  readonly input: Fields;
  readonly cost: number;
  readonly failure: string;
  readonly now: number;
}

interface SuccessRecord {
  readonly store: Store;
  readonly plan: Plan;
  readonly run: RunRow;
  readonly step: Step;
  readonly scope: Scope;
  readonly position: number;
  readonly started: number;
  readonly tries: number;
  readonly input: Fields;
  readonly cost: number;
  readonly deadline: number;
  readonly ending: Ending;
  readonly outcome: Extract<NodeOutcome, { readonly ok: true }>;
  readonly now: number;
}

function nextStepId(plan: Plan, stepId: string, scope: Scope): string {
  const routes = plan.routes.get(stepId) ?? [];
  if (routes.length === 0) return '';
  if (routes.length === 1 && routes[0]?.when === undefined) return routes[0]?.next ?? '';
  const read = lookup(scope);
  for (const route of routes) {
    if (route.when === undefined || matches(route.when, read)) return route.next;
  }
  return '';
}

export function resolveTitle(plan: Plan, scope: Scope): string {
  const read = lookup(scope);
  for (const template of plan.parsed.about) {
    const value = asText(render(template, read)).trim();
    if (value) return value;
  }
  return plan.parsed.title;
}

function renderInputs(step: Step, scope: Scope): Fields {
  const read = lookup(scope);
  const out: Fields = {};
  for (const [key, template] of Object.entries(step.with ?? {})) {
    out[key] = render(template, read);
  }
  return out;
}

function backoff(tries: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, tries - 1), RETRY_MAX_MS);
}

function atMostDeadline(step: Step, started: number): number {
  return step.at_most ? started + duration(step.at_most) : started + 6 * 60 * 60_000;
}

/** When what an item tells of happened: a change was confirmed, a page began to fail. 0 when its app gives no time. */
function happened(item: Fields): number {
  const at = item['resolve_time'] ?? item['failure_start_time'];
  return typeof at === 'number' ? at : 0;
}

function startsFrom(plan: Plan): number {
  return plan.parsed.start.from ? Date.parse(plan.parsed.start.from) : 0;
}

/** From before the flow's start time; a change also from before the last restore or, without either, two days ago. */
function tooOld(item: Fields, from: number, window: number, now: number): boolean {
  const at = happened(item);
  if (at === 0) return false;
  if (at < now - HISTORY) return true;
  // A page checked once a day counts as broken only days after its first failure. One that began to fail before a restore
  // may not have been told yet: rather twice than never.
  if (item['resolve_time'] === undefined) return at < from;
  return at < (Math.max(from, window) || now - WATCH_LOOKBACK_MS);
}

/** Another path does what this run would do: the flow is on trial, or the run is left over from before its start time. */
function heldBack(plan: Plan, item: Fields): boolean {
  const at = happened(item);
  return plan.parsed.trial === true || (at > 0 && at < startsFrom(plan));
}

function checkMonthlyBudget(store: Store, plan: Plan, now: number): boolean {
  const capMicros = Math.round(plan.parsed.limits.model_usd_per_month * 1_000_000);
  if (capMicros <= 0) return false;
  return store.monthly(plan.id, now, true) < capMicros;
}

export function nextWorkDue(store: Store, now: number): number {
  let due = store.nextDueRun() ?? Infinity;
  for (const plan of PLANS) {
    if (!plan.parsed.start.list) continue;
    const row = store.flow(plan.id);
    if (row?.paused) continue;
    due = Math.min(due, row ? row.next_poll : now);
  }
  return due;
}

/** Flows whose source has given no answer for START_STUCK_MS, or never gave one. */
export function stuckFlows(store: Store, now: number): string[] {
  const failures: string[] = [];
  for (const plan of PLANS) {
    if (!plan.parsed.start.list) continue;
    const row = store.flow(plan.id);
    if (!row || row.paused) continue;
    if (row.error && now - (row.last_answer ?? 0) > START_STUCK_MS) failures.push(row.error);
  }
  return failures;
}

export async function pollDueFlows(store: Store, transact: Transact, env: Env, now: number): Promise<void> {
  for (const plan of PLANS) {
    const method = plan.parsed.start.list;
    if (!method) continue;
    const row = store.flow(plan.id);
    if (row?.paused || (row && row.next_poll > now)) continue;
    const interval = duration(plan.parsed.start.every ?? '5m');
    const result = await pollSource(env, method);
    if (!result.ok) {
      store.savePoll(plan.id, { nextPoll: now + interval, error: result.failure });
      continue;
    }
    transact(() => {
      for (const item of result.items) {
        const scope: Scope = { inputs: {}, item, run: { start: now }, steps: {} };
        const read = lookup(scope);
        if (plan.parsed.start.skip && matches(plan.parsed.start.skip, read)) continue;
        if (tooOld(item, startsFrom(plan), row?.window ?? 0, now)) continue;
        const subject = asText(render(plan.parsed.start.subject ?? '', read));
        if (!subject) continue;
        const title = resolveTitle(plan, scope);
        store.start(plan, { id: crypto.randomUUID(), subject, inputs: {}, item, origin: 'flow', now, title });
      }
      store.savePoll(plan.id, { lastAnswer: now, nextPoll: now + interval, error: '' });
    });
  }
}

function advanceLocalStep(
  store: Store,
  plan: Plan,
  run: RunRow,
  step: Step,
  info: { position: number; now: number },
): boolean {
  const { position, now } = info;
  const scope = store.scope(run);
  if (step.switch) {
    const next = nextStepId(plan, step.id, scope);
    const chosen = (plan.routes.get(step.id) ?? []).find((route) => route.next === next);
    store.saveStep({
      run_id: run.id,
      step: step.id,
      position,
      state: 'done',
      started: now,
      ended: now,
      tries: 1,
      input: '{}',
      output: JSON.stringify({ branch: chosen?.label ?? '' }),
      line: chosen?.label ? `进入「${chosen.label}」` : '已选择分支',
      failure: '',
      cost: 0,
      reserved: 0,
      attempted: now,
    });
    store.saveRun({
      ...run,
      current: next,
      due: next ? now : null,
      state: next ? 'running' : 'done',
      ended: next ? null : now,
      line: next ? `等待「${plan.steps.get(next)?.title ?? next}」` : '已完成',
    });
    return Boolean(next);
  }
  if (step.record !== undefined) {
    const line = asText(render(step.record, lookup(scope)));
    store.saveStep({
      run_id: run.id,
      step: step.id,
      position,
      state: 'done',
      started: now,
      ended: now,
      tries: 1,
      input: '{}',
      output: JSON.stringify({ line }),
      line,
      failure: '',
      cost: 0,
      reserved: 0,
      attempted: now,
    });
    const next = nextStepId(plan, step.id, scope);
    store.saveRun({
      ...run,
      current: next,
      due: next ? now : null,
      state: next ? 'running' : 'quiet',
      ended: next ? null : now,
      line,
    });
    return Boolean(next);
  }
  return false;
}

function failStep(rec: FailureRecord): void {
  const { store, run, step, position, started, tries, input, cost, failure, now } = rec;
  store.saveStep({
    run_id: run.id,
    step: step.id,
    position,
    state: 'failed',
    started,
    ended: now,
    tries,
    input: JSON.stringify(input),
    output: '{}',
    line: `「${step.title}」失败：${failure}`,
    failure,
    cost,
    reserved: 0,
    attempted: now,
  });
  store.saveRun({
    ...run,
    state: 'failed',
    due: null,
    ended: now,
    retryable: 1,
    line: `「${step.title}」失败：${failure}`,
  });
}

function endingLine(step: Step, ending: Ending): string {
  if (ending === 'held') return `试运行：走到了「${step.title}」，没有真的去做`;
  return ending === 'substituted' ? '模型暂不可用，已用备用结果' : `已完成「${step.title}」`;
}

function recordSuccess(rec: SuccessRecord): void {
  const { store, plan, run, step, scope, position, started, tries, input, cost, deadline, ending, outcome, now } = rec;
  if (step.wait) {
    const satisfied = matches(step.until ?? '', lookup({ ...scope, answer: outcome.output }));
    if (!satisfied) {
      if (now >= deadline) {
        failStep({ store, run, step, position, started, tries, input, cost, failure: 'wait_timeout', now });
        return;
      }
      const every = duration(step.every ?? '1m');
      store.saveStep({
        run_id: run.id,
        step: step.id,
        position,
        state: 'running',
        started,
        ended: null,
        tries,
        input: JSON.stringify(input),
        output: JSON.stringify(outcome.output),
        line: `等待条件满足（已查 ${tries} 次）`,
        failure: '',
        cost,
        reserved: 0,
        attempted: now,
      });
      store.saveRun({ ...run, due: Math.min(now + every, deadline), line: `等待「${step.title}」` });
      return;
    }
  }
  const line = endingLine(step, ending);
  store.saveStep({
    run_id: run.id,
    step: step.id,
    position,
    state: ending === 'substituted' ? 'substituted' : 'done',
    started,
    ended: now,
    tries,
    input: JSON.stringify(input),
    output: JSON.stringify(outcome.output),
    line,
    failure: '',
    cost,
    reserved: 0,
    attempted: now,
  });
  const nextScope = store.scope(run);
  const next = nextStepId(plan, step.id, nextScope);
  const title = resolveTitle(plan, nextScope);
  store.saveRun({
    ...run,
    title,
    uri: outcome.uri || run.uri,
    current: next,
    due: next ? now : null,
    state: next ? 'running' : ending === 'held' ? 'quiet' : 'done',
    ended: next ? null : now,
    retryable: 0,
    line: next ? `等待「${plan.steps.get(next)?.title ?? next}」` : line,
  });
}

async function executeStep(
  ctx: StepContext,
  input: Fields,
  deadline: number,
  runInputLink: string,
): Promise<{ outcome: NodeOutcome; ending: Ending }> {
  const { store, plan, run, step, env, now } = ctx;
  if (step.ask) {
    if (!checkMonthlyBudget(store, plan, now)) {
      return { outcome: { ok: true, output: fallbackOutput(step.ask), costMicros: 0 }, ending: 'substituted' };
    }
    const answer = await askModel(env, step.ask, input);
    if (!answer.ok && (!answer.retryable || now >= deadline)) {
      return {
        outcome: { ok: true, output: fallbackOutput(step.ask), costMicros: answer.costMicros ?? 0 },
        ending: 'substituted',
      };
    }
    return { outcome: answer, ending: 'done' };
  }
  const methodName = step.call ?? step.wait ?? '';
  const { effect, result } = method(methodName);
  if (effect !== Effect.READ && heldBack(plan, JSON.parse(run.item) as Fields))
    return { outcome: { ok: true, output: result }, ending: 'held' };
  const requestId = await uuid5(`flows/${run.id}/${step.id}`);
  const outcome = await callMethod({
    env,
    methodName,
    input,
    requestId,
    runInputLink,
    now,
  });
  return { outcome, ending: 'done' };
}

async function runRemoteStep(ctx: StepContext): Promise<void> {
  const { store, transact, plan, run, step, now } = ctx;
  const history = store.history(run.id);
  const existing = history.find((item) => item.step === step.id);
  const position = existing?.position ?? history.length;
  const started = existing?.started ?? now;
  const scope = store.scope(run);
  const frozenInput: Fields = existing ? (JSON.parse(existing.input) as Fields) : renderInputs(step, scope);
  if (!existing) {
    transact(() => {
      store.saveStep({
        run_id: run.id,
        step: step.id,
        position,
        state: 'running',
        started,
        ended: null,
        tries: 0,
        input: JSON.stringify(frozenInput),
        output: '{}',
        line: `正在执行「${step.title}」`,
        failure: '',
        cost: 0,
        reserved: 0,
        attempted: now,
      });
    });
  }

  const tries = (existing?.tries ?? 0) + 1;
  const deadline = atMostDeadline(step, started);
  const runInputLink = typeof scope.inputs['link'] === 'string' ? scope.inputs['link'] : '';
  const { outcome, ending } = await executeStep(ctx, frozenInput, deadline, runInputLink);

  transact(() => {
    const latest = store.find(run.id);
    if (!latest || latest.state !== 'running') return;
    const cost = (existing?.cost ?? 0) + (outcome.costMicros ?? 0);
    if (outcome.ok) {
      recordSuccess({
        store,
        plan,
        run: latest,
        step,
        scope,
        position,
        started,
        tries,
        input: frozenInput,
        cost,
        deadline,
        ending,
        outcome,
        now,
      });
      return;
    }
    if (outcome.retryable && now < deadline) {
      const nextDue = outcome.retryAt ?? Math.min(now + backoff(tries), deadline);
      store.saveStep({
        run_id: run.id,
        step: step.id,
        position,
        state: 'running',
        started,
        ended: null,
        tries,
        input: JSON.stringify(frozenInput),
        output: '{}',
        line: `第 ${tries} 次尝试失败，稍后重试`,
        failure: outcome.failure,
        cost,
        reserved: 0,
        attempted: now,
      });
      store.saveRun({ ...latest, due: nextDue, line: `${step.title} 暂时失败（${outcome.failure}），等待重试` });
      return;
    }
    failStep({
      store,
      run: latest,
      step,
      position,
      started,
      tries,
      input: frozenInput,
      cost,
      failure: outcome.failure,
      now,
    });
  });
}

export async function stepDueRuns(store: Store, transact: Transact, env: Env, now: number): Promise<void> {
  const runs = store.dueRuns(now, MAX_RUNS_PER_TICK);
  for (const run of runs) {
    const plan = PLAN_BY_ID.get(run.flow);
    if (!plan) continue;
    let current = run;
    for (let guard = 0; guard < 16; guard++) {
      const step = plan.steps.get(current.current);
      if (!step) break;
      if (step.switch || step.record !== undefined) {
        const cont = transact(() => {
          const fresh = store.find(current.id);
          if (!fresh || fresh.state !== 'running') return false;
          const position = store.history(fresh.id).length;
          return advanceLocalStep(store, plan, fresh, step, { position, now });
        });
        if (!cont) break;
        const next = store.find(current.id);
        if (!next || next.state !== 'running') break;
        current = next;
        continue;
      }
      await runRemoteStep({ store, transact, plan, run: current, step, env, now });
      break;
    }
  }
}
