/**
 * Ops (contracts/ops-v1): Home's view of Personal MCP through its service binding, never a public route. The status says
 * how the connection, its event sources, the backup and the restore drill do; with capability `guard` Home spaces the
 * background checks out while it sheds (guard.ts), and with `op_catalog` the same entrypoint answers ops.catalog.v1
 * (op-runs.ts) from the SubscriptionStore's run ledger.
 */
import { drillOps, verifyOps } from '@ziyixi/backup-kit';
import { storeReport, type StoreReport } from '@ziyixi/backup-kit/store';
import { causeMetrics, joinParts, type SignalFacts, writeStatus } from '@ziyixi/ops-kit';
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { STORE_OBJECT, type Env } from './env.ts';
import { guardOps, readGuardInput } from './guard.ts';
import type { SubscriptionStore } from './store.ts';
import { SIGNALS } from './signals.ts';

/** What the status names while the store answers it: ops-v1's guard (guard.ts) and ops.catalog.v1 operation runs (op-runs.ts). */
export const PERSONAL_MCP_CAPABILITIES = ['guard', 'op_catalog'] as const;

/** The backup of a store that has none. */
const NO_BACKUP: StoreReport = { backup: null, verify: null, copy: null, restoring: false, unrestored: null };

type ConnectionStatus = Awaited<ReturnType<SubscriptionStore['status']>>;

/** The connection's counters: subscriptions, deliveries, work, and when a tool, a subscription, a source and a delivery last ran. */
function connectionCounters(status: ConnectionStatus, failed: number): Record<string, number> {
  const counters: Record<string, number> = {
    active_subscriptions: status.subscriptions,
    pending_deliveries: status.deliveries.pending ?? 0,
    accepted_deliveries: status.deliveries.accepted ?? 0,
    failed_deliveries: failed,
    open_work: status.work.open,
    waiting_work: status.work.waiting,
    unhandled_work_reports: status.work.pending_reports,
  };
  if (status.last_tool_at) counters.last_tool_at_ms = status.last_tool_at;
  if (status.last_subscription_at) counters.last_subscription_at_ms = status.last_subscription_at;
  const checked = status.sources.flatMap((source) => (source.checked_at === null ? [] : [source.checked_at]));
  if (checked.length) counters.last_source_check_at_ms = Math.max(...checked);
  if (status.last_delivery) {
    counters.last_event_at_ms = Date.parse(status.last_delivery.event_at);
    if (status.last_delivery.accepted_at) counters.last_delivery_at_ms = status.last_delivery.accepted_at;
  }
  return counters;
}

/** The connection's own signals: failed deliveries, a rejected subscription and unavailable sources. */
function connectionSignals(status: ConnectionStatus, failed: number) {
  const signals: SignalFacts<keyof typeof SIGNALS>[] = [];
  if (failed > 0) signals.push({ code: 'delivery_failed', metrics: { count: failed } });
  if (status.last_subscription_request?.phase === 'rejected')
    signals.push({
      code: 'subscription_rejected',
      metrics: { rpc_code: status.last_subscription_request.rpc_code ?? 0 },
    });
  const silent = status.sources.filter((source) => source.error_code !== null);
  if (silent.length > 0)
    signals.push({
      code: 'source_unavailable',
      metrics: { count: silent.length, ...causeMetrics(silent.map(({ error_code: code }) => [code, 1])) },
    });
  return signals;
}

function connectionOps(status: ConnectionStatus) {
  const failed = status.deliveries.failed ?? 0;
  return { counters: connectionCounters(status, failed), signals: connectionSignals(status, failed) };
}

/** The status of what the store says, or of a store that does not answer: down, `status_unavailable`, no capability. */
export function buildOpsStatus(status?: ConnectionStatus, now = Date.now(), backup = NO_BACKUP): wire.OpsStatus {
  const frame = {
    app: 'personal-mcp',
    cards: SIGNALS,
    now,
    host: null,
    milliseconds: true,
    capabilities: status ? PERSONAL_MCP_CAPABILITIES : [],
    knownModes: { maintenance: false },
  };
  return writeStatus(frame, () => {
    if (!status) throw new Error('unavailable');
    const guard = guardOps(status.guard, now);
    const parts = joinParts(
      connectionOps(status),
      storeReport(backup, now),
      verifyOps(backup.verify),
      drillOps(status.drill, now),
      guard,
    );
    // A store that waits for its restore refuses every request: the app is in maintenance until it is done.
    const maintenance = backup.restoring;
    return { modes: { maintenance }, guard: guard.guard, ...parts };
  });
}

function store(env: Env): DurableObjectStub<SubscriptionStore> {
  return env.SUBSCRIPTIONS.get(env.SUBSCRIPTIONS.idFromName(STORE_OBJECT));
}

/**
 * Home reads this private binding; it does not trigger tool calls or source refreshes. Every input is read strictly
 * before the store is reached. setGuard spaces out the Alarm's source and Watch feed checks while Home sheds (guard.ts).
 */
export const Ops = opsEntrypoint<Env>({
  status: (env) =>
    store(env)
      .getOpsStatus()
      .catch(() => buildOpsStatus()),
  setGuard: (env, input) => store(env).setGuard(readGuardInput(input)),
  runs: {
    runOp: (env, input) => store(env).runOp(input),
    getOpRun: (env, runId) => store(env).getOpRun(runId),
  },
});
