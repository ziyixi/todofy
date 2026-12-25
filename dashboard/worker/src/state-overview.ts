/**
 * HomeState's views of the last two weeks: the production ledger with its release history, read from the deploy-state
 * branch by the tick and by an open page (release-ledger.ts, release-history.ts), and the overview, folded from what the
 * ticks stored (system-overview.ts).
 */
import type { ReleasesView } from '@ziyixi/proto/dashboard/ui/v1/releases_view_wire';
import { entryState } from './evaluate.ts';
import { actionsConfig } from './github-actions.ts';
import { ITEMS_TABLE } from './items/schema.ts';
import { HISTORY_END, HISTORY_PREFIX, releaseHistoryView, type CommitRow } from './release-history.ts';
import { pollLedger, storedLedger, VIEW_BUDGET, type LedgerDoc, type LedgerPoll } from './release-ledger.ts';
import { releasesView } from './releases-view.ts';
import { lossOf } from './signal-cards.ts';
import { HomeViews } from './state-views.ts';
import {
  OVERVIEW_ITEMS_MAX,
  overviewFirstDay,
  overviewStart,
  systemOverview,
  type ItemRow,
} from './system-overview.ts';
import { utcDay } from './time.ts';

export abstract class HomeOverview extends HomeViews {
  private ledgerRead: Promise<LedgerDoc> | null = null;

  /**
   * The tick's read of the production ledger on the deploy-state branch (release-ledger.ts): at most one request, its
   * document rewritten only when it changed. Returns the outcome's code for the tick's log.
   */
  protected async readLedger(now: number): Promise<string> {
    const raw = this.doc<unknown>('release_ledger');
    const result = await pollLedger(this.env, storedLedger(raw), now);
    this.keepLedger(raw, result, now);
    return result.outcome;
  }

  /** Stores what a read of the ledger changed: its document, and history.json's days (release-history.ts). */
  private keepLedger(before: unknown, read: LedgerPoll, now: number): void {
    if (JSON.stringify(read.doc) !== JSON.stringify(before)) this.putDoc('release_ledger', read.doc, now);
    if (read.history === undefined) return;
    const kept = this.historyDocs();
    for (const { key } of kept) if (!(key.slice(HISTORY_PREFIX.length) in read.history)) this.deleteDoc(key);
    const docs = new Map(kept.map((row) => [row.key, row.doc]));
    for (const [day, commits] of Object.entries(read.history)) {
      if (docs.get(`${HISTORY_PREFIX}${day}`) !== JSON.stringify(commits)) {
        this.putDoc(`${HISTORY_PREFIX}${day}`, commits, now);
      }
    }
  }

  /** The stored days of the release history. */
  private historyDocs(): { key: string; doc: string }[] {
    return this.rows<{ key: string; doc: string }>(
      'SELECT key, doc FROM state WHERE key >= ? AND key < ?',
      HISTORY_PREFIX,
      HISTORY_END,
    );
  }

  /**
   * GetReleasesView (releases-view.ts): the production ledger, read first when its tree's last read is over
   * LEDGER_VIEW_FRESH_MS old (pollLedger with VIEW_BUDGET: the tree and each changed file, at most
   * RELEASES_CALLS_PER_VIEW requests), so the page shows what the branch says now and not the tick's slower read.
   */
  async releasesView(at: number | null = null): Promise<ReleasesView> {
    const now = at ?? Date.now();
    const ledger = await this.freshLedger(now);
    const config = actionsConfig(this.env);
    return releasesView(ledger, config?.repository ?? null, now, {
      releaseUnits: this.releaseUnits,
      privateWorkflows: this.privateWorkflows,
    });
  }

  /**
   * The ledger as an open page needs it; pages that ask at the same time share one read. Refused while a restore is
   * unfinished, one that started during the read too: its writes would take a restored row's place.
   */
  private freshLedger(now: number): Promise<LedgerDoc> {
    const read = async () => {
      this.refuseWhileRestoring();
      const raw = this.doc<unknown>('release_ledger');
      const result = await pollLedger(this.env, storedLedger(raw), now, undefined, VIEW_BUDGET);
      this.refuseWhileRestoring();
      this.keepLedger(raw, result, now);
      return result.doc;
    };
    this.ledgerRead ??= read().finally(() => {
      this.ledgerRead = null;
    });
    return this.ledgerRead;
  }

  /** GetReleaseHistory's JSON (release-history.ts): the last two weeks' releases, read like GetReleasesView. */
  async releaseHistory(at: number | null = null): Promise<string> {
    const now = at ?? Date.now();
    await this.freshLedger(now);
    const days = Object.fromEntries(
      this.historyDocs().map((row) => [row.key.slice(HISTORY_PREFIX.length), JSON.parse(row.doc) as CommitRow[]]),
    );
    return JSON.stringify(releaseHistoryView(days, this.releaseUnits, now));
  }

  /** GetSystemOverview's JSON (system-overview.ts): from what the ticks stored; it calls nothing. Refused while a restore
   * is unfinished, which fills those documents. */
  systemOverview(at: number | null = null): string {
    this.refuseWhileRestoring();
    const now = at ?? Date.now();
    const input = this.evalInput(now);
    const watched = this.registry.entries.filter((entry) => {
      const { level } = entryState(entry, input, this.registry);
      return level !== 'link' && level !== 'unmonitored';
    });
    const overview = systemOverview({
      now,
      watched: watched.map((entry) => entry.id),
      map: this.map,
      days: this.statusDays.days(overviewFirstDay(now), utcDay(now)),
      statuses: input.statuses,
      items: this.rows<Omit<ItemRow, 'loss'> & Record<string, SqlStorageValue>>(
        `SELECT app, code, active, opened_at, last_seen FROM ${ITEMS_TABLE}
         WHERE last_seen >= ? ORDER BY opened_at DESC LIMIT ?`,
        overviewStart(now),
        OVERVIEW_ITEMS_MAX,
      ).map((item) => ({ ...item, loss: lossOf(this.registry.signals, item.app, item.code) })),
    });
    return JSON.stringify(overview);
  }
}
