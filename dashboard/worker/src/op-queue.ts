/**
 * Home's operation queue (docs/design.md §15): the runs and undos the guardrails accepted (guardrails/ledger.ts, rows of
 * `ops_runs` written `queued`) run from HomeState's Alarm, never from the tick, a bounded batch per Alarm. Their results
 * land in the ledger, in the audit (one `run_result` row each, by the run's own connection, lease or request id and
 * rule) and on the item: its expected signals follow the run's end (items/store.ts retime), and the agent's view of the
 * item lists its runs with their verification (guardrails/verify.ts).
 *
 * - An app's operation (registry method `run_op`) is an ops.catalog.v1 run (op-catalog-client.ts): runOp with Home's
 *   run id, then getOpRun on later Alarms (the first a minute later, each next one twice as long, at most POLL_MAX_MS
 *   apart) until the app's run ends, at most CALLS_MAX calls in all. The row is written `sent` before the call leaves:
 *   a lost answer (a timeout, an unreachable app, an unreadable answer) is read on the next Alarm and sent again, with
 *   the same run id and input, only when the app answers that it has no such run, at most SENDS_MAX sends (an app's runs
 *   are idempotent per run id). A run the app held and no longer knows is `lost` (`not_found`).
 * - A VPS app's operation (method `platform_op`) is the deployment daemon's, through Home's signed client
 *   (platform-ops-client.ts): RunOperation with the run's id as its nonce, then GetOperation, on the same schedule and
 *   with the same rules for a lost answer. The daemon's operation is its receipt: its state, code and counts end the
 *   run in the ledger. A send again is signed afresh with the same nonce: the daemon refuses it (`nonce_reused`, read
 *   again later) if the first one landed after all, so it never runs twice.
 * - ops-v1's guard (method `set_guard`, the operation `shed`) and Home's own operations (method `home`) are HomeState's
 *   (HomeOperations): a shed is the app's override through the guard's own setGuard path, its undo removes it again;
 *   Home's operations are its existing code paths. A start found `sent` on a later Alarm was interrupted: it is resumed
 *   only where that is safe to repeat (a shed, a website request, a canary already created), else it ends `lost`
 *   (`interrupted`) and never runs twice; a shed undone or replaced meanwhile ends `lost` (`undone`) instead.
 * - Home's synthetic self-test operations (guardrails/selftest.ts) do nothing: their runs end `succeeded` at once, with
 *   no call (an agent's is refused while the agent is off).
 * - Before any call a run is refused, with Home's code, when the registry no longer declares its operation
 *   (`not_offered`), when it was undone before it was sent (`undone`), when the declaration refuses its caller
 *   (`via_refused`), when it was accepted more than DISPATCH_MAX_AGE_MS ago (`dispatch_expired`, a send again included:
 *   an approval of hours ago does not act now), and an undo of an operation without one (`undo_not_offered`). An
 *   agent's run that has not reached its app yet, a send again included, is refused too while the agent may not act
 *   (its mode in effect below `allow_t1`, under a draft or invalid policy too: `agent_off`, `agent_read_only`) or the
 *   policy no longer offers its operation (`op_unknown`, `not_available`): stopping the agent stops its runs accepted
 *   and not sent yet; the owner's runs and undos go on.
 *
 * Bounds: an Alarm reads at most QUEUE_ROWS_PER_ALARM due rows, makes at most QUEUE_CALLS_PER_ALARM calls of runOp,
 * getOpRun and setGuard and starts at most HOME_OPS_PER_ALARM of Home's own operations, each within its own bound
 * (homeOperationCalls): queueOutboundPerAlarm() calls in all, within MAX_OUTBOUND_PER_ALARM, of them
 * queueWorkerCallsPerAlarm() into other Workers, within MAX_WORKER_CALLS. A run that does not fit
 * waits for the next Alarm. A tick runs none of it, so its own bound (registry.ts outboundPerTick) is unchanged.
 */
import type * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_wire';
import type { OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import { CANARY_MANUAL_PER_DAY, MAX_OUTBOUND_PER_TICK, type OpsApp } from './api-types.ts';
import { BACKUP_VERIFY_OPERATION } from './backup-verify.ts';
import { effectEnd, Ledger, numbers, type Dispatch, type LedgerRow } from './guardrails/ledger.ts';
import { lookupOp } from './guardrails/rules.ts';
import { isSelftestOp } from './guardrails/selftest.ts';
import type { Switches } from './guardrails/switches.ts';
import { recordAudit, type AuditRef, type ReadRows } from './items/audit.ts';
import { isCode, type Via } from './items/schema.ts';
import type { ItemStorage, ItemStore } from './items/store.ts';
import { getOpRun, runOp } from './op-catalog-client.ts';
import type { Bindings } from './ops-client.ts';
import type { PlatformOps } from './platform-ops-client.ts';
import type { PolicyState } from './ops-policy.ts';
import { outboundPerRefresh, REGISTRY, workerCallsPerRefresh } from './registry.ts';
import type { OperationDef, OpVia, RegistryDef } from './registry-types.ts';
import { HOUR_MS, iso, MINUTE_MS, parseTimestamp } from './time.ts';

/** runOp, getOpRun and setGuard calls one Alarm makes at most. */
export const QUEUE_CALLS_PER_ALARM = 4;
/** Home's own operations one Alarm starts at most (each with its own calls: homeOperationCalls). */
export const HOME_OPS_PER_ALARM = 1;
/** Due rows one Alarm reads at most; those that need no call (a refusal, a read of Home's own state) cost none. */
export const QUEUE_ROWS_PER_ALARM = 16;
/** An Alarm's outbound calls at most, as a tick's; its calls into other Workers stay within MAX_WORKER_CALLS. */
export const MAX_OUTBOUND_PER_ALARM = MAX_OUTBOUND_PER_TICK;
/**
 * A run not started at its app within this of its acceptance (a first send, or a send again after the app answered that
 * it has no such run) is refused (`dispatch_expired`).
 */
export const DISPATCH_MAX_AGE_MS = HOUR_MS;
/** A run is read again this long after the queue's first call for it, each next time twice as long, at most POLL_MAX_MS. */
export const POLL_FIRST_MS = MINUTE_MS;
export const POLL_MAX_MS = 30 * MINUTE_MS;
/** The queue's calls for one run at most (sends and reads): about ten hours of reads; then it is `lost` (`poll_exhausted`). */
export const CALLS_MAX = 24;
/** runOp sends of one run at most; then it is `lost` (`no_answer`). */
export const SENDS_MAX = 3;
/** The expected signals of a run that ended without a timed effect hold this long after its end: until Home read the app again. */
export const EXPECT_AFTER_MS = HOUR_MS;
/** The outbound calls one start of the canary makes at most: Mail Hero's and Todofy's statuses when due, and startCanary. */
export const CANARY_START_CALLS = 3;

/** The longest window of expected usage Home's operation `usage_window` registers (the owner's on Home may last longer). */
export const USAGE_WINDOW_MAX_HOURS = 72;

/** What Home's own code holds of each of its operations, as dashboard/app.toml `[[operations]]` declares them. */
export interface HomeOperationFacts {
  readonly tier: 'T1' | 'T2';
  readonly undo: 'idempotent' | 'expires' | 'manual';
  readonly until_max_hours: number | null;
  readonly target: string | null;
  /** Home's own limit of runs per UTC day; null: none. */
  readonly per_utc_day: number | null;
  /** Who may ask, when Home refuses everyone else; null: anyone. */
  readonly via: readonly OpVia[] | null;
}

/**
 * Home's own operations, as HomeState runs them (state.ts; test/home-operations.test.ts holds dashboard/app.toml's
 * declarations equal to this table):
 * - `refresh`: RefreshHomeView's work (the due statuses and probes, each app's status at most every ten minutes, the
 *   scope at most once a minute), then the digest; it changes no app.
 * - `canary_run`: a manual canary run of its own, apart from the owner's (CANARY_MANUAL_PER_DAY of those a UTC day, and
 *   as many of these), one canary at a time and only while the canary is switched on.
 * - `website_sync`: the website relay's sync request, with the run's id as its request id: sent once, an unconfirmed
 *   one only read again.
 * - `switch_quota_plan`: the quota plan switched to the other one (Workers Free's daily allowances or Paid's monthly
 *   inclusions), the guard and the digest judged again; only the owner asks it, on Home.
 * - `usage_window`: a window of expected usage from the run's start (from the day before's start when run from a line's
 *   anomaly item, usage-history.ts windowStartOf) to its end, for the line of the run's item or every line, without an
 *   amount; it only changes what Home reports, and ends by itself.
 * - `backup_verify`: the newest complete backup read back from Home's own bucket and checked against its manifest
 *   (backup-verify.ts), once a UTC day; its start only records the run, the Alarm's own steps read the bucket.
 */
export const HOME_OPERATIONS = {
  refresh: { tier: 'T1', undo: 'idempotent', until_max_hours: null, target: null, per_utc_day: null, via: null },
  canary_run: {
    tier: 'T1',
    undo: 'idempotent',
    until_max_hours: null,
    target: null,
    per_utc_day: CANARY_MANUAL_PER_DAY,
    via: null,
  },
  website_sync: { tier: 'T1', undo: 'idempotent', until_max_hours: null, target: null, per_utc_day: null, via: null },
  switch_quota_plan: {
    tier: 'T2',
    undo: 'manual',
    until_max_hours: null,
    target: null,
    per_utc_day: null,
    via: ['owner_home'],
  },
  usage_window: {
    tier: 'T1',
    undo: 'expires',
    until_max_hours: USAGE_WINDOW_MAX_HOURS,
    target: null,
    per_utc_day: null,
    via: null,
  },
  backup_verify: BACKUP_VERIFY_OPERATION,
} as const satisfies Readonly<Record<string, HomeOperationFacts>>;
export type HomeOperation = keyof typeof HOME_OPERATIONS;

export function isHomeOperation(op: string): op is HomeOperation {
  return Object.hasOwn(HOME_OPERATIONS, op);
}

/** The outbound calls one start of Home's operation `op` makes at most. */
export function homeOperationCalls(op: HomeOperation, registry: RegistryDef = REGISTRY): number {
  switch (op) {
    case 'refresh':
      return outboundPerRefresh(registry);
    case 'canary_run':
      return CANARY_START_CALLS;
    case 'website_sync':
      return 1;
    case 'switch_quota_plan':
      // The guard's setGuard on each guarded app that needs it.
      return registry.entries.filter((entry) => entry.status.type === 'ops_v1' && entry.status.guard).length;
    case 'usage_window':
      return 0;
    case 'backup_verify':
      // Its R2 reads are the Alarm's verification steps (state.ts), never the queue's.
      return 0;
  }
}

/** The calls a resumed run of Home's operation `op` makes: a website request is read again; the others read Home's own state. */
const RESUME_CALLS: Readonly<Record<HomeOperation, number>> = {
  refresh: 0,
  canary_run: 0,
  website_sync: 1,
  switch_quota_plan: 0,
  usage_window: 0,
  backup_verify: 0,
};

/** The outbound calls one Alarm's queue step makes at most. */
export function queueOutboundPerAlarm(registry: RegistryDef = REGISTRY): number {
  const home = Math.max(
    ...(Object.keys(HOME_OPERATIONS) as HomeOperation[]).map((op) => homeOperationCalls(op, registry)),
  );
  return QUEUE_CALLS_PER_ALARM + HOME_OPS_PER_ALARM * home;
}

/**
 * The calls into other Workers one Alarm's queue step makes at most (within MAX_WORKER_CALLS): each runOp, getOpRun and
 * setGuard, and a Home operation's calls but a refresh's probes, which are fetches.
 */
export function queueWorkerCallsPerAlarm(registry: RegistryDef = REGISTRY): number {
  const home = Math.max(
    ...(Object.keys(HOME_OPERATIONS) as HomeOperation[]).map((op) =>
      op === 'refresh' ? workerCallsPerRefresh(registry) : homeOperationCalls(op, registry),
    ),
  );
  return QUEUE_CALLS_PER_ALARM + HOME_OPS_PER_ALARM * home;
}

/** How a run is under way or ended, as HomeState's own code (HomeOperations) or an app's answer says. */
export interface RunOutcome {
  /** `running`: not ended yet (the queue reads it again); else how it ended. */
  readonly state: 'running' | 'succeeded' | 'failed' | 'refused' | 'lost';
  readonly code?: string | null;
  readonly counters?: Readonly<Record<string, number>>;
  readonly started_at?: number | null;
  readonly finished_at?: number | null;
  readonly effect_until?: number | null;
}

/** What HomeState runs itself (state.ts): Home's own operations and ops-v1's guard. */
export interface HomeOperations {
  /** Home's operation `op` of `run` (method `home`), the first time. */
  start(op: HomeOperation, run: LedgerRow, now: number): Promise<RunOutcome>;
  /** One of them started before, or interrupted: how it is now, never a second start of what is not safe to repeat. */
  resume(op: HomeOperation, run: LedgerRow, now: number): Promise<RunOutcome>;
  /** The guard's shed of `run` until its end, through setGuard (one call at most); repeating it is harmless. */
  shed(run: LedgerRow, now: number): Promise<RunOutcome>;
  /** `run`'s undo of the shed `of` (one setGuard call at most); repeating it is harmless. */
  unshed(run: LedgerRow, of: LedgerRow | null, now: number): Promise<RunOutcome>;
}

export interface QueueDeps {
  readonly storage: ItemStorage;
  readonly readRows: ReadRows;
  readonly registry: RegistryDef;
  readonly env: Bindings;
  readonly inbox: ItemStore;
  /** The app's last successful status (the capabilities runOp needs), null before one. */
  readonly status: (app: OpsApp) => OpsStatus | null;
  readonly home: HomeOperations;
  /** The deployment daemon's operations method, through Home's signed client (platform-ops-client.ts). */
  readonly platform: PlatformOps;
  /** HomeState's loaded policy state, and the guardrails' switches: whether the agent's runs may still be sent. */
  readonly policy: () => PolicyState;
  readonly switches: Switches;
}

/** What one Alarm's step did: rows it looked at, ended and left waiting, rows that did not fit its bounds, calls it made. */
export interface QueueStep {
  readonly due: number;
  readonly ended: number;
  readonly waiting: number;
  readonly deferred: number;
  readonly calls: number;
}

/** RunOpInput.via of a ledger row's connection. */
const VIA_OF: Readonly<Record<Via, OpVia>> = { ops: 'agent', ops_owner: 'owner_mcp', home: 'owner_home' };
/** Answers of a call that say nothing about the run: it is read (or sent) again later. */
const TRANSIENT: ReadonlySet<string> = new Set(['timeout', 'unavailable', 'invalid_output']);
/** The daemon's too: a send again that found the first one landed after all (the nonce is spent) reads it next. */
const PLATFORM_TRANSIENT: ReadonlySet<string> = new Set([...TRANSIENT, 'nonce_reused']);
/** A row's code while it waits to be sent again: the app answered that it has no such run. */
const SEND_AGAIN = 'not_found';

/** A run as the app (or the daemon) answers it: its state, code, times and counts; ops.catalog.v1's OpRun has all of them. */
type RunAnswer = Pick<catalog.OpRun, 'state' | 'code' | 'started_at' | 'finished_at' | 'effect_until' | 'counters'>;
type Answer = { readonly ok: true; readonly value: Partial<RunAnswer> } | { readonly ok: false; readonly code: string };

/**
 * How the queue reaches a run: ops.catalog.v1 over the app's Ops binding, or the deployment daemon's signed method. Both
 * keep a run per id, so a lost answer is read, and sent again only once the far side says it has no such run.
 */
interface Channel {
  send(row: LedgerRow, now: number): Promise<Answer>;
  read(row: LedgerRow): Promise<Answer>;
  /** A send's answers that say nothing about the run. */
  readonly transient: ReadonlySet<string>;
}

type Budget = { calls: number; home: number };
type Did = 'ended' | 'waiting' | 'deferred';

/** RunOpInput.reason: why Home asks, a closed code (never a rule's id). */
function reasonOf(row: LedgerRow): string {
  if (row.kind === 'undo') return 'owner_undo';
  if (row.via === 'ops') return 'agent_rule';
  return row.item === null ? 'owner_command' : 'owner_approval';
}

/** The wait before the next look at a run the queue called `calls` times. */
export function pollDelay(calls: number): number {
  return Math.min(POLL_FIRST_MS * 2 ** Math.max(calls - 1, 0), POLL_MAX_MS);
}

/** The audit's reference of a run: its own connection, lease or request id and rule. */
function refOf(row: LedgerRow): AuditRef {
  return {
    via: row.via,
    ...(row.lease_id === null ? {} : { lease_id: row.lease_id }),
    ...(row.request_id === null ? {} : { request_id: row.request_id }),
    ...(row.rule_id === null ? {} : { rule_id: row.rule_id }),
  };
}

export class OpQueue {
  readonly ledger: Ledger;
  private readonly deps: QueueDeps;

  constructor(deps: QueueDeps) {
    this.deps = deps;
    this.ledger = new Ledger(deps.storage.sql, deps.readRows);
  }

  /** When the next run is due (Infinity: none waits). */
  nextDue(): number {
    return this.ledger.nextDue() ?? Infinity;
  }

  /** One Alarm's batch at `now`, within the bounds above; a run that does not fit stays due. */
  async step(now: number): Promise<QueueStep> {
    const budget: Budget = { calls: QUEUE_CALLS_PER_ALARM, home: HOME_OPS_PER_ALARM };
    const due = this.ledger.due(now, QUEUE_ROWS_PER_ALARM);
    const did: Record<Did, number> = { ended: 0, waiting: 0, deferred: 0 };
    for (const row of due) did[await this.advance(row, now, budget)]++;
    return { due: due.length, ...did, calls: QUEUE_CALLS_PER_ALARM - budget.calls };
  }

  private advance(row: LedgerRow, now: number, budget: Budget): Promise<Did> | Did {
    if (isSelftestOp(row.app, row.op)) return this.selftestStep(row, now);
    const def = this.deps.registry.operations.find(
      (operation) => operation.entry === row.app && operation.id === row.op,
    );
    if (def === undefined) return this.end(row, { state: 'refused', code: 'not_offered' }, now);
    if (row.state === 'queued') {
      // Undone before it was ever sent (the owner's undo of a shed queues behind it): nothing to start, nothing to undo.
      if (row.undone_at !== null) return this.end(row, { state: 'refused', code: 'undone' }, now);
      if (now - row.at > DISPATCH_MAX_AGE_MS) return this.end(row, { state: 'refused', code: 'dispatch_expired' }, now);
      if (def.via !== null && !def.via.includes(VIA_OF[row.via]))
        return this.end(row, { state: 'refused', code: 'via_refused' }, now);
      const refusal = this.agentRefusal(row);
      if (refusal !== null) return this.end(row, { state: 'refused', code: refusal }, now);
    }
    if (row.kind === 'undo') return this.undoStep(row, def, now, budget);
    switch (def.method) {
      case 'run_op':
        return this.callStep(row, now, budget, this.catalog);
      case 'platform_op':
        return this.callStep(row, now, budget, this.platform);
      case 'set_guard':
        return this.guardStep(row, now, budget);
      case 'home':
        return this.homeStep(row, now, budget);
    }
  }

  // ---- an app's run over ops.catalog.v1, or the daemon's over its signed method -----------------------------

  private input(row: LedgerRow): catalog.RunOpInput {
    return {
      run_id: row.run_id,
      op: row.op,
      target: row.target,
      until: row.until === null ? null : iso(row.until),
      reason: reasonOf(row),
      via: VIA_OF[row.via],
    };
  }

  /** ops.catalog.v1 over the app's Ops binding (op-catalog-client.ts). */
  private readonly catalog: Channel = {
    send: (row, now) =>
      runOp(
        this.deps.env,
        row.app as OpsApp,
        this.input(row),
        this.deps.status(row.app as OpsApp),
        now,
        this.deps.registry,
      ),
    read: (row) =>
      getOpRun(this.deps.env, row.app as OpsApp, row.run_id, this.deps.status(row.app as OpsApp), this.deps.registry),
    transient: TRANSIENT,
  };

  /** The deployment daemon's operations method (platform-ops-client.ts): its operation is the run's receipt. */
  private readonly platform: Channel = {
    send: (row, now) => this.deps.platform.run(row.app, row.op, row.run_id, now),
    read: (row) => this.deps.platform.get(row.app, row.op, row.run_id),
    transient: PLATFORM_TRANSIENT,
  };

  private async callStep(row: LedgerRow, now: number, budget: Budget, channel: Channel): Promise<Did> {
    if (row.state === 'queued' || (row.state === 'sent' && row.code === SEND_AGAIN))
      return this.send(row, now, budget, 'deferred', channel);
    if (budget.calls === 0) return 'deferred';
    budget.calls--;
    const read = this.write(row, { calls: row.calls + 1, next_at: now + pollDelay(row.calls + 1) });
    const answer = await channel.read(read);
    if (answer.ok) return this.fromRun(read, answer.value, now);
    if (answer.code !== 'not_found') return this.waitOrLose(read, now);
    // The app holds no such run: one it held is lost; a lost answer is sent again, now when a call is left.
    if (read.state === 'running') return this.end(read, { state: 'lost', code: 'not_found' }, now);
    if (read.sends >= SENDS_MAX) return this.end(read, { state: 'lost', code: 'no_answer' }, now);
    const again = this.write(read, { code: SEND_AGAIN, next_at: now });
    return this.send(again, now, budget, 'waiting', channel);
  }

  /**
   * Why the agent's run `row` may not reach its app now, or null (any other's: null): the agent may not act (its mode in
   * effect), or the policy no longer offers the operation.
   */
  private agentRefusal(row: LedgerRow): string | null {
    if (row.via !== 'ops') return null;
    const state = this.deps.policy();
    const mode = this.deps.switches.effective('agent_mode', state);
    if (mode !== 'allow_t1' || state.policy === null) return mode === 'read_only' ? 'agent_read_only' : 'agent_off';
    const found = lookupOp(state.policy, this.deps.registry, row.app, row.op);
    return found.ok ? null : found.code;
  }

  /**
   * The channel's send (runOp, RunOperation), written `sent` before the call leaves. A send that ends before it calls
   * takes none of the step's calls; with none left the row is `full` (`deferred`, or `waiting` when this step already
   * read it) and sent on the next Alarm.
   */
  private async send(row: LedgerRow, now: number, budget: Budget, full: Did, channel: Channel): Promise<Did> {
    if (row.sends >= SENDS_MAX) return this.end(row, { state: 'lost', code: 'no_answer' }, now);
    // A send again starts the run at the app for the first time (it answered that it has no such run): it is held to a
    // first send's age and the agent's checks (advance() makes them before a first send).
    if (row.sends > 0) {
      if (now - row.at > DISPATCH_MAX_AGE_MS) return this.end(row, { state: 'refused', code: 'dispatch_expired' }, now);
      const refusal = this.agentRefusal(row);
      if (refusal !== null) return this.end(row, { state: 'refused', code: refusal }, now);
    }
    if (budget.calls === 0) return full;
    budget.calls--;
    const sent = this.write(row, {
      state: 'sent',
      calls: row.calls + 1,
      sends: row.sends + 1,
      code: null,
      next_at: now + pollDelay(row.calls + 1),
    });
    const answer = await channel.send(sent, now);
    if (answer.ok) return this.fromRun(sent, answer.value, now);
    if (channel.transient.has(answer.code)) return this.waitOrLose(sent, now);
    // Home's own refusal before a call (not_offered, no_capability, invalid_input, not_configured), the app's rejection,
    // or the daemon's (signature_invalid, request_expired, unauthorized) and the edge's (access_denied).
    return this.end(sent, { state: 'refused', code: answer.code }, now);
  }

  /** The app's run, or the daemon's operation, as it answered it. */
  private fromRun(row: LedgerRow, run: Partial<RunAnswer>, now: number): Did {
    const times = {
      started_at: parseTimestamp(run.started_at),
      effect_until: parseTimestamp(run.effect_until),
      counters: numbers(run.counters ?? {}),
    };
    const finished = parseTimestamp(run.finished_at) ?? now;
    switch (run.state) {
      case 'succeeded':
        return this.end(row, { state: 'succeeded', finished_at: finished, ...times }, now);
      case 'failed':
      case 'refused':
        return this.end(row, { state: run.state, code: run.code ?? run.state, finished_at: finished, ...times }, now);
      default:
        // queued, running, or a state of a newer release: still under way.
        return this.waitOrLose(this.write(row, { state: 'running', code: null, ...times }), now);
    }
  }

  // ---- ops-v1's guard and Home's own operations ---------------------------------------------------------------

  private async guardStep(row: LedgerRow, now: number, budget: Budget): Promise<Did> {
    // An interrupted start (`sent`) undone or replaced since is never applied again: its undo, the owner's override on
    // Home or a longer shed took its place (read afresh: a shed earlier in this step may have replaced it).
    if (row.state !== 'queued' && (this.ledger.get(row.run_id)?.undone_at ?? row.undone_at) !== null)
      return this.end(row, { state: 'lost', code: 'undone' }, now);
    if (budget.calls === 0) return 'deferred';
    budget.calls--;
    const marked = this.write(row, {
      state: 'sent',
      calls: row.calls + 1,
      sends: row.sends + 1,
      next_at: now + pollDelay(row.calls + 1),
    });
    return this.apply(marked, await this.deps.home.shed(marked, now), now);
  }

  private async undoStep(row: LedgerRow, def: OperationDef, now: number, budget: Budget): Promise<Did> {
    if (def.method !== 'set_guard') return this.end(row, { state: 'refused', code: 'undo_not_offered' }, now);
    if (budget.calls === 0) return 'deferred';
    budget.calls--;
    const marked = this.write(row, {
      state: 'sent',
      calls: row.calls + 1,
      sends: row.sends + 1,
      next_at: now + pollDelay(row.calls + 1),
    });
    return this.apply(
      marked,
      await this.deps.home.unshed(marked, row.undo_of === null ? null : this.ledger.get(row.undo_of), now),
      now,
    );
  }

  private async homeStep(row: LedgerRow, now: number, budget: Budget): Promise<Did> {
    const op = row.op;
    if (!isHomeOperation(op)) return this.end(row, { state: 'refused', code: 'not_offered' }, now);
    if (row.state === 'queued') {
      if (budget.home === 0) return 'deferred';
      budget.home--;
      const marked = this.write(row, {
        state: 'sent',
        calls: row.calls + 1,
        sends: row.sends + 1,
        next_at: now + pollDelay(row.calls + 1),
      });
      return this.apply(marked, await this.deps.home.start(op, marked, now), now);
    }
    if (RESUME_CALLS[op] > budget.calls) return 'deferred';
    budget.calls -= RESUME_CALLS[op];
    const marked = this.write(row, { calls: row.calls + 1, next_at: now + pollDelay(row.calls + 1) });
    return this.apply(marked, await this.deps.home.resume(op, marked, now), now);
  }

  private apply(row: LedgerRow, outcome: RunOutcome, now: number): Did {
    if (outcome.state !== 'running') return this.end(row, outcome, now);
    const code = outcome.code !== undefined && outcome.code !== null && isCode(outcome.code) ? outcome.code : null;
    return this.waitOrLose(
      this.write(row, {
        state: 'running',
        code,
        started_at: outcome.started_at ?? row.started_at ?? now,
        effect_until: outcome.effect_until ?? row.effect_until,
        counters: outcome.counters ?? row.counters,
      }),
      now,
    );
  }

  /**
   * A run of Home's synthetic self-test operations (guardrails/selftest.ts): nothing to do and no call, so it ends at
   * once, `succeeded`; the agent's not while the agent is off (`agent_off`), and an undo is not offered.
   */
  private selftestStep(row: LedgerRow, now: number): Did {
    if (row.kind === 'undo') return this.end(row, { state: 'refused', code: 'undo_not_offered' }, now);
    if (row.via === 'ops' && this.deps.switches.effective('agent_mode', this.deps.policy()) === 'off')
      return this.end(row, { state: 'refused', code: 'agent_off' }, now);
    return this.end(row, { state: 'succeeded', started_at: now, finished_at: now }, now);
  }

  // ---- the ledger, the audit and the item ---------------------------------------------------------------------

  /** A run under way: read again at its `next_at`, unless the queue already called it CALLS_MAX times. */
  private waitOrLose(row: LedgerRow, now: number): Did {
    return row.calls >= CALLS_MAX ? this.end(row, { state: 'lost', code: 'poll_exhausted' }, now) : 'waiting';
  }

  private write(row: LedgerRow, changes: Partial<Dispatch>): LedgerRow {
    const next = { ...row, ...changes };
    this.ledger.dispatch(row.run_id, next);
    return next;
  }

  /**
   * Ends `row` as `outcome` says, with its audit row, and moves its expected signals on the item to the run's end: the
   * end of its effect as the app reports it, EXPECT_AFTER_MS after an untimed or a failed one, none for one that never
   * started; a lost one keeps them as they were. An undo that was refused or failed leaves its change in effect.
   */
  private end(row: LedgerRow, outcome: RunOutcome, now: number): Did {
    const state = outcome.state === 'running' ? 'lost' : outcome.state;
    // Every code is kept only as an ops-v1 Code (an app's own may be another format's, e.g. the website relay's longer one).
    const code =
      outcome.code === undefined || outcome.code === null ? null : isCode(outcome.code) ? outcome.code : 'unknown_code';
    this.deps.storage.transactionSync(() => {
      const ended = this.write(row, {
        state,
        code,
        next_at: null,
        started_at: outcome.started_at ?? row.started_at,
        finished_at: outcome.finished_at ?? now,
        effect_until: outcome.effect_until ?? row.effect_until,
        counters: outcome.counters ?? row.counters,
      });
      recordAudit(this.deps.storage.sql, {
        at: now,
        ref: refOf(row),
        item: row.item,
        op: 'run_result',
        params: { run_id: row.run_id, op: row.op },
        result: state === 'succeeded' ? 'ok' : (ended.code ?? state),
        verify: null,
      });
      // An undo that was refused or failed leaves its change in effect.
      if (row.kind === 'undo' && row.undo_of !== null && (state === 'refused' || state === 'failed'))
        this.ledger.markNotUndone(row.undo_of);
      if (row.item === null || state === 'lost') return;
      const end = ended.finished_at ?? now;
      const timed = state === 'succeeded' && row.undo === 'expires' ? effectEnd(ended) : null;
      this.deps.inbox.retime(row.item, row.run_id, state === 'refused' ? null : (timed ?? end + EXPECT_AFTER_MS), now);
    });
    return 'ended';
  }
}
