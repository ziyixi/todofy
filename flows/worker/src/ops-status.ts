/**
 * contracts/ops-v1 for flows (proto/ops/v1/ops.proto): answers Home's Ops status binding.
 * Kept free of `cloudflare:workers` so Node unit tests can import it directly.
 */
import { storeReport, type StoreReport } from '@ziyixi/backup-kit/store';
import { joinParts, statusSignal, writeStatus } from '@ziyixi/ops-kit';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';

export interface StateReport extends StoreReport {
  readonly flows: number;
  readonly activeRuns: number;
  readonly failedRuns: number;
  readonly stuckFlows: number;
}

export interface AppFacts extends StateReport {
  readonly access: boolean;
  readonly host: string | null;
}

export function appStatus(facts: AppFacts, now: number): wire.OpsStatus {
  return writeStatus(
    { app: 'flows', now, host: facts.host, capabilities: [], knownModes: { maintenance: facts.restoring } },
    () => {
      const signals = [
        ...(facts.access ? [] : [statusSignal('access_not_configured', Severity.CRITICAL, {})]),
        ...(facts.failedRuns > 0
          ? [statusSignal('run_failed', Severity.WARNING, { failed_runs: facts.failedRuns })]
          : []),
        ...(facts.stuckFlows > 0
          ? [statusSignal('start_stuck', Severity.WARNING, { stuck_flows: facts.stuckFlows })]
          : []),
      ];
      const own = {
        counters: {
          flows: facts.flows,
          active_runs: facts.activeRuns,
          failed_runs: facts.failedRuns,
          stuck_flows: facts.stuckFlows,
        },
        signals,
      };
      return { modes: { maintenance: facts.restoring }, ...joinParts(own, storeReport(facts, now)) };
    },
  );
}
