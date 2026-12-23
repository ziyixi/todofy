/**
 * PianoState (../../docs/design.md): the single SQLite-backed Durable Object "piano-v1", which holds the shelf and the
 * owner's notes on every piece. The Worker checks every caller first and then makes one call here:
 *
 * - `fetch(request)`: the owner API (api.ts) and the backup's (common.backup.v1) through the shared transcoder;
 * - `expectPart`, `keepPart`, `files`: whether a file may pass between a request and the bucket (files.ts);
 * - `report()`: how many pieces there are and the backup's facts, for the Ops status.
 *
 * Its one Alarm takes a step at a time: the restore of its own data, the chores (chores.ts), the backup. While it is not
 * known whether the data has to be restored, every call but the backup's own answers RESTORE_RUNNING.
 */
import { DurableObject } from 'cloudflare:workers';
import { sha256Hex } from '@ziyixi/backup-kit';
import type { StoreReport } from '@ziyixi/backup-kit/store';
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import { PianoUiService } from '@ziyixi/proto/piano/ui/v1/piano_ui_service_pb';
import { Piece_State as State } from '@ziyixi/proto/piano/ui/v1/score_pb';
import { alarmLate } from '@ziyixi/worker-jobs';
import { limited } from '@ziyixi/worker-kit/dependency';
import { partCount, type Answer, type Part } from '@ziyixi/worker-kit/file-parts';
import { objectApi, ownerApi } from '@ziyixi/worker-kit/owner-service';
import { backupHandlers, expectedPart, handlers, type ApiState } from './api.ts';
import { pianoBackup } from './backup.ts';
import { Chores } from './chores.ts';
import type { Env } from './env.ts';
import { ALARM_RETRY_MS, ALARM_STEP_MS, BUCKET_MS, PART_BYTES } from './limits.ts';
import { API, pianoError, type Reason } from './reasons.ts';
import { Store, type PartRow } from './store.ts';

const answer = objectApi<ApiState>(
  API,
  ownerApi(BackupService, backupHandlers),
  ownerApi(PianoUiService, handlers, {
    ready({ env, now }) {
      if (env.backup.expecting(now)) throw pianoError('RESTORE_RUNNING');
    },
  }),
);

/** What the Ops status reads (ops-status.ts). */
export interface StateReport extends StoreReport {
  /** The pieces on the shelf. */
  readonly pieces: number;
}

/** A piece's files, as the Worker answers them. */
export interface PieceFiles {
  readonly bytes: number;
  readonly parts: number;
  readonly etag: string;
}

export class PianoState extends DurableObject<Env> {
  private readonly api: ApiState;
  private readonly chores: Chores;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const { storage } = ctx;
    const store = new Store(storage.sql);
    this.api = {
      store,
      transact: (fn) => storage.transactionSync(fn),
      backup: pianoBackup(storage, env.BACKUPS, env.BACKUP_COPIES),
      arm: () => this.arm(Date.now()),
    };
    // An Alarm that waits for a silent bucket would do nothing else.
    this.chores = new Chores(store, limited('bucket', env.BACKUPS, BUCKET_MS), this.api.transact);
    void ctx.blockConcurrencyWhile(async () => {
      store.migrate();
      // The first Alarm, one that was lost, and one set before a release that moved the next step forward.
      if (await alarmLate(storage, this.due())) await this.arm(Date.now());
    });
  }

  /** When the chores may go on: never before it is known whether the data has to be restored. */
  private choresDue(): number {
    return this.api.backup.settling() ? Infinity : this.chores.due();
  }

  /** When the next step is due; Infinity when none is. */
  private due(): number {
    return Math.min(this.api.backup.due(Date.now()), this.choresDue());
  }

  /** Sets the Alarm for the next step, never before `earliest`; none when nothing is due. */
  private async arm(earliest: number): Promise<void> {
    const due = this.due();
    await (due === Infinity ? this.ctx.storage.deleteAlarm() : this.ctx.storage.setAlarm(Math.max(due, earliest)));
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    let next = ALARM_STEP_MS;
    try {
      await (this.choresDue() <= now ? this.chores : this.api.backup).step(now);
    } catch (error) {
      // The bucket or Storage did not answer where a step has no retry of its own.
      console.log(JSON.stringify({ alarm: { error: error instanceof Error ? error.name : 'unknown' } }));
      next = ALARM_RETRY_MS;
    }
    await this.arm(Date.now() + next);
  }

  private refusal(id: string): Reason | null {
    if (this.api.backup.expecting(Date.now())) return 'RESTORE_RUNNING';
    return this.api.store.piece(id) === undefined ? 'NOT_FOUND' : null;
  }

  /** What a part of files on their way must be; the Worker then puts it into the bucket and calls `keepPart`. */
  expectPart(id: string, part: number): Answer<Part, Reason> {
    const refused = this.refusal(id);
    if (refused !== null) return { refused };
    const expected = expectedPart(this.api.store, id, part);
    return expected === null ? { refused: 'WRONG_STATE' } : { ok: expected };
  }

  keepPart(id: string, part: PartRow): Answer<null, Reason> {
    const expected = this.expectPart(id, part.part);
    if ('refused' in expected) return expected;
    this.api.store.putPart(id, part, Date.now());
    return { ok: null };
  }

  /** The files of a piece that stands on the shelf whole; NOT_FOUND for any other. */
  async files(id: string): Promise<Answer<PieceFiles, Reason>> {
    const refused = this.refusal(id);
    if (refused !== null) return { refused };
    const piece = this.api.store.piece(id);
    if (piece?.state !== State.READY || piece.deleted_at !== null) return { refused: 'NOT_FOUND' };
    const digests = this.api.store.parts(id).map(({ sha256 }) => sha256);
    const etag = `"${await sha256Hex(new TextEncoder().encode(digests.join('')))}"`;
    return { ok: { bytes: piece.size_bytes, parts: partCount(piece.size_bytes, PART_BYTES), etag } };
  }

  report(): StateReport {
    return { pieces: this.api.store.shelfCount(), ...this.api.backup.report(Date.now()) };
  }

  override fetch(request: Request): Promise<Response> {
    return answer(request, this.api);
  }
}
