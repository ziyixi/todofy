/**
 * The restore drill (docs/backup.md "恢复演练"). Request logs have no second copy, so Storage's monthly drill never sees
 * them: RouterEngine restores its newest backup itself, into a scratch table of its own SQLite made by the live D1
 * table's own CREATE statement. @ziyixi/backup-kit's drillTick says when, keeps the outcome and reports it; this is the
 * scratch it asks. Every part is read and checked against the manifest's SHA-256 and row count, every row goes in as the
 * restore writes it, and every text must be one the restore can put back. Nothing in R2 or D1 is written, and the table
 * goes at the end.
 */
import {
  type BackupJob,
  type BackupStorage,
  type CheckedPart,
  type DrillPace,
  type DrillScratch,
  type DrillState,
  partLines,
  readParts,
  RESTORE_CONTINUE_MS,
  RESTORE_MAX_ERRORS,
  RESTORE_RETRY_MS,
} from '@ziyixi/backup-kit';
import { limitedBucket } from '@ziyixi/worker-kit/dependency';
import { BACKUP_KEEP, BODIES, readText, REQUESTS } from './backup.ts';
import { DAY } from './store.ts';

/**
 * A passed drill is repeated after six days, inside the week of backups kept, so the backup it proved is still there
 * when the next one runs; a week without a passed one is `restore_drill_stale`.
 */
export const DRILL_PACE: DrillPace = { intervalMs: (BACKUP_KEEP - 1) * DAY, staleMs: BACKUP_KEEP * DAY };
/** The scratch's state in the object's KV. */
export const SCRATCH_KEY = 'drill_scratch';
export const SCRATCH_TABLE = 'drill_requests';
/** The gzip bytes a step reads (at least one part), and its parts. */
const STEP_BYTES = 4_194_304; // 4 MiB
const STEP_PARTS = 10;

interface Scratch extends DrillState {
  readonly parts: readonly CheckedPart[];
  /** The next part to load. */
  next: number;
  errors: number;
  next_at: number;
}

/** A finding about the backup itself. */
class Finding extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/** The live table's CREATE statement, for the scratch table; null for one this does not read. */
export function scratchTableSql(live: string | null | undefined): string | null {
  const name = /^CREATE TABLE\s+(?:"requests"|`requests`|\[requests\]|requests)\s*\(/i;
  return live && name.test(live) ? live.replace(name, `CREATE TABLE ${SCRATCH_TABLE} (`) : null;
}

const sum = (parts: readonly CheckedPart[]) => parts.reduce((rows, part) => rows + part.rows, 0);

export class DrillTable implements DrillScratch {
  private readonly storage: BackupStorage;
  private readonly env: { readonly DB: D1Database; readonly BACKUPS: R2Bucket };
  private readonly backup: BackupJob;

  constructor(storage: BackupStorage, env: DrillTable['env'], backup: BackupJob) {
    this.storage = storage;
    this.env = env;
    this.backup = backup;
  }

  private read(): Scratch | undefined {
    return this.storage.kv.get<Scratch>(SCRATCH_KEY);
  }

  async drillStart(): Promise<string | null> {
    const prefix = this.backup.backupStatus(this.storage, this.env.BACKUPS).facts?.last_key;
    if (!prefix) return 'backup_not_found';
    const parts = await readParts(limitedBucket(this.env.BACKUPS), prefix, this.backup.format, this.backup.families);
    if (typeof parts === 'string') return parts;
    const live = await this.env.DB.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='requests'",
    ).first<{ sql: string | null }>();
    const create = scratchTableSql(live?.sql);
    if (create === null) return 'scratch_error';
    this.storage.transactionSync(() => {
      this.dropTable();
      this.storage.sql.exec(create);
      this.storage.kv.put(SCRATCH_KEY, {
        backup: prefix,
        phase: 'running',
        drill: true,
        loaded: {},
        error_code: '',
        verification: null,
        parts,
        next: 0,
        errors: 0,
        next_at: 0,
      } satisfies Scratch);
    });
    return null;
  }

  drillState(): Promise<DrillState | null> {
    return Promise.resolve(this.read() ?? null);
  }

  /** When its next step is due: Infinity while no drill runs. */
  due(): number {
    const scratch = this.read();
    return scratch?.phase === 'running' ? scratch.next_at : Infinity;
  }

  /** The step due at `now`, if any: the next parts, or the count at the end. */
  async step(now: number): Promise<void> {
    if (this.due() > now) return;
    const scratch = this.read();
    if (!scratch) return;
    try {
      let bytes = STEP_BYTES;
      for (let read = 0; read < STEP_PARTS && bytes > 0; read += 1) {
        const part = scratch.parts[scratch.next];
        if (part === undefined) break;
        await this.load(scratch, part);
        bytes -= part.bytes;
      }
      if (scratch.next < scratch.parts.length)
        this.storage.kv.put(SCRATCH_KEY, { ...scratch, next_at: now + RESTORE_CONTINUE_MS });
      else this.end(scratch, '');
    } catch (error) {
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : '';
      scratch.errors += 1;
      if (scratch.errors >= RESTORE_MAX_ERRORS) this.end(scratch, code || 'storage_error');
      else this.storage.kv.put(SCRATCH_KEY, { ...scratch, next_at: now + RESTORE_RETRY_MS });
    }
  }

  /** One part, checked and written back, in one transaction with the scratch's progress: a repeated step adds no row. */
  private async load(scratch: Scratch, part: CheckedPart): Promise<void> {
    const lines = await partLines(limitedBucket(this.env.BACKUPS), part);
    const family = part.key.startsWith(`${scratch.backup}${BODIES}/`) ? BODIES : REQUESTS.name;
    const loaded = { ...scratch.loaded, [family]: (scratch.loaded[family] ?? 0) + lines.length };
    this.storage.transactionSync(() => {
      if (family === BODIES) lines.forEach(checkText);
      else this.insert(lines);
      this.storage.kv.put(SCRATCH_KEY, { ...scratch, loaded, next: scratch.next + 1, errors: 0 });
    });
    Object.assign(scratch, { loaded, next: scratch.next + 1, errors: 0 });
  }

  private insert(lines: readonly string[]): void {
    const { columns } = REQUESTS;
    const insert = `INSERT INTO ${SCRATCH_TABLE}(${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`;
    try {
      for (const line of lines) this.storage.sql.exec(insert, ...(JSON.parse(line) as SqlStorageValue[]));
    } catch {
      throw new Finding('insert_failed');
    }
  }

  /** The drill's end: the rows counted against the manifest's when every part went in, or why it stopped. */
  private end(scratch: Scratch, code: string): void {
    const ofTexts = scratch.parts.filter(({ key }) => key.startsWith(`${scratch.backup}${BODIES}/`));
    const { n: rows } = this.storage.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${SCRATCH_TABLE}`).one();
    const found = [
      { name: REQUESTS.name, expected: sum(scratch.parts) - sum(ofTexts), restored: rows },
      { name: BODIES, expected: sum(ofTexts), restored: scratch.loaded[BODIES] ?? 0 },
    ];
    this.storage.transactionSync(() => {
      this.dropTable();
      this.storage.kv.put(SCRATCH_KEY, {
        ...scratch,
        phase: code === '' ? 'done' : 'failed',
        error_code: code,
        verification: found.map((family) => ({ ...family, ok: family.expected === family.restored })),
        parts: [],
      } satisfies Scratch);
    });
  }

  private dropTable(): void {
    this.storage.sql.exec(`DROP TABLE IF EXISTS ${SCRATCH_TABLE}`);
  }
}

function checkText(line: string): void {
  let text: readonly [string, string] | null = null;
  try {
    text = readText(line);
  } catch {
    // Not JSON: the same finding.
  }
  if (text === null) throw new Finding('part_unreadable');
}
