/**
 * BooksState (../../docs/design.md): the single SQLite-backed Durable Object "books-v1", which holds the shelf and the
 * owner's reading. The Worker checks every caller first and then makes one call here:
 *
 * - `fetch(request)`: the owner API (api.ts), the converter's (convert.ts) and the backup's (common.backup.v1) through
 *   the shared transcoder;
 * - `expectPart`, `keepPart`, `original`, `leased`: whether a file may pass between a request and a bucket (files.ts);
 * - `countReading`: what reading a scanned page cost (pages.ts);
 * - `report()`: what waits and the backup's facts, for the Ops status.
 *
 * Its one Alarm takes a step at a time: the restore of its own data first, then the shelf's chores (chores.ts) and the
 * backup. While a restore is unfinished every call answers RESTORE_RUNNING, but for the backup's status and the restore.
 */
import { DurableObject } from 'cloudflare:workers';
import type { StoreHost, StoreReport } from '@ziyixi/backup-kit/store';
import { BooksConvertService } from '@ziyixi/proto/books/convert/v1/books_convert_service_pb';
import { BooksUiService } from '@ziyixi/proto/books/ui/v1/books_ui_service_pb';
import { Book_State as State } from '@ziyixi/proto/books/ui/v1/library_pb';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import { alarmLate } from '@ziyixi/worker-jobs';
import { limited } from '@ziyixi/worker-kit/dependency';
import { objectApi, ownerApi, type OwnerCall } from '@ziyixi/worker-kit/owner-service';
import { backupHandlers, expectedPart, handlers, type ApiState } from './api.ts';
import { shelfBackup } from './backup.ts';
import { Chores } from './chores.ts';
import { convertHandlers, leasedBook, waited } from './convert.ts';
import type { Env } from './env.ts';
import { fileless } from './fetch.ts';
import { ALARM_RETRY_MS, ALARM_STEP_MS, BUCKET_WAIT_MS, PART_BYTES } from './limits.ts';
import { API, booksError, type Reason } from './reasons.ts';
import { Store, type PartRow } from './store.ts';

const settled = {
  ready: ({ env }: OwnerCall<ApiState>) => {
    if (env.backup.settling()) throw booksError('RESTORE_RUNNING');
  },
};
const answer = objectApi<ApiState>(
  API,
  ownerApi(BackupService, backupHandlers),
  ownerApi(BooksUiService, handlers, settled),
  ownerApi(BooksConvertService, convertHandlers, settled),
);

/** An answer to the Worker, or the reason it refuses with. */
export type Answer<T> = { readonly ok: T } | { readonly refused: Reason };

/** What the Ops status reads (ops-status.ts). */
export interface StateReport extends StoreReport {
  readonly books: number;
  /** The books that wait for the converter or are being converted. */
  readonly waiting: number;
  /** How long the first of them has waited for a converter or a reader that shows no sign of itself (ms). */
  readonly waitedMs: number;
}

export class BooksState extends DurableObject<Env> {
  private readonly store: Store;
  private readonly files: R2Bucket;
  private readonly backup: StoreHost;
  private readonly chores: Chores;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new Store(ctx.storage.sql);
    this.files = limited('R2', env.FILES, BUCKET_WAIT_MS);
    const backups = limited('R2', env.BACKUPS, BUCKET_WAIT_MS);
    this.backup = shelfBackup(ctx.storage, backups, env.BACKUP_COPIES);
    this.chores = new Chores(this.store, this.files, backups, this.transact);
    void ctx.blockConcurrencyWhile(async () => {
      this.store.migrate();
      // The first Alarm, one that was lost, and one set before a release that moved the next step forward.
      if (await alarmLate(ctx.storage, this.due())) await this.arm(Date.now());
    });
  }

  private transact = <T>(fn: () => T): T => this.ctx.storage.transactionSync(fn);

  /** When the shelf's chores may go on: never before it is known whether the shelf has to be restored. */
  private choresDue(): number {
    return this.backup.settling() ? Infinity : this.chores.due();
  }

  /** When the next step is due; Infinity when none is. */
  private due(): number {
    return Math.min(this.backup.due(Date.now()), this.choresDue());
  }

  /** Sets the Alarm for the next step, never before `notBefore`; none when nothing is due. */
  private async arm(notBefore: number): Promise<void> {
    const due = this.due();
    if (Number.isFinite(due)) await this.ctx.storage.setAlarm(Math.max(due, notBefore));
    else await this.ctx.storage.deleteAlarm();
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    try {
      if (this.choresDue() <= now) await this.chores.step(now);
      else await this.backup.step(now);
    } catch (error) {
      // A bucket or Storage did not answer where a step has no retry of its own.
      console.log(JSON.stringify({ alarm: { error: error instanceof Error ? error.name : 'unknown' } }));
      await this.ctx.storage.setAlarm(now + ALARM_RETRY_MS);
      return;
    }
    await this.arm(Date.now() + ALARM_STEP_MS);
  }

  /** What a part of a file on its way must be; the Worker then stores it and calls `keepPart`. */
  expectPart(book: string, part: number): Answer<{ readonly bytes: number; readonly sha256: string }> {
    if (this.backup.settling()) return { refused: 'RESTORE_RUNNING' };
    const expected = expectedPart(this.store, book, part);
    return expected === null ? { refused: 'WRONG_STATE' } : { ok: expected };
  }

  keepPart(book: string, part: PartRow): Answer<null> {
    return this.transact(() => {
      const row = this.store.book(book);
      if (row === undefined || expectedPart(this.store, book, part.part)?.bytes !== part.bytes)
        return { refused: 'WRONG_STATE' };
      this.store.putPart(book, part);
      // An upload that broke off is told from one under way by when it was last heard of.
      this.store.putBook({ ...row, updated_at: Date.now() });
      return { ok: null };
    });
  }

  /** The owner's own file of a book. */
  original(id: string): Answer<{ readonly title: string; readonly bytes: number; readonly parts: number }> {
    const book = this.store.book(id);
    if (book === undefined || book.state === State.UPLOADING || fileless(book)) return { refused: 'NOT_FOUND' };
    return { ok: { title: book.title, bytes: book.size_bytes, parts: Math.ceil(book.size_bytes / PART_BYTES) } };
  }

  /** The revision a converter may write for `book` under its lease, which this renews; null without one. */
  leased(book: string, lease: string): number | null {
    const held = this.transact(() => leasedBook(this.store, lease, Date.now()));
    return held?.book.id === book ? held.job.revision : null;
  }

  /** Notes what reading a page of `book` took (pages.ts). */
  countReading(book: string, pages: number, costMicrousd: number): void {
    this.store.addReading({ book, pages, cost_microusd: costMicrousd });
    if (pages > 0) this.store.readerBack(book);
  }

  report(): StateReport {
    const now = Date.now();
    const books = this.store.books().filter((book) => book.deleted_at === null);
    const live = new Set(books.map(({ id }) => id));
    const jobs = this.store.jobs().filter(({ book }) => live.has(book));
    return {
      books: books.length,
      waiting: jobs.length,
      waitedMs: waited(jobs, this.store.converterSeen(), now),
      ...this.backup.report(now),
    };
  }

  override fetch(request: Request): Promise<Response> {
    return answer(request, {
      store: this.store,
      transact: this.transact,
      backup: this.backup,
      files: this.files,
      arm: () => this.arm(Date.now()),
    });
  }
}
