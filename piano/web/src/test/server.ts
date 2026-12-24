/** A server in memory that answers as piano/worker does, for two or more devices of a test. */
import {
  ChangeNotesResponseSchema,
  type ChangeNotesRequest,
  type CreatePieceRequest,
  type UpdatePieceRequest,
} from '@ziyixi/proto/piano/ui/v1/piano_ui_service_pb';
import {
  NotesSchema,
  PracticeCountSchema,
  type Passage,
  type PracticeCount,
  type Stroke,
} from '@ziyixi/proto/piano/ui/v1/notes_pb';
import { Piece_State, PieceSchema, ShelfSchema, type Piece } from '@ziyixi/proto/piano/ui/v1/score_pb';
import { create, type MessageInitShape } from '@ziyixi/proto/protobuf';
import { timestampFromMs, timestampMs } from '@ziyixi/proto/protobuf-wkt';
import { ApiError, type Api } from '../api.ts';

interface Row {
  piece: Piece;
  files: Uint8Array;
  passages: Map<string, Passage>;
  strokes: Map<string, Stroke>;
  counts: Map<string, PracticeCount>;
}

const PART = 4;
const DAY = 86_400_000;
/** The device that had a piece open last says these, and they move no `update_time`. */
const OPENED: readonly (keyof Piece)[] = ['place', 'openTime'];
const refuse = (status: number, reason: string): never => {
  throw new ApiError(status, reason, reason);
};

export class Server {
  readonly rows = new Map<string, Row>();
  readonly calls: string[] = [];
  /**
   * `offline` fails as fetch does; `signed out` too, which is why the page has to look twice. `refused` is the service's
   * own answer to a login it does not take.
   */
  state: 'there' | 'offline' | 'signed out' | 'refused' = 'there';
  /** How many devices may count for one piece. */
  devices = 50;
  /** How many lines and passages the notes of one piece hold. */
  lines = 5000;
  passages = 200;
  /** The store's name: another one after every restore. */
  private uid = 'store-1';
  private clock = 0;

  /** Later than any time before: two changes in one millisecond of a test are still one after the other. */
  private now(): Piece['updateTime'] {
    this.clock = Math.max(this.clock + 1, Date.now());
    return timestampFromMs(this.clock);
  }

  /** Takes a backup, and answers how to come back from it. */
  backup(): () => void {
    const kept = structuredClone(this.rows);
    return () => {
      this.uid = `${this.uid}+`;
      this.rows.clear();
      for (const [id, row] of structuredClone(kept)) this.rows.set(id, row);
    };
  }

  row(name: string): Row {
    return this.rows.get(name.split('/')[1] ?? '') ?? refuse(404, 'NOT_FOUND');
  }

  /** What a device calls in place of the real client. */
  get api(): Api {
    const answers: Record<string, (request: never) => unknown> = {
      getShelf: () =>
        create(ShelfSchema, {
          name: 'shelf',
          uid: this.uid,
          pieces: [...this.rows.values()].map(({ piece }) => piece),
        }),
      createPiece: (request: CreatePieceRequest) => this.createPiece(request),
      finishUpload: ({ name }: { name: string }) => this.finish(name),
      updatePiece: (request: UpdatePieceRequest) => this.update(request),
      deletePiece: ({ name }: { name: string }) => this.bin(name, true),
      undeletePiece: ({ name }: { name: string }) => this.bin(name, false),
      getNotes: ({ name }: { name: string }) => this.notes(name),
      changeNotes: (request: ChangeNotesRequest) => this.change(request),
    };
    return Object.fromEntries(
      Object.entries(answers).map(([name, answer]) => [
        name,
        async (request: never) => {
          await Promise.resolve();
          if (this.state === 'refused') refuse(401, 'UNAUTHORIZED');
          if (this.state !== 'there') throw new ApiError(0, 'NETWORK_ERROR', 'no network');
          this.calls.push(name);
          return answer(request);
        },
      ]),
    ) as unknown as Api;
  }

  private createPiece({ pieceId, piece }: CreatePieceRequest): Piece {
    const known = this.rows.get(pieceId);
    if (known !== undefined) return known.piece;
    const size = (piece?.fileSizes ?? []).reduce((sum, bytes) => sum + bytes, 0);
    const now = timestampFromMs(Date.now());
    const made = create(PieceSchema, {
      ...(piece as MessageInitShape<typeof PieceSchema>),
      state: Piece_State.UPLOADING,
      partSizeBytes: PART,
      createTime: now,
      updateTime: this.now(),
    });
    const row = {
      piece: made,
      files: new Uint8Array(size),
      passages: new Map(),
      strokes: new Map(),
      counts: new Map(),
    };
    this.rows.set(pieceId, row);
    return made;
  }

  private finish(name: string): Piece {
    const row = this.row(name);
    if (row.piece.state === Piece_State.READY) return row.piece;
    if (row.piece.deleteTime !== undefined) refuse(400, 'WRONG_STATE');
    const parts = Math.ceil(row.files.length / PART);
    if (row.piece.uploadedParts.length < parts) refuse(400, 'PARTS_MISSING');
    const updateTime = this.now();
    row.piece = { ...row.piece, state: Piece_State.READY, uploadedParts: [], partSizeBytes: 0, updateTime };
    return row.piece;
  }

  private update({ piece, updateMask }: UpdatePieceRequest): Piece {
    if (piece === undefined) return refuse(400, 'BAD_REQUEST');
    const row = this.row(piece.name);
    const names: Record<string, keyof Piece> = {
      title: 'title',
      composer: 'composer',
      beats_per_minute: 'beatsPerMinute',
      beats_per_bar: 'beatsPerBar',
      skip_repeats: 'skipRepeats',
      bar_number_offset: 'barNumberOffset',
      place: 'place',
      open_time: 'openTime',
    };
    const change: Partial<Record<keyof Piece, unknown>> = {};
    for (const path of updateMask?.paths ?? []) {
      const name = names[path];
      if (name !== undefined) change[name] = piece[name];
    }
    const at = ({ openTime }: Piece): number => (openTime === undefined ? 0 : timestampMs(openTime));
    if (change.openTime !== undefined && at(piece) < at(row.piece)) for (const name of OPENED) delete change[name];
    const fields = Object.keys(change).some((name) => !OPENED.includes(name as keyof Piece));
    const updateTime = fields ? this.now() : row.piece.updateTime;
    row.piece = { ...row.piece, ...(change as Partial<Piece>), updateTime };
    return row.piece;
  }

  private bin(name: string, away: boolean): Piece {
    const row = this.row(name);
    const { deleteTime, purgeTime, ...rest } = row.piece;
    if ((deleteTime !== undefined) === away) return row.piece;
    rest.updateTime = this.now();
    row.piece = away
      ? { ...rest, deleteTime: timestampFromMs(Date.now()), purgeTime: timestampFromMs(Date.now() + 30 * DAY) }
      : rest;
    return row.piece;
  }

  private notes(name: string): unknown {
    const row = this.row(name);
    return create(NotesSchema, {
      name,
      passages: [...row.passages.values()],
      strokes: [...row.strokes.values()],
      practiceCounts: [...row.counts.values()],
      revision: row.piece.notesRevision,
    });
  }

  private change(request: ChangeNotesRequest): unknown {
    const row = this.row(request.name);
    const previousRevision = row.piece.notesRevision;
    const count = request.practiceCount;
    if (count !== undefined && !row.counts.has(count.device) && row.counts.size >= this.devices)
      refuse(400, 'COUNTS_FULL');
    const full = (kept: ReadonlyMap<string, unknown>, sent: string[], gone: string[], most: number): boolean =>
      sent.length > 0 && [...new Set([...kept.keys(), ...sent])].filter((id) => !gone.includes(id)).length > most;
    const passages = request.passages.map(({ passageId }) => passageId);
    const lines = request.strokes.map(({ strokeId }) => strokeId);
    if (
      full(row.passages, passages, request.removedPassageIds, this.passages) ||
      full(row.strokes, lines, request.removedStrokeIds, this.lines)
    )
      refuse(400, 'NOTES_FULL');
    for (const passage of request.passages) this.passage(row, passage);
    for (const id of request.removedPassageIds) row.passages.delete(id);
    for (const stroke of request.strokes)
      if (!row.strokes.has(stroke.strokeId)) row.strokes.set(stroke.strokeId, stroke);
    for (const id of request.removedStrokeIds) row.strokes.delete(id);
    if (count !== undefined) this.count(row, count);
    row.piece = { ...row.piece, notesRevision: previousRevision + 1 };
    return create(ChangeNotesResponseSchema, { previousRevision, revision: previousRevision + 1 });
  }

  /** The device that practised it last says how it is; the larger count of rounds stays. */
  private passage({ passages }: Row, sent: Passage): void {
    const kept = passages.get(sent.passageId);
    const at = ({ practiceTime }: Passage): number => (practiceTime === undefined ? 0 : timestampMs(practiceTime));
    const next = kept !== undefined && at(sent) < at(kept) ? kept : sent;
    passages.set(sent.passageId, { ...next, roundCount: Math.max(sent.roundCount, kept?.roundCount ?? 0) });
  }

  private count(row: Row, { device, days, barSeconds }: PracticeCount): void {
    const kept = row.counts.get(device);
    const sums = new Map((kept?.days ?? []).map(({ day, practiceSeconds }) => [day, practiceSeconds]));
    for (const { day, practiceSeconds } of days) sums.set(day, Math.max(sums.get(day) ?? 0, practiceSeconds));
    const length = Math.max(barSeconds.length, kept?.barSeconds.length ?? 0);
    row.counts.set(
      device,
      create(PracticeCountSchema, {
        device,
        days: [...sums].sort().map(([day, practiceSeconds]) => ({ day, practiceSeconds })),
        barSeconds: Array.from({ length }, (_, k) => Math.max(barSeconds[k] ?? 0, kept?.barSeconds[k] ?? 0)),
      }),
    );
  }

  /** In place of fetch: the parts of files, there and back. */
  readonly fetch = async (address: string, init: RequestInit = {}): Promise<Response> => {
    if (this.state !== 'there') throw new TypeError('Failed to fetch');
    const [, kind = '', id = '', part = ''] = address.split('/');
    const row = this.rows.get(id);
    if (row === undefined) return new Response(null, { status: 404 });
    if (kind === 'files') return new Response(row.files.slice());
    const { body } = init;
    if (!(body instanceof Blob)) throw new Error('a part is a Blob');
    row.files.set(new Uint8Array(await body.arrayBuffer()), Number(part) * PART);
    row.piece = { ...row.piece, uploadedParts: [...row.piece.uploadedParts, Number(part)].sort((a, b) => a - b) };
    this.calls.push(`part ${part}`);
    return new Response(null, { status: 204 });
  };
}
