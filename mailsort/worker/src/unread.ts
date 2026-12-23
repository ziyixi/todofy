/** A single owner-requested unread batch, using the normal pending queue and write ledger. */
import {
  UnreadClassification_State,
  UnreadClassificationSchema,
  type UnreadClassification,
} from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import type { GmailClient } from './gmail.ts';
import { newEtag } from './ids.ts';
import type { Store } from './store.ts';
import { cancelUnreadWrites } from './writes.ts';

interface UnreadScan {
  readonly startedAt: number;
  readonly etag?: string;
  readonly stopped?: boolean;
  readonly listed: boolean;
  readonly pageToken?: string;
  /** Set only by the retired one-time recheck batches, whose progress still reports unchanged rechecks. */
  readonly recheckFallback?: boolean;
  readonly recheckInitial100?: boolean;
}

function scanOf(store: Store): UnreadScan | null {
  const saved = store.getMeta('unread_scan');
  return saved === null ? null : (JSON.parse(saved) as UnreadScan);
}

function stateOf(scan: UnreadScan, pending: number): UnreadClassification_State {
  if (scan.stopped) return UnreadClassification_State.STOPPED;
  if (!scan.listed) return UnreadClassification_State.SCANNING;
  return pending > 0 ? UnreadClassification_State.RUNNING : UnreadClassification_State.COMPLETED;
}

export function unreadProgress(store: Store, now: number): UnreadClassification | undefined {
  const scan = scanOf(store);
  if (scan === null) return undefined;
  const counts = store.one<{
    total: number;
    pending: number;
    applied: number;
    skipped: number;
    failed: number;
    deferred: number;
    unchanged: number;
  }>(
    `SELECT count(*) AS total,
      coalesce(sum(b.state = 'pending' AND (b.ledger_id IS NULL OR l.state = 'intended')), 0) AS pending,
      coalesce(sum(l.apply_time IS NOT NULL), 0) AS applied,
      coalesce(sum(b.state = 'skipped'), 0) AS skipped,
      coalesce(sum(b.state = 'failed' OR (b.state = 'pending' AND l.state = 'failed')), 0) AS failed,
      coalesce(sum(b.state = 'pending' AND p.not_before > ?), 0) AS deferred,
      coalesce(sum(b.state = 'skipped' AND b.ledger_id IS NULL AND d.decider IN ('claude','codex','openai','google')
        AND d.outcome = 'applied' AND d.decided_at >= ?), 0) AS unchanged
     FROM unread_batch b LEFT JOIN ledger l ON l.id = b.ledger_id LEFT JOIN pending p ON p.message_id = b.message_id
       LEFT JOIN decisions d ON d.message_id = b.message_id`,
    now,
    scan.startedAt,
  );
  const pending = counts?.pending ?? 0;
  const unchanged = scan.recheckFallback === true || scan.recheckInitial100 === true ? (counts?.unchanged ?? 0) : 0;
  return create(UnreadClassificationSchema, {
    name: 'unreadClassification',
    etag: scan.etag ?? String(scan.startedAt),
    state: stateOf(scan, pending),
    startedTime: timestampFromMs(scan.startedAt),
    totalCount: counts?.total ?? 0,
    pendingCount: pending,
    appliedCount: counts?.applied ?? 0,
    // Stored skipped rows include successful unchanged rechecks; keep the API outcomes distinct.
    skippedCount: (counts?.skipped ?? 0) - unchanged,
    unchangedCount: unchanged,
    failedCount: counts?.failed ?? 0,
    deferredCount: counts?.deferred ?? 0,
  });
}

/** An active batch keeps its IDs and progress, including when another request_id is used. Transactional. */
export function startUnread(store: Store, now: number): void {
  const previous = unreadProgress(store, now);
  if (previous?.state === UnreadClassification_State.SCANNING || previous?.state === UnreadClassification_State.RUNNING)
    return;
  store.run(`DELETE FROM unread_batch`);
  store.setMeta(
    'unread_scan',
    JSON.stringify({ startedAt: now, etag: newEtag(now), listed: false } satisfies UnreadScan),
  );
}

/** One read-only page per alarm. No batch writes start until the complete ID set has been collected. */
export async function scanUnread(
  store: Store,
  gmail: GmailClient,
  now: number,
  transact: <T>(fn: () => T) => T,
): Promise<boolean> {
  const scan = scanOf(store);
  if (scan === null || scan.listed) return false;
  const page = await gmail.unreadPage(scan.pageToken);
  transact(() => {
    for (const id of page.ids) store.run(`INSERT OR IGNORE INTO unread_batch (message_id) VALUES (?)`, id);
    store.setMeta(
      'unread_scan',
      JSON.stringify({ ...scan, listed: page.nextPageToken === undefined, pageToken: page.nextPageToken }),
    );
    if (page.nextPageToken === undefined) {
      // Explicit backfill includes older decisions; ordinary new-mail enqueue retains its original deduplication.
      store.run(
        `UPDATE unread_batch SET queued_here = 1 WHERE state = 'pending' AND NOT EXISTS
          (SELECT 1 FROM pending p WHERE p.message_id = unread_batch.message_id)`,
      );
      store.run(
        `INSERT INTO pending (message_id, added_at) SELECT message_id, ? FROM unread_batch WHERE queued_here = 1`,
        now,
      );
    }
  });
  return page.nextPageToken !== undefined;
}

/** Only IDs still waiting in this explicit batch may bypass the normal new-mail time/Inbox boundary. */
export function isUnreadPending(store: Store, messageId: string): boolean {
  return (
    store.one(
      `SELECT 1 AS x FROM unread_batch WHERE message_id = ? AND state = 'pending' AND ledger_id IS NULL`,
      messageId,
    ) !== undefined
  );
}

/**
 * What waits for the model besides the batch, and how much of it came since `dayStart`. New mail is unread too, so the
 * batch holds it as well: what was queued before the batch began is still counted.
 */
export function waitingMail(store: Store, dayStart: number): { waitingCount: number; waitingTodayCount: number } {
  const counted = store.one<{ n: number; today: number }>(
    `SELECT count(*) AS n, coalesce(sum(p.added_at >= ?), 0) AS today FROM pending p WHERE p.added_at <= ? OR NOT EXISTS (
       SELECT 1 FROM unread_batch b WHERE b.message_id = p.message_id AND b.state = 'pending' AND b.ledger_id IS NULL)`,
    dayStart,
    scanOf(store)?.startedAt ?? 0,
  );
  return { waitingCount: counted?.n ?? 0, waitingTodayCount: counted?.today ?? 0 };
}

/** A skip or failure without a Gmail intent must not look like an applied classification. Transactional. */
export function finishUnread(store: Store, messageId: string, state: 'skipped' | 'failed'): void {
  store.run(
    `UPDATE unread_batch SET state = ? WHERE message_id = ? AND state = 'pending' AND ledger_id IS NULL`,
    state,
    messageId,
  );
}

/** A restore or the owner's stop ends the batch. Only a stop cancels its own pending work. Transactional. */
export function endUnread(store: Store, stopped = false): void {
  const scan = scanOf(store);
  if (scan === null) return;
  if (stopped) {
    store.run(`DELETE FROM pending WHERE message_id IN (
      SELECT message_id FROM unread_batch WHERE queued_here = 1 AND state = 'pending' AND ledger_id IS NULL)`);
    cancelUnreadWrites(store);
  }
  store.run(`UPDATE unread_batch SET state = 'skipped' WHERE state = 'pending' AND ledger_id IS NULL`);
  if (!scan.listed || stopped)
    store.setMeta(
      'unread_scan',
      JSON.stringify({ ...scan, listed: true, pageToken: undefined, ...(stopped ? { stopped } : {}) }),
    );
}
