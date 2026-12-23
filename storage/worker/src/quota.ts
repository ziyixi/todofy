/**
 * The quota over every namespace's bytes (README "Quota"). Each namespace keeps a running total in StorageState's
 * SQLite: a create adds its bytes, a replacement the difference to the revision it replaced, and a manifest cleanup's
 * purge takes its entries' bytes out (cleanup.ts). A successful object scan sets every total again from what Dropbox
 * lists, plus what was written while it ran, so a total is off by at most the writes the scan also listed: high for a
 * create or a replacement that grew, low for one that shrank. A cleanup's moves and purges wait while a scan runs
 * (state.ts), so they never race its listing. Once the sum reaches the limit, writes into a tier-B namespace are
 * refused with QUOTA_EXCEEDED, which is not Dropbox's INSUFFICIENT_SPACE, and tier-A namespaces keep writing.
 *
 * The owner sets the limit, each namespace's tier (A or B, default B; a namespace BackupObjects writes into starts at
 * A) and whether a namespace's manifest cleanup may run (cleanup.ts; off by default) in the console. The limit is at
 * most MAX_QUOTA_BYTES, 500 GB: a higher one takes a code change. Recall's own Dropbox archive is a separate
 * connection that Storage never sees, so the limit should leave room for it (Home adds Recall's reported bytes beside
 * Storage's).
 */
import { Code } from '@ziyixi/proto/rpc-status';
import { failure } from './errors.ts';
import type { Scan } from './scan.ts';
import type { Store } from './store.ts';
import { DAY_MS, utcDay } from './usage.ts';

/** 500 GB (decimal), the owner's backup budget: the highest limit this release accepts. */
export const MAX_QUOTA_BYTES = 500 * 10 ** 9;
/** quota_warning from this share of the limit; quota_exceeded, and the tier-B refusal, from the whole of it. */
export const QUOTA_WARNING_SHARE = 0.8;
/** Namespaces the overview lists, the largest first; the sum always covers them all. */
export const SHOWN_NAMESPACES = 64;
/** The scan scan.ts keeps per namespace: a scan that met this many may have left others out of its totals. */
const SCAN_NAMESPACES = 64;
const LIMIT_KEY = 'quota_limit';
/** Days of `namespace_days` kept. */
export const DAYS_KEPT = 365;
/** The scan whose start reset the written-since-scan counts: {id, reconciled}. */
const SCAN_KEY = 'quota_scan';
/**
 * Milliseconds of the last successful reconcile. The rows' reconcile_time says the same once a namespace exists; this
 * also holds a scan that found none (a store no app has written to yet), whose reconcile sets no row.
 */
const RECONCILED_KEY = 'quota_reconciled';
export const QUOTA_META_KEYS = [LIMIT_KEY, RECONCILED_KEY] as const;

export type Tier = 'a' | 'b';
export type QuotaState = 'ok' | 'warning' | 'exceeded';

export interface NamespaceRow extends Record<string, SqlStorageValue> {
  namespace: string;
  tier: Tier;
  bytes: number;
  /** Bytes written since the scan in SCAN_KEY started; the reconcile adds them to what it listed. */
  scan_written: number;
  /** Milliseconds of the last reconcile; 0 before the first. */
  reconcile_time: number;
  /** 1 when the owner lets a manifest cleanup run in this namespace (cleanup.ts); 0, the default, otherwise. */
  cleanup: number;
}

/** A namespace's bytes when the UTC day's first requests came. */
export type NamespaceDay = { readonly day: string; readonly namespace: string; readonly bytes: number };

export interface QuotaFacts {
  readonly limit: number;
  readonly used: number;
  readonly tierBytes: Readonly<Record<Tier, number>>;
  readonly namespaces: number;
  readonly state: QuotaState;
  /** Milliseconds of the newest reconcile, a scan that found no namespace included; 0 before the first. */
  readonly reconciled: number;
}

export function quotaState(used: number, limit: number): QuotaState {
  if (used >= limit) return 'exceeded';
  return used >= limit * QUOTA_WARNING_SHARE ? 'warning' : 'ok';
}

/** The quota's SQL: one row per namespace that wrote, was scanned or has a tier, and the limit in the metadata. */
export class Quota {
  private readonly sql: SqlStorage;
  private readonly store: Pick<Store, 'get' | 'set'>;
  private keptDay = '';

  constructor(sql: SqlStorage, store: Pick<Store, 'get' | 'set'>) {
    this.sql = sql;
    this.store = store;
    sql.exec(`CREATE TABLE IF NOT EXISTS namespaces (
      namespace TEXT PRIMARY KEY, tier TEXT NOT NULL DEFAULT 'b' CHECK (tier IN ('a', 'b')),
      bytes INTEGER NOT NULL DEFAULT 0, scan_written INTEGER NOT NULL DEFAULT 0, reconcile_time INTEGER NOT NULL DEFAULT 0
    )`);
    if (
      !sql
        .exec<{ name: string }>('PRAGMA table_info(namespaces)')
        .toArray()
        .some((column) => column.name === 'cleanup')
    ) {
      sql.exec('ALTER TABLE namespaces ADD COLUMN cleanup INTEGER NOT NULL DEFAULT 0');
    }
    sql.exec(`CREATE TABLE IF NOT EXISTS namespace_days (
      day TEXT NOT NULL, namespace TEXT NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY (day, namespace)
    ) WITHOUT ROWID`);
  }

  /**
   * Every namespace's bytes at the first call of a UTC day (its opening total: later calls of that day keep it), and the
   * days past DAYS_KEPT dropped. In memory the last day kept makes the other calls free.
   */
  keepDay(now: number): void {
    const day = utcDay(now);
    if (day === this.keptDay) return;
    this.sql.exec(
      'INSERT OR IGNORE INTO namespace_days(day, namespace, bytes) SELECT ?, namespace, bytes FROM namespaces',
      day,
    );
    this.sql.exec('DELETE FROM namespace_days WHERE day < ?', utcDay(now - DAYS_KEPT * DAY_MS));
    this.keptDay = day;
  }

  /** The kept days since `first`, by day and namespace; `namespace` alone when given. */
  days(first: string, namespace?: string): NamespaceDay[] {
    const select = 'SELECT day, namespace, bytes FROM namespace_days WHERE day >= ?';
    return namespace === undefined
      ? this.sql.exec<NamespaceDay>(select + ' ORDER BY day, namespace', first).toArray()
      : this.sql.exec<NamespaceDay>(select + ' AND namespace = ? ORDER BY day', first, namespace).toArray();
  }

  private parseLimit(value: unknown): number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      ? Math.min(value, MAX_QUOTA_BYTES)
      : MAX_QUOTA_BYTES;
  }

  /** The owner's limit, MAX_QUOTA_BYTES until one is set. */
  limit(): number {
    return this.parseLimit(this.store.get(LIMIT_KEY));
  }

  setLimit(bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_QUOTA_BYTES)
      throw failure(Code.INVALID_ARGUMENT, 'BAD_REQUEST');
    this.store.set(LIMIT_KEY, bytes);
  }

  used(): number {
    return this.sql.exec<{ n: number }>('SELECT coalesce(sum(bytes), 0) AS n FROM namespaces').one().n;
  }

  tier(namespace: string): Tier {
    return (
      this.sql.exec<{ tier: Tier }>('SELECT tier FROM namespaces WHERE namespace = ?', namespace).toArray()[0]?.tier ??
      'b'
    );
  }

  setTier(namespace: string, tier: Tier): NamespaceRow {
    this.sql.exec(
      `INSERT INTO namespaces(namespace, tier) VALUES (?, ?) ON CONFLICT(namespace) DO UPDATE SET tier = excluded.tier`,
      namespace,
      tier,
    );
    return this.row(namespace);
  }

  /**
   * A namespace's first tier: its row is made with `tier` when it has none yet, and the owner's later choice stays.
   * BackupObjects' namespaces start at tier A (second copies of data nothing can produce again).
   */
  startTier(namespace: string, tier: Tier): void {
    this.sql.exec(
      'INSERT INTO namespaces(namespace, tier) VALUES (?, ?) ON CONFLICT(namespace) DO NOTHING',
      namespace,
      tier,
    );
  }

  /** Whether the owner lets a manifest cleanup run in `namespace`, or turns it off. */
  setCleanup(namespace: string, enabled: boolean): NamespaceRow {
    this.sql.exec(
      `INSERT INTO namespaces(namespace, cleanup) VALUES (?, ?) ON CONFLICT(namespace) DO UPDATE SET cleanup = excluded.cleanup`,
      namespace,
      enabled ? 1 : 0,
    );
    return this.row(namespace);
  }

  row(namespace: string): NamespaceRow {
    return (
      this.sql.exec<NamespaceRow>('SELECT * FROM namespaces WHERE namespace = ?', namespace).toArray()[0] ?? {
        namespace,
        tier: 'b',
        bytes: 0,
        scan_written: 0,
        reconcile_time: 0,
        cleanup: 0,
      }
    );
  }

  /** The largest namespaces first, at most SHOWN_NAMESPACES. */
  rows(): NamespaceRow[] {
    return this.sql
      .exec<NamespaceRow>('SELECT * FROM namespaces ORDER BY bytes DESC, namespace LIMIT ?', SHOWN_NAMESPACES)
      .toArray();
  }

  facts(metadata?: ReadonlyMap<string, unknown>): QuotaFacts {
    const limit = metadata !== undefined ? this.parseLimit(metadata.get(LIMIT_KEY) ?? null) : this.limit();
    const tiers = this.sql
      .exec<{ tier: Tier; bytes: number; n: number; reconciled: number }>(
        'SELECT tier, coalesce(sum(bytes), 0) AS bytes, count(*) AS n, coalesce(max(reconcile_time), 0) AS reconciled FROM namespaces GROUP BY tier',
      )
      .toArray();
    const tierBytes = { a: 0, b: 0 };
    let namespaces = 0,
      reconciled = 0;
    for (const row of tiers) {
      tierBytes[row.tier] = row.bytes;
      namespaces += row.n;
      reconciled = Math.max(reconciled, row.reconciled);
    }
    const stored = metadata !== undefined ? (metadata.get(RECONCILED_KEY) ?? null) : this.store.get(RECONCILED_KEY);
    if (typeof stored === 'number' && Number.isSafeInteger(stored)) reconciled = Math.max(reconciled, stored);
    const used = tierBytes.a + tierBytes.b;
    return { limit, used, tierBytes, namespaces, state: quotaState(used, limit), reconciled };
  }

  /** Refuses a write into a tier-B namespace once every namespace's bytes together reach the limit. */
  refuseWrite(namespace: string): void {
    if (this.tier(namespace) === 'b' && this.used() >= this.limit())
      throw failure(Code.RESOURCE_EXHAUSTED, 'QUOTA_EXCEEDED', 507);
  }

  /** A successful write's bytes: a create's, or a replacement's difference (negative when it shrank). */
  add(namespace: string, bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes === 0) return;
    this.sql.exec(
      `INSERT INTO namespaces(namespace, bytes, scan_written) VALUES (?, max(0, ?), ?)
      ON CONFLICT(namespace) DO UPDATE SET bytes = max(0, bytes + excluded.scan_written), scan_written = scan_written + excluded.scan_written`,
      namespace,
      bytes,
      bytes,
    );
  }

  /** A new object scan started: writes from now on are added to what it lists. */
  scanStarted(scanId: string): void {
    this.sql.exec('UPDATE namespaces SET scan_written = 0');
    this.store.set(SCAN_KEY, { id: scanId, reconciled: false });
  }

  /**
   * Sets every total from a successful scan that scanStarted recorded, once: what it listed plus what was written
   * since it started. A namespace the scan did not list holds only those writes, unless the scan met as many
   * namespaces as it keeps, when others may have been left out of its totals and keep theirs.
   */
  reconcile(scan: Scan | null, now: number, transaction: (write: () => void) => void): boolean {
    const recorded = this.store.get(SCAN_KEY) as { id?: unknown; reconciled?: unknown } | null;
    if (scan?.state !== 'succeeded' || recorded?.id !== scan.id || recorded.reconciled === true) return false;
    transaction(() => {
      const listed = new Set<string>();
      for (const namespace of scan.namespaces) {
        listed.add(namespace.name);
        this.sql.exec(
          `INSERT INTO namespaces(namespace, bytes, reconcile_time) VALUES (?, ?, ?)
          ON CONFLICT(namespace) DO UPDATE SET bytes = max(0, excluded.bytes + scan_written), reconcile_time = excluded.reconcile_time`,
          namespace.name,
          namespace.bytes,
          now,
        );
      }
      if (scan.namespaces.length < SCAN_NAMESPACES) {
        for (const row of this.sql.exec<{ namespace: string }>('SELECT namespace FROM namespaces').toArray()) {
          if (listed.has(row.namespace)) continue;
          this.sql.exec(
            'UPDATE namespaces SET bytes = max(0, scan_written), reconcile_time = ? WHERE namespace = ?',
            now,
            row.namespace,
          );
        }
      }
      this.store.set(SCAN_KEY, { id: scan.id, reconciled: true });
      this.store.set(RECONCILED_KEY, now);
    });
    return true;
  }
}
