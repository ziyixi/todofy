/**
 * contracts/ops-v1 for traces: the status its `Ops` entrypoint (ops.ts) answers, written by @ziyixi/ops-kit, which
 * checks the contract's rules before a byte leaves. Kept free of `cloudflare:workers` so Node tests import it.
 *
 * Signals, each in app.toml's app_only_signals: maintenance_mode (critical: the archive's index is being restored) and
 * the backup's and its second copy's. Those about the exports come with the first service that sends any.
 */
import { statusSignal, writeStatus } from '@ziyixi/ops-kit';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { backupSignals } from './backup.ts';
import type { StateReport } from './state.ts';

export function appStatus(facts: StateReport, now: number): wire.OpsStatus {
  return writeStatus(
    { app: 'traces', now, host: null, capabilities: [], knownModes: { maintenance: facts.restoring } },
    () => {
      const backup = backupSignals(facts, now);
      return {
        modes: { maintenance: facts.restoring },
        lastBackupAt: backup.lastBackupAt,
        counters: {
          requests_24h: facts.requests,
          failed_requests_24h: facts.failed,
          archived_days: facts.archivedDays,
          ...backup.counters,
        },
        signals: [
          ...backup.signals.map(({ code, severity, metrics }) => statusSignal(code, severity, metrics)),
          ...(facts.restoring ? [statusSignal('maintenance_mode', Severity.CRITICAL, {})] : []),
        ],
      };
    },
  );
}
