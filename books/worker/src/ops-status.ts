/**
 * contracts/ops-v1 for books (proto/ops/v1/ops.proto): the status its `Ops` entrypoint (index.ts) answers, written by
 * @ziyixi/ops-kit, which checks the contract's rules before a byte leaves. Kept free of `cloudflare:workers` so Node
 * tests import it.
 *
 * Signals, each in app.toml's app_only_signals: access_not_configured (critical: it stops every owner page),
 * maintenance_mode (critical: a restore is unfinished), conversion_stuck (warning: a book has waited two hours for the
 * converter, which asks every half minute) and the backup's and its second copy's (backup.ts). No title, author or word
 * of a book leaves the app.
 */
import { statusSignal, writeStatus } from '@ziyixi/ops-kit';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { backupSignals } from './backup.ts';
import { STUCK_MS } from './limits.ts';
import type { StateReport } from './state.ts';

export interface AppFacts extends StateReport {
  /** Owner requests can be verified: the Access issuer, audience and owner are complete and no dev bypass refuses. */
  readonly access: boolean;
  /** The page's host, or null. */
  readonly host: string | null;
}

export function appStatus(facts: AppFacts, now: number): wire.OpsStatus {
  return writeStatus(
    { app: 'books', now, host: facts.host, capabilities: [], knownModes: { maintenance: facts.restoring } },
    () => {
      const backup = backupSignals(facts, now);
      return {
        modes: { maintenance: facts.restoring },
        lastBackupAt: backup.lastBackupAt,
        counters: { books: facts.books, waiting_books: facts.waiting, ...backup.counters },
        signals: [
          ...backup.signals.map(({ code, severity, metrics }) => statusSignal(code, severity, metrics)),
          ...(facts.access ? [] : [statusSignal('access_not_configured', Severity.CRITICAL, {})]),
          ...(facts.restoring ? [statusSignal('maintenance_mode', Severity.CRITICAL, {})] : []),
          ...(facts.waitedMs > STUCK_MS
            ? [statusSignal('conversion_stuck', Severity.WARNING, { waiting_books: facts.waiting })]
            : []),
        ],
      };
    },
  );
}
