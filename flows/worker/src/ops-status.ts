/**
 * contracts/ops-v1 for flows (proto/ops/v1/ops.proto): answers Home's Ops status binding.
 * Kept free of `cloudflare:workers` so Node unit tests can import it directly.
 */
import { storeReport, type StoreReport } from '@ziyixi/backup-kit/store';
import { accessSignals, joinParts, statusSignal, writeStatus } from '@ziyixi/ops-kit';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { SIGNALS } from './signals.ts';

export interface StateReport extends StoreReport {
  readonly flows: number;
  readonly activeRuns: number;
  readonly failedRuns: number;
  readonly stuckFlows: number;
}

export interface AppFacts extends StateReport {
  /** The settings that keep every owner request from being verified; none when it can be. */
  readonly accessProblems: readonly string[];
  readonly host: string | null;
}

export function appStatus(facts: AppFacts, now: number): wire.OpsStatus {
  return writeStatus(
    {
      app: 'flows',
      cards: SIGNALS,
      now,
      host: facts.host,
      capabilities: [],
      knownModes: { maintenance: facts.restoring },
    },
    () => {
      const signals = [
        ...accessSignals(facts.accessProblems),
        ...(facts.failedRuns > 0 ? [statusSignal('run_failed', { count: facts.failedRuns })] : []),
        ...(facts.stuckFlows > 0 ? [statusSignal('start_stuck', { count: facts.stuckFlows })] : []),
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
