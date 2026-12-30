/**
 * Ops (contracts/ops-v1): Home's view of Model Router through its service binding, never a public route: today's request
 * counts, RouterEngine's backup and restore drill and pause_background_callers' pause. With capability
 * `op_catalog` the same entrypoint (@ziyixi/ops-kit `opsEntrypoint`) answers ops.catalog.v1's runOp and getOpRun from
 * RouterEngine's run ledger, which runs backup_now and pause_background_callers (ops-catalog.ts); and
 * common.settings.v1's listSettings, which Home calls while the status carries setting_refused.
 */
import { backupOps, drillOps } from '@ziyixi/backup-kit';
import { joinParts, type SignalFacts, type StatusRead, writeStatus } from '@ziyixi/ops-kit';
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import type * as settings from '@ziyixi/proto/common/settings/v1/settings_wire';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { listSettings, refusedSettings } from '@ziyixi/settings-kit';
import { within } from '@ziyixi/worker-kit/dependency';
import {
  BATCH_BREACH_MS,
  budgetCallers,
  budgetCycle,
  callerBudget,
  premiseReport,
  providerStop,
  SPEND_PROVIDERS,
  type Budget,
  type Cycle,
  type SpendProvider,
} from './budget.ts';
import { budgetSetting } from './settings.ts';
import { BATCH_STUCK_MS, DAY, PRIVATE_BATCH_STUCK_MS, Store, batchLostSql, type RecordedBreach } from './store.ts';
import { CONSOLE_APP, providerFor } from './catalog.ts';
import type { RouterEngine } from './engine.ts';
import { DRILL_PACE } from './drill.ts';
import { MODEL_ROUTER_CAPABILITIES, type CallerPause } from './ops-catalog.ts';
import type { Env } from './types.ts';
import { SIGNALS } from './signals.ts';

function engine(env: Env): DurableObjectStub<RouterEngine> {
  return env.ENGINE.get(env.ENGINE.idFromName('router-v1')) as DurableObjectStub<RouterEngine>;
}

/** All reads of a status together: Home stops waiting after 10 s and would not hear what is wrong. */
const STATUS_READ_MS = 8000;
/** The share of the Anthropic stop at which anthropic_spend_80 warns, before calls stop at the whole. */
const SPEND_WARN_SHARE = 0.8;
/** An API provider's MODEL_AUTH failures since its last success, in the last day, that raise provider_auth_failed. */
const AUTH_FAILURES = 3;
/** The shortest machine token that passes without machine_credential_short. */
const MIN_TOKEN_LENGTH = 32;

/** The calls without an end long after they should have one, by model: how many, and when the oldest began. */
interface StuckCalls {
  readonly model: string;
  readonly calls: number;
  readonly oldest: number;
}

/** model_execution_unknown's numbers: how many, how old the oldest is, and `provider_<name>` with each provider's. */
export function stuckMetrics(rows: readonly StuckCalls[], now: number): Record<string, number> {
  const providers: Record<string, number> = {};
  for (const { model, calls } of rows) {
    const name = `provider_${providerFor(model) || 'unknown'}`;
    providers[name] = (providers[name] ?? 0) + calls;
  }
  return {
    count: rows.reduce((sum, { calls }) => sum + calls, 0),
    oldest_minutes: Math.floor((now - Math.min(...rows.map(({ oldest }) => oldest))) / 60_000),
    ...providers,
  };
}

/** The signals for stuck calls, a broken budget premise, an active caller pause and maintenance. */
function callSignals(
  now: number,
  facts: {
    stuck: readonly StuckCalls[];
    premises: Premises | null;
    pause: CallerPause | null;
    maintenance: boolean;
  },
): SignalFacts<keyof typeof SIGNALS>[] {
  const { stuck, premises, pause, maintenance } = facts;
  const signals: SignalFacts<keyof typeof SIGNALS>[] = [];
  if (maintenance) signals.push({ code: 'maintenance_mode' });
  if (stuck.length > 0) signals.push({ code: 'model_execution_unknown', metrics: stuckMetrics(stuck, now) });
  if (premises && (premises.calls > 0 || premises.batches > 0))
    signals.push({
      code: 'budget_premise_broken',
      metrics: {
        calls_over_bound: premises.calls,
        batches_over_reservation: premises.batches,
        ...premises.over,
        last_failure_ms: premises.lastMs,
      },
    });
  // pause_background_callers (ops-catalog.ts; contracts/ops-v1 IMPLEMENTATION.md §1): seconds left, since it began.
  if (pause) {
    signals.push({
      code: 'op_paused',
      metrics: { seconds_left: Math.ceil((pause.until - now) / 1000) },
      since: new Date(pause.since).toISOString(),
    });
  }
  return signals;
}

/** ops-v1's name for a caller among a signal's metrics. */
const callerMetric = (kind: string, app: string): string => `${kind}_${app.replaceAll('-', '_')}`;

/** What the budget's premises say (budget.ts premiseReport), who broke them by how much, and when last. */
type Premises = ReturnType<typeof premiseReport> & {
  /**
   * Each caller with a breach in force, as `call_<id>` or `batch_<id>`: by how many percent its largest estimate is over
   * the caller's current `per_call_usd`, or the batch's cost over what was reserved for it. The worst come first.
   */
  readonly over: Readonly<Record<string, number>>;
  /** When the newest call or batch of these was sent; 0: there is none. */
  readonly lastMs: number;
};

/** ops-v1 allows a signal 12 metrics: the callers budget_premise_broken names beside its two counts and its time. */
const NAMED_BREACHES_MAX = 9;

function premisesOf(budget: Budget, breaches: readonly RecordedBreach[], now: number): Premises {
  const over = new Map<string, number>();
  let lastMs = 0;
  for (const breach of breaches) {
    const { calls, batches } = premiseReport(budget, [breach], now);
    if (calls + batches === 0) continue;
    lastMs = Math.max(lastMs, breach.lastMs);
    const bound = breach.kind === 'call' ? callerBudget(budget, breach.app, now).perCallMicrousd : breach.boundMicrousd;
    const name = callerMetric(breach.kind, breach.app);
    // Where nothing was allowed, all of it is over.
    const percent = bound > 0 ? Math.ceil(((breach.maxMicrousd - bound) * 100) / bound) : 100;
    over.set(name, Math.max(over.get(name) ?? 0, percent));
  }
  const worst = [...over].sort((a, b) => b[1] - a[1]).slice(0, NAMED_BREACHES_MAX);
  return { ...premiseReport(budget, breaches, now), over: Object.fromEntries(worst), lastMs };
}

const usd = (microusd: number): number => Math.round(microusd / 10_000) / 100;

/** The cycle's recorded estimate of each limited provider; a failed read is left out. */
async function cycleEstimates(store: Store, cycle: Cycle): Promise<[SpendProvider, number][]> {
  const providers = SPEND_PROVIDERS;
  const costs = await Promise.all(providers.map((provider) => store.cycleCost(provider, cycle).catch(() => null)));
  return providers.flatMap((provider, i): [SpendProvider, number][] => {
    const cost = costs[i];
    return cost === null || cost === undefined ? [] : [[provider, cost]];
  });
}

/** ops-v1 allows a signal 12 metrics: the callers a signal names beside its count. */
const NAMED_CALLERS_MAX = 11;

/**
 * The callers whose recorded estimate for the cycle over every limited provider reached their cap: how many, and each
 * as `caller_<id>` (hyphens as underscores) with the percentage of its cap it used. Null when none did. The owner's
 * own trial runs are left out: the page that asks for one shows the refusal, and no application stops.
 */
async function callersAtLimit(store: Store, budget: Budget, now: number): Promise<Record<string, number> | null> {
  const callers = budgetCallers(budget).filter((app) => app !== CONSOLE_APP);
  const cycle = budgetCycle(budget, now);
  const totals = await Promise.all(callers.map((app) => store.cycleCallerTotal(app, cycle).catch(() => 0)));
  const used = callers.flatMap((app, i): [string, number][] => {
    const [spent, cap] = [totals[i] ?? 0, callerBudget(budget, app, now).capMicrousd];
    if (spent < cap) return [];
    // A caller without a cap this cycle has nothing to use: any call would be over it.
    return [[callerMetric('caller', app), cap > 0 ? Math.floor((spent / cap) * 100) : 100]];
  });
  return used.length === 0 ? null : { count: used.length, ...Object.fromEntries(used.slice(0, NAMED_CALLERS_MAX)) };
}

/**
 * What the cycle's estimates say against the budget: anthropic_spend_80 and api_spend_limit against its provider stops,
 * caller_spend_limit naming the callers at their cap, the owner's console apart.
 */
async function budgetSignals(
  store: Store,
  budget: Budget,
  estimates: readonly [SpendProvider, number][],
  now: number,
): Promise<SignalFacts<keyof typeof SIGNALS>[]> {
  const signals: SignalFacts<keyof typeof SIGNALS>[] = [];
  const anthropic = estimates.find(([provider]) => provider === 'anthropic')?.[1];
  const anthropicStop = providerStop(budget, 'anthropic', now);
  if (anthropic !== undefined && anthropic >= SPEND_WARN_SHARE * anthropicStop && anthropic < anthropicStop)
    signals.push({
      code: 'anthropic_spend_80',
      metrics: { percent: Math.floor((anthropic / anthropicStop) * 100) },
    });
  const stopped = estimates.filter(([provider, cost]) => cost >= providerStop(budget, provider, now));
  if (stopped.length)
    signals.push({
      code: 'api_spend_limit',
      metrics: Object.fromEntries(stopped.map(([provider, cost]) => [`${provider}_estimated_cycle_usd`, usd(cost)])),
    });
  const callers = await callersAtLimit(store, budget, now);
  if (callers) signals.push({ code: 'caller_spend_limit', metrics: callers });
  return signals;
}

/**
 * The spend and credential signals (model-router/docs/design.md "Ops signals"): budgetSignals, setting_refused while
 * the newest pushed budget is not the one in force, provider_auth_failed for an API key refused AUTH_FAILURES times in
 * a row, machine_credential_short for a short Newsletter token; and the estimates' counters.
 *
 * A refused budget with no earlier one to go on with stops every call: the Router is down, and setting_refused says why.
 * Without a budget and without a refusal D1 did not answer, and this throws.
 */
async function spendAndKeySignals(
  env: Env,
  store: Store,
  now: number,
): Promise<{ signals: SignalFacts<keyof typeof SIGNALS>[]; counters: Record<string, number>; down: boolean }> {
  const setting = budgetSetting(env.DB);
  const budget = await setting.current(now);
  const refusedBudget = refusedSettings([setting]);
  if (!budget && !refusedBudget) throw new Error('budget_unavailable');
  const cycle = budget && budgetCycle(budget, now);
  const estimates = cycle ? await cycleEstimates(store, cycle) : [];
  const signals = budget ? await budgetSignals(store, budget, estimates, now) : [];
  if (refusedBudget)
    signals.push({
      code: 'setting_refused',
      metrics: { count: refusedBudget.count },
      since: new Date(refusedBudget.sinceMs).toISOString(),
    });
  const refused = (await store.authFailures(now - DAY).catch(() => [])).filter((row) => row.failures >= AUTH_FAILURES);
  if (refused.length)
    signals.push({
      code: 'provider_auth_failed',
      metrics: Object.fromEntries(refused.map((row) => [`${row.provider}_auth_failures`, row.failures])),
    });
  if (
    [env.MODEL_ROUTER_NEWSLETTER_TOKEN, env.MODEL_ROUTER_NEWSLETTER_TOKEN_PREVIOUS].some(
      (token) => token && token.length < MIN_TOKEN_LENGTH,
    )
  )
    signals.push({ code: 'machine_credential_short' });
  const counters: Record<string, number> = Object.fromEntries(
    estimates.map(([provider, cost]) => [`${provider}_estimated_cycle_usd`, usd(cost)]),
  );
  if (cycle) {
    counters.budget_cycle_days = (cycle.endMs - cycle.startMs) / DAY;
    counters.budget_cycle_days_left = Math.round(((cycle.endMs - now) / DAY) * 100) / 100;
  }
  return { signals, counters, down: !budget };
}

/** What D1 and RouterEngine say; it throws when one of them does not answer. */
async function readStatus(env: Env, now: number, maintenance: boolean): Promise<StatusRead<keyof typeof SIGNALS>> {
  const row = await env.DB.prepare(
    "SELECT count(*) AS requests, sum(state = 'succeeded') AS succeeded, sum(state IN ('failed','cancelled','interrupted')) AS failed FROM requests WHERE started_ms >= ?",
  )
    .bind(Math.floor(now / DAY) * DAY)
    .first<{ requests: number; succeeded: number; failed: number }>();
  // Two days keep a stuck call visible past UTC midnight until the daily sweep marks it interrupted. A batch turn may
  // run for its context's lifetime (store.ts BATCH_STUCK_MS), a private batch until its caller collects it
  // (PRIVATE_BATCH_STUCK_MS).
  const { results: stuck } = await env.DB.prepare(
    `SELECT model, count(*) AS calls, min(started_ms) AS oldest FROM requests
        WHERE state = 'running' AND started_ms >= ?1 AND started_ms < ?2 AND ${batchLostSql('?3', '?4')} GROUP BY model`,
  )
    .bind(now - 2 * DAY, now - 15 * 60000, now - BATCH_STUCK_MS, now - PRIVATE_BATCH_STUCK_MS)
    .all<StuckCalls>();
  const { drill, pause, cleanup, ...backup } = await engine(env).report();
  // Router's own estimates for the budget cycle (design.md "Anthropic estimate"), and the spend and key signals.
  const store = new Store(env);
  const spend = await spendAndKeySignals(env, store, now);
  // contracts/model-budget-v1's premises, checked on the Router's own settles (budget.ts premiseReport); a failed read
  // leaves the counters out and raises nothing.
  const premises = await store
    .budget()
    .then(async (budget) => {
      const breaches = await store.premiseBreaches(budgetCycle(budget, now).name, now - BATCH_BREACH_MS);
      return premisesOf(budget, breaches, now);
    })
    .catch(() => null);
  const calls = {
    requests_today: row?.requests ?? 0,
    succeeded_today: row?.succeeded ?? 0,
    failed_today: row?.failed ?? 0,
    interrupted: stuck.reduce((sum, { calls }) => sum + calls, 0),
  };
  const breaches =
    premises === null
      ? {}
      : {
          budget_calls_over_bound_cycle: premises.calls,
          budget_batches_over_reservation_cycle: premises.batches,
        };
  return {
    modes: { maintenance },
    ...joinParts(
      { counters: calls, signals: callSignals(now, { stuck, premises, pause, maintenance }) },
      { jobs: [cleanup, ...(backup.job ? [backup.job] : [])] },
      backupOps(backup.backup, now),
      drillOps(drill, now, DRILL_PACE),
      spend,
      { counters: breaches },
    ),
    down: spend.down,
  };
}

/** Without D1 or RouterEngine the Router is down (status_unavailable), and the status still says so in time. */
async function status(env: Env): Promise<wire.OpsStatus> {
  const now = Date.now();
  const maintenance = env.MAINTENANCE_MODE === 'true';
  const found = await within('status', STATUS_READ_MS, readStatus(env, now, maintenance)).catch(() => null);
  const frame = {
    app: 'model-router',
    cards: SIGNALS,
    now,
    host: env.PUBLIC_HOST,
    milliseconds: true,
    capabilities: MODEL_ROUTER_CAPABILITIES,
    knownModes: { maintenance },
  };
  return writeStatus(frame, () => {
    if (found === null) throw new Error('unavailable');
    return found;
  });
}

/** runOp and getOpRun reach only RouterEngine's own storage: no D1 statement. */
const Answers = opsEntrypoint<Env>({
  status,
  runs: {
    runOp: (env, input) => engine(env).runOp(input),
    getOpRun: (env, runId) => engine(env).getOpRun(runId),
  },
});

export class Ops extends Answers {
  /** listSettings(request): which budget this Worker uses, and why the newest one is not it (settings.ts). */
  listSettings(request: settings.ListSettingsRequest): Promise<settings.ListSettingsResponse> {
    return listSettings([request], [budgetSetting(this.env.DB)]);
  }
}
