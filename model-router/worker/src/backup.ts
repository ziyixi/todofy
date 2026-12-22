/**
 * What the daily backup of Model Router holds (docs/backup.md): the metadata of every ended request in D1 and the texts
 * still kept of them, into the private bucket `model-router-backups` (binding BACKUPS). The job, its retries and its
 * cleanup are the apps' shared ones (@ziyixi/backup-kit `d1Backup`, run by RouterEngine's `backupHost`); this module
 * holds what is Model Router's: the format, the columns, the texts and how long a copy may live.
 *
 * Request texts may live only so long: seven days in their own bucket and seven more in the oldest backup kept, about
 * fourteen in all, as the owner chose. So a backup is one of exactly BACKUP_KEEP and none is pinned (`expires`), and the
 * restore drill runs every six days instead (drill.ts): while drills pass, a proven backup is always among the seven
 * (contracts/backup-retention-v1 rule 4).
 */
import { type BackupJob, d1Backup, type D1Page, type D1Table } from '@ziyixi/backup-kit';
import { step } from '@ziyixi/tracing';
import { ScheduledJob } from '@ziyixi/worker-jobs';
import { JOBS } from './jobs.ts';
import { CONTENT_DAYS, DAY } from './store.ts';

export const BACKUP_FORMAT = 'model-router-backup-v2';
/** Complete daily backups kept: a week of them. */
export const BACKUP_KEEP = 7;
/** The folder of the texts' parts; a line is `[<key in REQUEST_BODIES>, <text>]`. */
export const BODIES = 'bodies';
/**
 * Every column of the table (test/runtime/backup.test.ts compares it with the migrated schema). A running call waits
 * for the next backup. Private batches' mappings and the budget's breaches are not in it: docs/backup.md.
 */
// prettier-ignore
export const REQUESTS: D1Table = {
  name: 'requests',
  columns: [
    'id', 'app', 'model', 'state', 'started_ms', 'completed_ms', 'body_key', 'content_expire_ms', 'input_hash',
    'generation_json',
  ],
  key: ['id'],
  where: "state<>'running'",
};

export interface BackupEnv {
  readonly DB: D1Database;
  readonly REQUEST_BODIES: R2Bucket;
}
/** What says whether a request's text is kept. */
interface TextRow {
  readonly id: string;
  readonly started_ms: number;
  readonly body_key: string;
  readonly generation_json: string;
}

/** Rows a page of texts looks at, and the text it reads before it stops. */
const PAGE_ROWS = 50;
const PAGE_BYTES = 524_288; // 512 KiB
/** What reading one text costs of a step's bytes at least: a step of small ones reads a few hundred. */
const TEXT_COST = 8_192;
const BODY_KEY = /^requests\/[a-z][a-z0-9-]*\/[a-zA-Z0-9_-]+\.json$/;

/** Whether the request was recorded with its text, as both the present and the first records say it. */
export function keepsText(generationJson: string): boolean {
  const record = JSON.parse(generationJson) as {
    generation?: object;
    content_available?: boolean;
    content_unavailable?: boolean;
  };
  return record.generation ? record.content_available === true : record.content_unavailable !== true;
}

/** A line of the texts' parts: its key and its text, or null when it is neither. */
export function readText(line: string): readonly [string, string] | null {
  const value: unknown = JSON.parse(line);
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [key, text] = value as unknown[];
  return typeof key === 'string' && BODY_KEY.test(key) && typeof text === 'string' ? [key, text] : null;
}

/** A text its row says is kept, but which the bucket does not hold: the step fails, and so the backup. */
class TextMissing extends Error {
  override readonly name = 'TextMissing';
}

/**
 * The texts that were still kept when the job started, oldest first. They are read after the rows, so every row of the
 * backup has its text; one that had expired is left out, as its row says by its own expiry.
 */
async function readTexts(env: BackupEnv, last: readonly unknown[] | null, started: number): Promise<D1Page> {
  const after = last ?? [started - CONTENT_DAYS * DAY, ''];
  const { results } = await env.DB.prepare(
    `SELECT id,started_ms,body_key,generation_json FROM requests
      WHERE (started_ms,id)>(?,?) AND state<>'running' AND content_expire_ms>?
      ORDER BY started_ms,id LIMIT ?`,
  )
    .bind(...after, started, PAGE_ROWS)
    .all<TextRow>();
  const rows: string[] = [];
  let [bytes, cost, seen] = [0, 0, 0];
  for (const row of results) {
    if (bytes >= PAGE_BYTES) break;
    seen += 1;
    if (!keepsText(row.generation_json)) continue;
    const object = BODY_KEY.test(row.body_key) ? await env.REQUEST_BODIES.get(row.body_key) : null;
    if (object === null) throw new TextMissing();
    const line = JSON.stringify([row.body_key, await object.text()]);
    rows.push(line);
    bytes += line.length + 1;
    cost += Math.max(line.length + 1, TEXT_COST);
  }
  const newest = results[seen - 1];
  return {
    rows,
    last: newest ? [newest.started_ms, newest.id] : after,
    bytes: cost,
    end: seen === results.length && results.length < PAGE_ROWS,
  };
}

/** The newest request, to tell that others were recorded while the job ran. */
const newestRequest = (db: D1Database) =>
  db.prepare('SELECT max(started_ms) AS started_ms FROM requests').first<{ started_ms: number | null }>();

export const routerBackup = (env: BackupEnv): BackupJob =>
  d1Backup(env.DB, {
    format: BACKUP_FORMAT,
    section: 'router',
    clock: (kv) => new ScheduledJob(JOBS['model-router-backup'], kv),
    tables: [REQUESTS],
    order: 'rowid',
    files: { name: BODIES, read: (last, started) => readTexts(env, last, started) },
    keep: BACKUP_KEEP,
    expires: true,
    changes: { field: 'newest', read: newestRequest },
    around: (name, job, run) => step(`backup.${name}`, [`model-router-${job}`], run),
  });
