/**
 * When a runtime workload's running release changed, in the FleetState SQLite. A report carries only what runs now
 * (`runtime.workloads[].release.actual`, verified from the running image's provenance); this keeps one row per change,
 * so the server page can show releases beside the load. The first row of a workload is what ran when recording began.
 */
import type { Release } from '@ziyixi/proto/fleet/ui/v1/history_wire';
import type { NodeStatus } from '@ziyixi/proto/platform/runtime/v1/runtime_wire';

/** Rows kept over all workloads, and rows one read returns. */
export const RELEASES_KEPT = 512;
export const RELEASES_READ = 64;

type ReleaseRow = { at: number; workload: string; source_sha: string; image_digest: string };

export class ReleaseStore {
  private readonly sql: SqlStorage;

  constructor(sql: SqlStorage) {
    this.sql = sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS releases (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, workload TEXT NOT NULL, source_sha TEXT NOT NULL,
      image_digest TEXT NOT NULL
    )`);
    sql.exec('CREATE INDEX IF NOT EXISTS releases_by_workload ON releases(workload, id)');
  }

  /** One report's running releases: a row for each workload that runs another image or commit than its last row. */
  ingest(runtime: NodeStatus | null | undefined, now: number): void {
    for (const { workload_key: workload, release } of runtime?.workloads ?? []) {
      const { actual } = release;
      // A release whose running image could not be verified says nothing about a change.
      if (!actual) continue;
      const last = this.sql
        .exec<ReleaseRow>(
          'SELECT at,workload,source_sha,image_digest FROM releases WHERE workload=? ORDER BY id DESC LIMIT 1',
          workload,
        )
        .toArray()[0];
      if (last?.source_sha === actual.source_sha && last.image_digest === actual.image_digest) continue;
      this.sql.exec(
        'INSERT INTO releases(at,workload,source_sha,image_digest) VALUES (?,?,?,?)',
        now,
        workload,
        actual.source_sha,
        actual.image_digest,
      );
      this.sql.exec('DELETE FROM releases WHERE id <= (SELECT MAX(id) FROM releases) - ?', RELEASES_KEPT);
    }
  }

  /** The newest releases, newest first. */
  recent(): Release[] {
    return this.sql
      .exec<ReleaseRow>(
        'SELECT at,workload,source_sha,image_digest FROM releases ORDER BY id DESC LIMIT ?',
        RELEASES_READ,
      )
      .toArray()
      .map((row) => ({
        observation_time: new Date(row.at).toISOString(),
        workload: row.workload,
        source_sha: row.source_sha,
      }));
  }
}
