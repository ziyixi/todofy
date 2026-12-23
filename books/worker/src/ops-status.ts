/**
 * contracts/ops-v1 for books (proto/ops/v1/ops.proto): the status its `Ops` entrypoint (index.ts) answers, written by
 * @ziyixi/ops-kit, which checks the contract's rules before a byte leaves. Kept free of `cloudflare:workers` so Node
 * tests import it.
 *
 * Signals, each in app.toml's app_only_signals: access_not_configured (critical: it stops every owner page),
 * maintenance_mode (critical: a restore is unfinished), conversion_stuck (warning: for two hours the converter, which
 * asks every half minute, has shown no sign of itself while a book waits, or no model has read a book's pages) and the
 * backup's and its second copy's (backup.ts). No title, author or word of a book leaves the app.
 */
import { storeReport } from '@ziyixi/backup-kit/store';
import { joinParts, statusSignal, writeStatus } from '@ziyixi/ops-kit';
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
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
      const signals = [
        ...(facts.access ? [] : [statusSignal('access_not_configured', Severity.CRITICAL, {})]),
        ...(facts.waitedMs > STUCK_MS
          ? [statusSignal('conversion_stuck', Severity.WARNING, { waiting_books: facts.waiting })]
          : []),
      ];
      const shelf = { counters: { books: facts.books, waiting_books: facts.waiting }, signals };
      return { modes: { maintenance: facts.restoring }, ...joinParts(shelf, storeReport(facts, now)) };
    },
  );
}
