/** The existing Watch feed produces facts; relevance decisions stay in each work record. */
import { RpcStatusError } from '@ziyixi/proto/http-client';
import { toWire } from '@ziyixi/proto/wire-json';
import { RESTORED } from './events.ts';
import { WatchEventSchema, WatchEvent_Kind, type WatchEvent } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import { createWatchClient, type WatchToolEnv } from './watch.ts';
import type { WorkStorage, WorkStore } from './work-store.ts';

export const WATCH_SOURCE_NAME = 'work.watch';
export const WATCH_POLL_INTERVAL_MS = 60_000;
/** The feed's maximum page; the Alarm follows a full page a second later instead of a minute. */
const PAGE_SIZE = 100;
/** The pages one Work tool's refresh reads at most: Watch keeps about 500 events, so this reaches the feed's end. */
const READ_PAGES = 6;
const HEALTH_SUMMARIES: Partial<Record<WatchEvent_Kind, string>> = {
  [WatchEvent_Kind.WATCH_BROKEN]: 'Watch checks are failing. Read its health before relying on this watch.',
  [WatchEvent_Kind.WATCH_PAUSED]:
    'Watch was paused after prolonged failures. Review its health and decide whether to resume.',
};
const GAP_SUMMARY =
  'Watch events could not be read from where this work left off (they expired, or Watch was restored), ' +
  'so changes in that period were not reported here. Read watch_changes for the linked Watches before relying on this work.';
type SourceRow = { state: string; checked_at: number; error_code: string | null };

export class WorkWatchSource {
  private readonly client;
  private refreshing: Promise<void> | undefined;
  /** Whether the last page read said that more events wait. */
  private behind = false;
  private readonly storage: WorkStorage;
  private readonly work: WorkStore;

  constructor(storage: WorkStorage, work: WorkStore, env: WatchToolEnv) {
    this.storage = storage;
    this.work = work;
    this.client = createWatchClient(env);
  }

  /** The source as a caller may trust it: `caught_up` is there, and false, only while read events are not the last. */
  status() {
    const row = this.row();
    return {
      name: WATCH_SOURCE_NAME,
      checked_at: row?.checked_at ?? null,
      error_code: row?.error_code ?? (row ? null : 'not_started'),
      ...(this.behind ? { caught_up: false } : {}),
    };
  }

  hasLinks(): boolean {
    return (
      this.storage.sql
        .exec(
          `SELECT 1 FROM work_links l JOIN work w ON w.id=l.work_id
      WHERE l.type='watch' AND w.state IN ('active','waiting') LIMIT 1`,
        )
        .toArray().length > 0
    );
  }

  /** Establish the starting point before creating a new Watch, not after its first change. */
  async initialize(): Promise<void> {
    const previous = this.row();
    if (previous?.state && this.hasLinks()) return;
    await this.baseline(previous?.state ?? '');
  }

  /**
   * Reads the feed once its last read is `spacing` old. The store's Alarm gives its spacing (a minute, or the shed's
   * while Home sheds, guard.ts) and reads one page. A Work tool gives none: it reads at the minute's and goes on to the
   * feed's end, since its answer is what the caller acts on.
   */
  async refresh(spacing?: number): Promise<void> {
    if (!this.hasLinks()) return;
    this.refreshing ??= this.poll(spacing ?? WATCH_POLL_INTERVAL_MS, spacing === undefined ? READ_PAGES : 1).finally(
      () => {
        this.refreshing = undefined;
      },
    );
    await this.refreshing;
  }

  private row() {
    return this.storage.sql
      .exec<SourceRow>('SELECT state,checked_at,error_code FROM event_sources WHERE name=?', WATCH_SOURCE_NAME)
      .toArray()[0];
  }

  /** Moves the cursor to the feed's head, unless another call already moved it from `expected`. */
  private async baseline(expected: string): Promise<void> {
    const baseline = await this.client.pollWatchEvents({ baseline: true, cursor: '', pageSize: PAGE_SIZE });
    this.storage.sql.exec(
      `INSERT INTO event_sources VALUES (?,?,?,NULL) ON CONFLICT(name)
      DO UPDATE SET state=excluded.state,checked_at=excluded.checked_at,error_code=NULL WHERE state=?`,
      WATCH_SOURCE_NAME,
      baseline.cursor,
      Date.now(),
      expected,
    );
    this.behind = false;
  }

  /**
   * The feed's retention outran the cursor (or a Watch restored behind it refuses a restored one): each open Work with
   * a Watch gets one blocked report about the gap, then the cursor starts again from now. The report ID comes from the
   * expired cursor, and a Work that already has it is skipped, so a retry after a failed baseline neither repeats nor
   * conflicts with a report (its links may have changed).
   */
  private async recoverGap(expired: string): Promise<void> {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(expired)));
    const reportId = `watch-gap:${Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
    const linked = this.storage.sql
      .exec<{ work_id: string; ref: string }>(
        `SELECT l.work_id, min(l.ref) AS ref FROM work_links l
      JOIN work w ON w.id=l.work_id WHERE l.type='watch' AND w.state IN ('active','waiting')
      AND NOT EXISTS (SELECT 1 FROM work_entries e WHERE e.work_id=l.work_id AND e.report_id=?)
      GROUP BY l.work_id ORDER BY l.work_id`,
        reportId,
      )
      .toArray();
    for (const { work_id, ref } of linked)
      this.work.report({
        work_id,
        report_id: reportId,
        kind: 'blocked',
        source: { type: 'watch', ref },
        summary: GAP_SUMMARY,
      });
    await this.baseline(expired);
  }

  /** One feed event as a report to each work that links its watch; a kind this build does not know is skipped. */
  private reportEvent(event: WatchEvent): void {
    const changed = event.kind === WatchEvent_Kind.EVIDENCE_CHANGED;
    const summary = changed
      ? `Watch captured changed page evidence. Before snapshot: ${event.beforeSnapshot || 'unavailable'}. After snapshot: ${event.afterSnapshot || 'unavailable'}. Review it against the work goal.`
      : HEALTH_SUMMARIES[event.kind];
    // A kind this build does not know (a newer Watch) is left for a newer build, never guessed.
    if (summary === undefined) return;
    const wire = toWire(WatchEventSchema, event);
    for (const workId of this.work.linkedWorkIds('watch', event.watch))
      this.work.report({
        work_id: workId,
        report_id: `watch:${event.sequence}`,
        kind: changed ? 'progress' : 'blocked',
        source: { type: 'watch', ref: event.watch },
        summary,
        ...(typeof wire['create_time'] === 'string' ? { observed_at: wire['create_time'] } : {}),
        evidence_ref: changed ? event.afterSnapshot : '',
      });
  }

  /** Reads the page after the cursor into reports and moves the cursor past it; answers whether more events wait. */
  private async readPage(row: SourceRow, spacing: number): Promise<boolean> {
    let page;
    try {
      page = await this.client.pollWatchEvents({ cursor: row.state, baseline: false, pageSize: PAGE_SIZE });
    } catch (error) {
      // The feed's retention outran the cursor, or a restored cursor is ahead of a Watch restored behind it.
      const gap =
        error instanceof RpcStatusError &&
        (error.status.reason === 'CURSOR_EXPIRED' ||
          (row.error_code === RESTORED && error.status.status === 'INVALID_ARGUMENT'));
      if (!gap) throw error;
      await this.recoverGap(row.state);
      return false;
    }
    for (const event of page.events) this.reportEvent(event);
    // Re-reading a page after a restart is safe: each report and its callback share a transaction,
    // and the source sequence is a stable report_id even if this cursor update was interrupted. A full page is
    // followed a second later at the spacing it was read with, so a feed that has not caught up keeps going.
    this.storage.sql.exec(
      'UPDATE event_sources SET state=?,checked_at=?,error_code=NULL WHERE name=? AND state=?',
      page.cursor,
      Date.now() - (page.hasMore ? spacing - 1000 : 0),
      WATCH_SOURCE_NAME,
      row.state,
    );
    this.behind = page.hasMore;
    return page.hasMore;
  }

  private async poll(spacing: number, pages: number): Promise<void> {
    try {
      const previous = this.row();
      if (previous && Date.now() - previous.checked_at < spacing) return;
      await this.initialize();
      let row = this.row();
      if (!row || Date.now() - row.checked_at < spacing) return;
      for (let read = 1; row && (await this.readPage(row, spacing)) && read < pages; read++) row = this.row();
    } catch {
      // A restored cursor keeps its mark until Watch answers it.
      this.storage.sql.exec(
        `INSERT INTO event_sources VALUES (?,'',?,?) ON CONFLICT(name)
        DO UPDATE SET checked_at=excluded.checked_at,error_code=iif(error_code=?,error_code,excluded.error_code)`,
        WATCH_SOURCE_NAME,
        Date.now(),
        'watch_source_unavailable',
        RESTORED,
      );
      // Reading work remains possible. The caller also receives this source status, never a false no-change result.
    }
  }
}
