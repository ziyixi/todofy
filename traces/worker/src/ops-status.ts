/**
 * contracts/ops-v1 for traces: the status its `Ops` entrypoint (ops.ts) answers, written by @ziyixi/ops-kit, which
 * checks the contract's rules before a byte leaves. Kept free of `cloudflare:workers` so Node tests import it.
 *
 * Signals, each a [[signals]] card of app.toml: ingest_not_configured (every export is refused),
 * ingest_silent (exports came before and stopped), archive_late (a closed day waits for the archive),
 * maintenance_mode (the archive's index is being restored) and the backup's and its second copy's.
 */
import { storeReport } from '@ziyixi/backup-kit/store';
import { causeMetrics, joinParts, statusSignal, writeStatus } from '@ziyixi/ops-kit';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import type { StateReport } from './state.ts';
import { SIGNALS } from './signals.ts';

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
  if (!ingest) return [statusSignal('ingest_not_configured')];
  if (receivedAt === null || now - receivedAt < SILENT_MS) return [];
  return [statusSignal('ingest_silent', { hours: Math.floor((now - receivedAt) / HOUR_MS) })];
}

export function appStatus(facts: AppFacts, now: number): wire.OpsStatus {
  return writeStatus(
    { app: 'traces', cards: SIGNALS, now, host: null, capabilities: [], knownModes: { maintenance: facts.restoring } },
    () => {
      const app = {
        counters: {
          requests_24h: facts.requests,
          failed_requests_24h: facts.failed,
          archived_days: facts.archivedDays,
        },
        signals: [
          ...ingestSignals(facts, now),
          ...(facts.lateDays >= LATE_DAYS
            ? [statusSignal('archive_late', { days: facts.lateDays, ...causeMetrics([[facts.archiveFailure, 1]]) })]
            : []),
        ],
      };
      return { modes: { maintenance: facts.restoring }, ...joinParts(app, storeReport(facts, now)) };
    },
  );
}
