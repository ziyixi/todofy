/**
 * The archive (../../docs/storage.md): every closed UTC day goes once to the bucket BACKUPS as
 * `evidence/days/<day>/<part>.ndjson.gz`, a chunk a line, and its parts into the index the daily backup holds. A day
 * leaves the object only after it is in the archive, comes back when somebody asks for it, and leaves the archive after
 * a year. The object's Alarm takes one step at a time; a step that fails is tried again, first a minute later, then up
 * to an hour, and nothing is deleted meanwhile.
 */
import { EVIDENCE_ROOT, partLines, storePart, type BackupStorage } from '@ziyixi/backup-kit';
import { DAY_MS, dayOf, dayStart, lineChunk, LIVE_DAYS, liveUntil, type Store } from './store.ts';

export const DAYS_ROOT = `${EVIDENCE_ROOT}days/`;
/** How long a day stays in the archive's index. */
export const ARCHIVE_DAYS = 365;
/** Its files stay longer than any backup that names them: the bucket keeps 30 daily backups. */
export const FILE_DAYS = ARCHIVE_DAYS + 45;
/** About how much of the spans' JSON a part holds; about a tenth of it after gzip. */
const PART_BYTES = 8 << 20;
/** A closed day is archived this long after midnight, when nothing that arrived before it is still being stored. */
const SETTLE_MS = 600_000;
/** How long a day somebody asked for stays. */
const RECALL_MS = DAY_MS;
const RETRY_MS = 60_000;
const MAX_RETRY_MS = 3_600_000;
const STATE_KEY = 'archive';

/** Where the archive of one day stopped, the last day whose old files were cleaned up, and the failed steps. */
interface State {
  cursor?: { readonly day: string; readonly after: number; readonly part: number; readonly spans: number };
  cleaned?: string;
  errors: number;
  /** Why the last failed step failed; none after one that went through. */
  error?: string;
  nextAt: number;
}

type Job = { readonly kind: 'archive' | 'recall' | 'forget'; readonly day: string } | { readonly kind: 'clean' };

function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ archive: fields }));
}

export class Archive {
  private readonly storage: BackupStorage;
  private readonly bucket: R2Bucket | undefined;
  private readonly store: Store;
  private readonly partBytes: number;

  constructor(storage: BackupStorage, bucket: R2Bucket | undefined, store: Store, partBytes = PART_BYTES) {
    this.storage = storage;
    this.bucket = bucket;
    this.store = store;
    this.partBytes = partBytes;
  }

  private state(): State {
    return this.storage.kv.get<State>(STATE_KEY) ?? { errors: 0, nextAt: 0 };
  }

  /** What there is to do, the closed days first: they are nowhere else. */
  private next(now: number): Job | null {
    const today = dayOf(now - SETTLE_MS);
    const closed = this.store.unarchived(today);
    if (closed !== undefined) return { kind: 'archive', day: closed };
    const missing = this.store.missing(dayOf(now - LIVE_DAYS * DAY_MS));
    if (missing !== undefined) return { kind: 'recall', day: missing };
    const expired = this.store.expired(now);
    if (expired !== undefined) return { kind: 'forget', day: expired };
    return this.state().cleaned === today ? null : { kind: 'clean' };
  }

  /** When the next step is due (ms); Infinity without a bucket. */
  due(now: number): number {
    if (this.bucket === undefined) return Infinity;
    return this.next(now) === null
      ? dayStart(dayOf(now - SETTLE_MS)) + DAY_MS + SETTLE_MS
      : Math.max(now, this.state().nextAt);
  }

  async step(now: number): Promise<void> {
    const job = this.next(now);
    if (job === null || this.bucket === undefined) return;
    try {
      if (job.kind === 'archive') await this.archivePart(this.bucket, job.day, now);
      else if (job.kind === 'recall') await this.recall(job.day, liveUntil(job.day));
      else if (job.kind === 'forget') this.store.forget(job.day);
      else await this.clean(this.bucket, now);
      const { error: _, ...state } = this.state();
      this.storage.kv.put(STATE_KEY, { ...state, errors: 0, nextAt: 0 });
    } catch (error) {
      const state = this.state();
      const errors = state.errors + 1;
      const wait = Math.min(RETRY_MS * 2 ** (errors - 1), MAX_RETRY_MS);
      const code =
        error instanceof Error && /^[a-z][a-z_]{0,47}$/u.test(error.message) ? error.message : 'storage_error';
      this.storage.kv.put(STATE_KEY, { ...state, errors, error: `${job.kind}_${code}`, nextAt: now + wait });
      log({ error: job.kind, code, name: error instanceof Error ? error.name : 'unknown', errors });
    }
  }

  /** The next part of a closed day; with the last one the day is archived. */
  private async archivePart(bucket: R2Bucket, day: string, now: number): Promise<void> {
    const { cursor } = this.state();
    const at = cursor?.day === day ? cursor : { day, after: 0, part: 1, spans: 0 };
    const page = this.store.nextLines(day, at.after, this.partBytes);
    if (page === null) {
      this.storage.transactionSync(() => {
        this.store.archiveDay(day, at.spans, now);
        this.putCursor(undefined);
      });
      log({ day, parts: at.part - 1, spans: at.spans });
      return;
    }
    const key = `${DAYS_ROOT}${day}/${String(at.part).padStart(5, '0')}.ndjson.gz`;
    const part = await storePart(bucket, key, page.lines);
    this.storage.transactionSync(() => {
      this.store.archivePart(day, at.part, part);
      this.putCursor({ day, after: page.last, part: at.part + 1, spans: at.spans + page.spans });
    });
  }

  private putCursor(cursor: State['cursor']): void {
    const { cursor: _, ...state } = this.state();
    this.storage.kv.put(STATE_KEY, cursor === undefined ? state : { ...state, cursor });
  }

  /** Brings an archived day's rows back until `until`; a part that is here already changes nothing. */
  private async recall(day: string, until: number): Promise<void> {
    if (this.bucket === undefined) throw new Error('bucket_not_bound');
    this.store.keep(day, until, false);
    for (const part of this.store.parts(day)) {
      const lines = await partLines(this.bucket, part);
      this.storage.transactionSync(() => {
        this.store.save(day, lines.map(lineChunk));
      });
    }
    this.store.keep(day, until, true);
  }

  /** The archive holds `day`, and its rows are not here. */
  isAway(day: string): boolean {
    return !this.store.isLive(day) && this.store.isArchived(day);
  }

  /** Makes a day answer that the archive holds. */
  async open(day: string, now: number): Promise<void> {
    if (this.isAway(day)) await this.recall(day, now + RECALL_MS);
  }

  /** Once a day: the index forgets what is older than ARCHIVE_DAYS, the bucket the files older than FILE_DAYS. */
  private async clean(bucket: R2Bucket, now: number): Promise<void> {
    this.store.dropDays(dayOf(now - ARCHIVE_DAYS * DAY_MS));
    const before = `${DAYS_ROOT}${dayOf(now - FILE_DAYS * DAY_MS)}/`;
    // Keys list in the order of their days, so the first page holds the oldest.
    const { objects } = await bucket.list({ prefix: DAYS_ROOT });
    const old = objects.map(({ key }) => key).filter((key) => key < before);
    if (old.length > 0) {
      await bucket.delete(old);
      log({ deleted: old.length });
    }
    this.storage.kv.put(STATE_KEY, { ...this.state(), cleaned: dayOf(now - SETTLE_MS) });
  }

  /** Why the archive's last step failed; null after one that went through. */
  failure(): string | null {
    return this.state().error ?? null;
  }

  /** How many days the oldest closed day has waited for the archive; 0 when none waits or no bucket is bound. */
  lateDays(now: number): number {
    const oldest = this.bucket === undefined ? undefined : this.store.unarchived(dayOf(now));
    return oldest === undefined ? 0 : Math.floor((now - dayStart(oldest)) / DAY_MS) - 1;
  }
}
