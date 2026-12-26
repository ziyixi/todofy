/**
 * Owner API handlers for FlowsUiService and BackupService (proto/flows/ui/v1/flows_ui_service.proto).
 */
import type { StoreHost } from '@ziyixi/backup-kit/store';
import { storeBackupHandlers } from '@ziyixi/backup-kit/store-api';
import type { ServiceHandlers } from '@ziyixi/proto/http-transcoder';
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { Effect } from '@ziyixi/proto/common/effect/v1/effect_pb';
import {
  FlowEdgeSchema,
  FlowInputSchema,
  FlowLimitsSchema,
  FlowSchema,
  FlowStartSchema,
  FlowStep_Kind,
  FlowStepSchema,
  StarterSchema,
  StepFieldSchema,
  type Flow,
  type Starter,
} from '@ziyixi/proto/flows/ui/v1/flow_pb';
import {
  ListFlowsResponseSchema,
  ListRunsResponseSchema,
  ListStartersResponseSchema,
  SummarizeRunsResponseSchema,
  type FlowsUiService,
} from '@ziyixi/proto/flows/ui/v1/flows_ui_service_pb';
import {
  Run_Origin,
  Run_State,
  RunDaySchema,
  RunSchema,
  RunStep_State,
  RunStepSchema,
  type Run,
  type RunStep,
} from '@ziyixi/proto/flows/ui/v1/run_pb';
import type { OwnerCall } from '@ziyixi/worker-kit/owner-service';
import { publicUrl } from '@ziyixi/worker-kit/public-url';
import { cut } from '@ziyixi/worker-kit/task-input';
import { method } from './catalog.ts';
import { duration, type Plan, type Step } from './definitions.ts';
import { PLAN_BY_ID, PLANS, resolveTitle, type Transact } from './engine.ts';
import type { Fields } from './expressions.ts';
import { MAX_INPUT_CHARS, MAX_JSON_CHARS, OWN_DOMAINS } from './limits.ts';
import { bad, flowsError } from './reasons.ts';
import type { Origin, RunRow, StepRow, Store } from './store.ts';

export interface ApiState {
  readonly store: Store;
  readonly transact: Transact;
  readonly backup: StoreHost;
  readonly arm: () => Promise<void>;
}

const FLOW_NAME = /^flows\/([a-z][a-z0-9_]{0,47})$/u;
const RUN_NAME = /^flows\/([a-z][a-z0-9_]{0,47}|-)\/runs\/([0-9a-f-]{8,64})$/u;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

const RUN_STATE_MAP: Readonly<Record<RunRow['state'], Run_State>> = {
  running: Run_State.RUNNING,
  done: Run_State.DONE,
  quiet: Run_State.QUIET,
  failed: Run_State.FAILED,
};

const FILTER_STATE_MAP: Readonly<Record<string, RunRow['state']>> = {
  RUNNING: 'running',
  DONE: 'done',
  QUIET: 'quiet',
  FAILED: 'failed',
};

const ORIGIN_MAP: Readonly<Record<Origin, Run_Origin>> = {
  flow: Run_Origin.FLOW,
  page: Run_Origin.PAGE,
  share: Run_Origin.SHARE,
  assistant: Run_Origin.ASSISTANT,
};

const STEP_STATE_MAP: Readonly<Record<StepRow['state'], RunStep_State>> = {
  running: RunStep_State.RUNNING,
  done: RunStep_State.DONE,
  substituted: RunStep_State.SUBSTITUTED,
  failed: RunStep_State.FAILED,
};

function appOfMethod(name: string): string {
  const dot = name.indexOf('.');
  return dot > 0 ? name.slice(0, dot) : '';
}

function stepProto(step: Step) {
  const kind = step.call
    ? FlowStep_Kind.CALL
    : step.wait
      ? FlowStep_Kind.WAIT
      : step.ask
        ? FlowStep_Kind.ASK
        : step.switch
          ? FlowStep_Kind.SWITCH
          : FlowStep_Kind.RECORD;
  const rawMethod = step.call ?? step.wait ?? step.ask ?? '';
  const effect = rawMethod ? method(rawMethod).effect : Effect.UNSPECIFIED;
  return create(FlowStepSchema, {
    step: step.id,
    kind,
    title: step.title,
    app: step.ask ? '' : appOfMethod(rawMethod),
    method: step.ask ? `flows.${step.ask}` : rawMethod,
    fields: Object.entries(step.with ?? {}).map(([field, value]) => create(StepFieldSchema, { field, value })),
    effect,
  });
}

function flowProto(store: Store, plan: Plan, now: number): Flow {
  const row = store.flow(plan.id);
  const start = plan.parsed.start;
  const edges = [create(FlowEdgeSchema, { sourceStep: '', targetStep: plan.first, label: '' })];
  for (const [sourceStep, routes] of plan.routes) {
    for (const route of routes) {
      edges.push(create(FlowEdgeSchema, { sourceStep, targetStep: route.next, label: route.label }));
    }
  }
  const lastRun = store.lastRunTime(plan.id);
  return create(FlowSchema, {
    name: `flows/${plan.id}`,
    title: plan.parsed.title,
    description: plan.parsed.description ?? '',
    start: create(FlowStartSchema, {
      assistantHint: start.assistant ?? '',
      method: start.list ?? '',
      app: start.list ? appOfMethod(start.list) : '',
      title: start.assistant ? '收到链接' : '定期检查',
      intervalMinutes: start.every ? Math.round(duration(start.every) / 60_000) : 0,
      ...(row?.last_answer ? { lastAnswerTime: timestampFromMs(row.last_answer) } : {}),
      failure: row?.error ?? '',
    }),
    inputs: Object.entries(plan.parsed.inputs ?? {}).map(([input, spec]) =>
      create(FlowInputSchema, { input, title: spec.title, kind: spec.kind, optional: false }),
    ),
    limits: create(FlowLimitsSchema, {
      runsPerDay: plan.parsed.limits.runs_per_day,
      modelUsdPerThirtyDays: plan.parsed.limits.model_usd_per_30_days,
    }),
    steps: [...plan.steps.values()].map(stepProto),
    edges,
    definition: plan.text,
    paused: Boolean(row?.paused),
    activeRunCount: store.activeCount(plan.id),
    ...(lastRun !== null ? { lastRunTime: timestampFromMs(lastRun) } : {}),
    costLastThirtyDaysUsd: store.recentCost(plan.id, now) / 1_000_000,
  });
}

function starterProto(plan: Plan): Starter {
  return create(StarterSchema, {
    flow: `flows/${plan.id}`,
    title: plan.parsed.title,
    hint: plan.parsed.start.assistant ?? '',
    inputs: Object.entries(plan.parsed.inputs ?? {}).map(([input, spec]) =>
      create(FlowInputSchema, { input, title: spec.title, kind: spec.kind, optional: false }),
    ),
  });
}

function stepRowProto(row: StepRow): RunStep {
  return create(RunStepSchema, {
    step: row.step,
    state: STEP_STATE_MAP[row.state],
    attemptCount: row.tries,
    startTime: timestampFromMs(row.started),
    ...(row.ended !== null ? { endTime: timestampFromMs(row.ended) } : {}),
    line: row.line,
    failure: row.failure,
    inputJson: cut(row.input, MAX_JSON_CHARS),
    outputJson: cut(row.output, MAX_JSON_CHARS),
    costUsd: row.cost / 1_000_000,
  });
}

function runProto(store: Store, row: RunRow, withDetails: boolean): Run {
  const steps = withDetails ? store.history(row.id).map(stepRowProto) : [];
  const inputs: Record<string, string> = {};
  if (withDetails) {
    for (const [k, v] of Object.entries(JSON.parse(row.inputs) as Fields)) inputs[k] = String(v);
  }
  return create(RunSchema, {
    name: `flows/${row.flow}/runs/${row.id}`,
    state: RUN_STATE_MAP[row.state],
    origin: ORIGIN_MAP[row.origin],
    title: row.title,
    line: row.line,
    createTime: timestampFromMs(row.started),
    ...(row.ended !== null ? { endTime: timestampFromMs(row.ended) } : {}),
    ...(row.due !== null ? { nextTime: timestampFromMs(row.due) } : {}),
    costUsd: store.cost(row.id) / 1_000_000,
    currentStep: row.current,
    uri: row.uri,
    retryable: Boolean(row.retryable),
    steps,
    inputs,
  });
}

function parseFlowId(name: string): Plan {
  const match = FLOW_NAME.exec(name);
  const plan = match?.[1] ? PLAN_BY_ID.get(match[1]) : undefined;
  if (!plan) throw flowsError('NOT_FOUND', 'unknown flow');
  return plan;
}

function parseParentFlow(parent: string): string | undefined {
  if (parent === 'flows/-') return undefined;
  return parseFlowId(parent).id;
}

interface ParsedFilter {
  state?: RunRow['state'];
  startMs?: number;
  endMs?: number;
}

function parseRunFilter(raw: string): ParsedFilter {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const result: ParsedFilter = {};
  for (const part of trimmed.split(/\s+AND\s+/u)) {
    const stateMatch = /^state\s*=\s*(RUNNING|DONE|QUIET|FAILED)$/u.exec(part.trim());
    if (stateMatch?.[1]) {
      if (result.state !== undefined) bad('duplicate state filter');
      const mapped = FILTER_STATE_MAP[stateMatch[1]];
      if (mapped !== undefined) result.state = mapped;
      continue;
    }
    const timeMatch = /^create_time\s*(>=|<)\s*"([^"]+)"$/u.exec(part.trim());
    if (timeMatch?.[1] && timeMatch[2]) {
      const parsed = Date.parse(timeMatch[2]);
      if (!Number.isFinite(parsed)) bad('invalid create_time');
      if (timeMatch[1] === '>=') result.startMs = parsed;
      else result.endMs = parsed;
      continue;
    }
    bad('unsupported filter expression');
  }
  return result;
}

function localDay(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function checkTimeZone(raw: string): string {
  const tz = raw.trim() || 'UTC';
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(0));
    return tz;
  } catch {
    bad('invalid time_zone');
  }
}

function checkInputs(plan: Plan, given: Readonly<Record<string, string>>): Fields {
  const expected = plan.parsed.inputs ?? {};
  const clean: Fields = {};
  for (const key of Object.keys(given)) {
    if (!Object.hasOwn(expected, key)) throw flowsError('INVALID_INPUT', `unknown input: ${key}`);
  }
  for (const [key] of Object.entries(expected)) {
    const raw = (given[key] ?? '').trim();
    if (!raw || raw.length > MAX_INPUT_CHARS) throw flowsError('INVALID_INPUT', `missing or too long input: ${key}`);
    const checked = publicUrl(raw, { allowHttp: false, own: OWN_DOMAINS, max: MAX_INPUT_CHARS });
    if (!checked) throw flowsError('INVALID_INPUT', `input ${key} must be a public https URL`);
    clean[key] = checked.href;
  }
  return clean;
}

export const handlers: ServiceHandlers<(typeof FlowsUiService)['method'], OwnerCall<ApiState>> = {
  listFlows(_request, { env }) {
    const now = Date.now();
    return Promise.resolve(
      create(ListFlowsResponseSchema, { flows: PLANS.map((plan) => flowProto(env.store, plan, now)) }),
    );
  },

  listStarters(_request, { env }) {
    const starters = PLANS.filter((plan) => plan.parsed.start.assistant && !env.store.flow(plan.id)?.paused).map(
      starterProto,
    );
    return Promise.resolve(create(ListStartersResponseSchema, { starters }));
  },

  async pauseFlow(request, { env }) {
    const plan = parseFlowId(request.name);
    const now = Date.now();
    env.store.paused(plan.id, true, now);
    await env.arm();
    return flowProto(env.store, plan, now);
  },

  async resumeFlow(request, { env }) {
    const plan = parseFlowId(request.name);
    const now = Date.now();
    env.store.paused(plan.id, false, now);
    await env.arm();
    return flowProto(env.store, plan, now);
  },

  async startRun(request, { env, request: http }) {
    const plan = parseFlowId(request.parent);
    if (!plan.parsed.start.assistant) throw flowsError('NOT_STARTABLE');
    const requestId = request.requestId.trim();
    if (requestId && !UUID_V4.test(requestId)) throw flowsError('INVALID_INPUT', 'request_id must be a UUID4');
    const inputs = checkInputs(plan, request.inputs);
    const now = Date.now();
    const id = requestId || crypto.randomUUID();
    const origin: Origin = http.headers.has('x-assistant') ? 'assistant' : request.shared ? 'share' : 'page';
    const title = resolveTitle(plan, { inputs, item: {}, run: { start: now }, steps: {} });
    const started = env.transact(() => env.store.start(plan, { id, inputs, item: {}, origin, now, title }));
    if (typeof started === 'string') throw flowsError(started);
    await env.arm();
    return runProto(env.store, started, true);
  },

  listRuns(request, { env }) {
    const flow = parseParentFlow(request.parent);
    const filter = parseRunFilter(request.filter);
    const limit = request.pageSize === 0 ? 50 : Math.min(200, Math.max(1, request.pageSize));
    let cursor: { started: number; id: string } | undefined;
    if (request.pageToken) {
      const [ts, id] = request.pageToken.split(':');
      const started = Number(ts);
      if (!Number.isFinite(started) || !id) bad('invalid page_token');
      cursor = { started, id };
    }
    const rows = env.store.listRuns({
      ...(flow !== undefined ? { flow } : {}),
      ...filter,
      ...(cursor !== undefined ? { cursor } : {}),
      limit: limit + 1,
    });
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page.at(-1);
    return Promise.resolve(
      create(ListRunsResponseSchema, {
        runs: page.map((row) => runProto(env.store, row, false)),
        nextPageToken: hasMore && last ? `${last.started}:${last.id}` : '',
      }),
    );
  },

  summarizeRuns(request, { env }) {
    const flow = parseParentFlow(request.parent);
    const filter = parseRunFilter(request.filter);
    const tz = checkTimeZone(request.timeZone);
    const oldest = env.store.oldestRunTime();
    const rows = env.store.summaryRows({ ...(flow !== undefined ? { flow } : {}), ...filter });
    const byDay = new Map<string, { done: number; quiet: number; failed: number; running: number; cost: number }>();
    for (const row of rows) {
      const day = localDay(row.started, tz);
      const bucket = byDay.get(day) ?? { done: 0, quiet: 0, failed: 0, running: 0, cost: 0 };
      bucket[row.state] += 1;
      bucket.cost += row.cost;
      byDay.set(day, bucket);
    }
    return Promise.resolve(
      create(SummarizeRunsResponseSchema, {
        ...(oldest !== null ? { startTime: timestampFromMs(oldest) } : {}),
        days: [...byDay.entries()]
          .toSorted(([a], [b]) => a.localeCompare(b))
          .map(([day, count]) =>
            create(RunDaySchema, {
              day,
              doneCount: count.done,
              quietCount: count.quiet,
              failedCount: count.failed,
              runningCount: count.running,
              costUsd: count.cost / 1_000_000,
            }),
          ),
      }),
    );
  },

  getRun(request, { env }) {
    const match = RUN_NAME.exec(request.name);
    if (!match?.[1] || !match[2]) throw flowsError('NOT_FOUND');
    const row = env.store.find(match[2]);
    if (!row || (match[1] !== '-' && row.flow !== match[1])) throw flowsError('NOT_FOUND');
    return Promise.resolve(runProto(env.store, row, true));
  },

  async retryRun(request, { env }) {
    const match = RUN_NAME.exec(request.name);
    if (!match?.[1] || !match[2]) throw flowsError('NOT_FOUND');
    const row = env.store.find(match[2]);
    if (!row || (match[1] !== '-' && row.flow !== match[1])) throw flowsError('NOT_FOUND');
    const retried = env.transact(() => env.store.retry(row, Date.now()));
    if (retried === 'NOT_RETRYABLE') throw flowsError('NOT_RETRYABLE');
    await env.arm();
    return runProto(env.store, retried, true);
  },
};

export const backupHandlers = storeBackupHandlers(flowsError);
