/**
 * contracts/ops-v1 for traces: the status its `Ops` entrypoint (ops.ts) answers, written by @ziyixi/ops-kit, which
 * checks the contract's rules before a byte leaves. Kept free of `cloudflare:workers` so Node tests import it.
 *
 * Signals, each in app.toml's app_only_signals: ingest_not_configured (critical: every export is refused),
 * ingest_silent (warning: exports came before and stopped), archive_late (warning: a closed day waits for the archive),
 * maintenance_mode (critical: the archive's index is being restored) and the backup's and its second copy's.
 */
import { statusSignal, writeStatus } from '@ziyixi/ops-kit';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { backupSignals } from './backup.ts';
import type { StateReport } from './state.ts';

const HOUR_MS = 3_600_000;
/** Home asks every service for its status all day long, so some span always arrives. */
const SILENT_MS = 3 * HOUR_MS;
/** A closed day is archived within minutes; this many days late, something does not work. */
const LATE_DAYS = 2;

export interface AppFacts extends StateReport {
  /** The deployment names the exporters' token. */
  readonly ingest: boolean;
}

function ingestSignals({ ingest, receivedAt }: AppFacts, now: number) {
  if (!ingest) return [statusSignal('ingest_not_configured', Severity.CRITICAL, {})];
  if (receivedAt === null || now - receivedAt < SILENT_MS) return [];
  return [statusSignal('ingest_silent', Severity.WARNING, { hours: Math.floor((now - receivedAt) / HOUR_MS) })];
}

export function appStatus(facts: AppFacts, now: number): wire.OpsStatus {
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
          ...ingestSignals(facts, now),
          ...(facts.restoring ? [statusSignal('maintenance_mode', Severity.CRITICAL, {})] : []),
          ...(facts.lateDays >= LATE_DAYS
            ? [statusSignal('archive_late', Severity.WARNING, { days: facts.lateDays })]
            : []),
        ],
      };
    },
  );
}
