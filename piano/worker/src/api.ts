/**
 * The owner API (proto/piano/ui/v1) and the shared backup methods (proto/common/backup/v1): one handler per rpc, inside
 * PianoState (state.ts), after the Worker's checks (index.ts). A device sends what it changed until it hears an answer, so
 * every call may come twice and changes nothing the second time. A title, a composer or a note never reaches a log.
 */
import { RESTORE_REFUSALS } from '@ziyixi/backup-kit';
import type { StoreHost } from '@ziyixi/backup-kit/store';
import { BackupStatusSchema } from '@ziyixi/proto/common/backup/v1/backup_pb';
import type { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import type { ServiceHandlers, ShapeOf } from '@ziyixi/proto/http-transcoder';
import { ChangeNotesResponseSchema, type PianoUiService } from '@ziyixi/proto/piano/ui/v1/piano_ui_service_pb';
import { Piece_Kind as Kind, Piece_State as State, type Piece } from '@ziyixi/proto/piano/ui/v1/score_pb';
import { create } from '@ziyixi/proto/protobuf';
import { fromWire } from '@ziyixi/proto/wire-json';
import { partBytes } from '@ziyixi/worker-kit/file-parts';
import type { OwnerCall } from '@ziyixi/worker-kit/owner-service';
import { badRequest, namedFields, namedIds, notFound } from '@ziyixi/worker-kit/request';
import { before, between, ID, idOf, orUsual, spotOf, timeOf, wordsOf } from './checks.ts';
import { filesPrefix } from './files.ts';
import {
  BAR_NUMBER_OFFSET_MAX,
  BEATS_PER_BAR,
  BEATS_PER_MINUTE,
  FILES_MAX_BYTES,
  PART_BYTES,
  PICTURES_MAX,
  PIECES_MAX,
  TEXT_MAX,
} from './limits.ts';
import { notesMessage, pieceMessage, shelfMessage } from './messages.ts';
import { applyChange, changeOf } from './notes.ts';
import { pianoError } from './reasons.ts';
import type { PieceRow, Store } from './store.ts';

/** What PianoState gives every handler. */
export interface ApiState {
  readonly store: Store;
  readonly transact: <T>(fn: () => T) => T;
  readonly backup: StoreHost;
  /** Sets the Alarm for work a call left. */
  readonly arm: () => Promise<void>;
}

type Call = OwnerCall<ApiState>;
type Handlers = ServiceHandlers<ShapeOf<typeof PianoUiService>, Call>;

/** The piece a name means, also one in the bin: what other devices still have to say about it is kept with it. */
function named(store: Store, name: string, pattern = 'pieces/*'): PieceRow {
  const [id = ''] = namedIds(name, pattern, ID);
  return store.piece(id) ?? notFound();
}

// ---- the fields of a piece -----------------------------------------------------------------------------------------

type Field =
  | 'title'
  | 'composer'
  | 'beats_per_minute'
  | 'beats_per_bar'
  | 'skip_repeats'
  | 'bar_number_offset'
  | 'place'
  | 'open_time';

/** What each field an update may name does to the row; `place` and `open_time` go together (`openedOf`). */
const FIELDS: Readonly<Record<Exclude<Field, 'place' | 'open_time'>, (piece: Piece) => Partial<PieceRow>>> = {
  title: ({ title }) => ({ title: wordsOf(title, 'title', { least: 1, most: TEXT_MAX }) }),
  composer: ({ composer }) => ({ composer: wordsOf(composer, 'composer', { least: 0, most: TEXT_MAX }) }),
  beats_per_minute: (piece) => ({
    beats_per_minute: orUsual(piece.beatsPerMinute, BEATS_PER_MINUTE, 'beats_per_minute'),
  }),
  beats_per_bar: (piece) => ({ beats_per_bar: orUsual(piece.beatsPerBar, BEATS_PER_BAR, 'beats_per_bar') }),
  skip_repeats: (piece) => ({ skip_repeats: piece.skipRepeats ? 1 : 0 }),
  bar_number_offset: ({ barNumberOffset: offset }) => ({
    bar_number_offset: between(offset, -BAR_NUMBER_OFFSET_MAX, BAR_NUMBER_OFFSET_MAX, 'bar_number_offset'),
  }),
};
const ALL_FIELDS: readonly Field[] = [...(Object.keys(FIELDS) as (keyof typeof FIELDS)[]), 'place', 'open_time'];

/**
 * Where and when the piece was open. The device that had it open last says so, however late its word comes: an
 * `open_time` before the one that is kept says nothing, nor does the place with it.
 */
function openedOf(row: PieceRow, piece: Piece, fields: ReadonlySet<Field>, now: number): Partial<PieceRow> {
  const spot = fields.has('place') && piece.place !== undefined ? spotOf(piece.place, 'place') : null;
  const place = spot ?? { page: 0, x: 0, y: 0 };
  const where = fields.has('place') ? { place_page: place.page, place_x: place.x, place_y: place.y } : {};
  if (!fields.has('open_time')) return where;
  const opened = timeOf(piece.openTime, now);
  return before(opened, row.opened_at) ? {} : { ...where, opened_at: opened };
}

/** The row with the fields an update names, all of them checked. */
function changed(row: PieceRow, piece: Piece, fields: ReadonlySet<Field>, now: number): PieceRow {
  const next: PieceRow = { ...row };
  for (const field of fields) if (field !== 'place' && field !== 'open_time') Object.assign(next, FIELDS[field](piece));
  return Object.assign(next, openedOf(row, piece, fields, now));
}

/** Keeps `next` in the place of `row`; nothing is written, and no time moves, when both say the same. */
function keep(store: Store, row: PieceRow, next: PieceRow, now: number): PieceRow {
  if (Object.entries(next).every(([name, value]) => row[name] === value)) return row;
  const kept = { ...next, updated_at: now };
  store.putPiece(kept);
  return kept;
}

/** The sizes of the files of a new piece, as the store keeps them. */
function filesOf({ kind, fileSizes }: Piece): Pick<PieceRow, 'kind' | 'file_sizes' | 'size_bytes'> {
  if (kind !== Kind.PDF && kind !== Kind.PICTURES) badRequest('kind is missing');
  const total = fileSizes.reduce((sum, size) => sum + size, 0);
  const most = kind === Kind.PDF ? 1 : PICTURES_MAX;
  if (fileSizes.length < 1 || fileSizes.length > most || fileSizes.some((size) => size < 1) || total > FILES_MAX_BYTES)
    throw pianoError('FILE_TOO_LARGE');
  return { kind, file_sizes: JSON.stringify(fileSizes), size_bytes: total };
}

function newPiece(id: string, piece: Piece, now: number): PieceRow {
  const row: PieceRow = {
    id,
    title: '',
    composer: '',
    ...filesOf(piece),
    state: State.UPLOADING,
    beats_per_minute: 0,
    beats_per_bar: 0,
    skip_repeats: 0,
    bar_number_offset: 0,
    place_page: 0,
    place_x: 0,
    place_y: 0,
    opened_at: null,
    notes_revision: 0,
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };
  return changed(row, piece, new Set(ALL_FIELDS), now);
}

/** A part of files still on their way: how long it must be, and the SHA-256 of the one that is here. */
export function expectedPart(store: Store, id: string, part: number): { bytes: number; sha256: string } | null {
  const piece = store.piece(id);
  if (piece?.state !== State.UPLOADING || piece.deleted_at !== null) return null;
  const bytes = partBytes(piece.size_bytes, PART_BYTES, part);
  return bytes === 0 ? null : { bytes, sha256: store.parts(id).find((kept) => kept.part === part)?.sha256 ?? '' };
}

// ---- the calls -----------------------------------------------------------------------------------------------------

export const handlers: Handlers = {
  getShelf({ name }, { env }) {
    if (name !== 'shelf') notFound();
    return Promise.resolve(shelfMessage(env.store));
  },

  createPiece({ piece, pieceId }, { env: { store, transact }, now }) {
    if (piece === undefined) badRequest('piece is missing');
    const made = newPiece(idOf(pieceId, 'piece_id'), piece, now);
    return Promise.resolve(
      transact(() => {
        const known = store.piece(pieceId);
        if (known !== undefined) {
          if (known.kind !== made.kind || known.file_sizes !== made.file_sizes)
            badRequest('the piece_id is another piece’s');
          return pieceMessage(store, known);
        }
        if (store.pieceCount() >= PIECES_MAX) throw pianoError('SHELF_FULL');
        // The files of an earlier piece of this name may still wait to be deleted: they would go with the new ones.
        store.dropLeftover(filesPrefix(pieceId));
        store.putPiece(made);
        return pieceMessage(store, made);
      }),
    );
  },

  finishUpload({ name }, { env: { store, transact }, now }) {
    return Promise.resolve(
      transact(() => {
        const piece = named(store, name);
        if (piece.state === State.READY) return pieceMessage(store, piece);
        if (piece.deleted_at !== null) throw pianoError('WRONG_STATE');
        const here = store.parts(piece.id).reduce((sum, { bytes }) => sum + bytes, 0);
        if (here !== piece.size_bytes) throw pianoError('PARTS_MISSING');
        return pieceMessage(store, keep(store, piece, { ...piece, state: State.READY }, now));
      }),
    );
  },

  updatePiece({ piece, updateMask }, { env: { store, transact }, now }) {
    if (piece === undefined) badRequest('piece is missing');
    const fields = namedFields(updateMask, ALL_FIELDS);
    return Promise.resolve(
      transact(() => {
        const row = named(store, piece.name);
        return pieceMessage(store, keep(store, row, changed(row, piece, fields, now), now));
      }),
    );
  },

  async deletePiece({ name }, { env: { store, transact, arm }, now }) {
    const answer = transact(() => {
      const row = named(store, name);
      return pieceMessage(store, keep(store, row, { ...row, deleted_at: row.deleted_at ?? now }, now));
    });
    await arm();
    return answer;
  },

  undeletePiece({ name }, { env: { store, transact }, now }) {
    return Promise.resolve(
      transact(() => {
        const row = named(store, name);
        return pieceMessage(store, keep(store, row, { ...row, deleted_at: null }, now));
      }),
    );
  },

  getNotes({ name }, { env: { store } }) {
    return Promise.resolve(notesMessage(store, named(store, name, 'pieces/*/notes')));
  },

  changeNotes(request, { env: { store, transact }, now }) {
    const change = changeOf(request, now);
    return Promise.resolve(
      transact(() => {
        const row = named(store, request.name, 'pieces/*/notes');
        const revision = row.notes_revision + (applyChange(store, row.id, change) ? 1 : 0);
        if (revision !== row.notes_revision) store.putPiece({ ...row, notes_revision: revision });
        return create(ChangeNotesResponseSchema, { previousRevision: row.notes_revision, revision });
      }),
    );
  },
};

/** The route names the one status there is, so neither method has a name to check. */
export const backupHandlers: ServiceHandlers<ShapeOf<typeof BackupService>, Call> = {
  getBackupStatus: (_request, { env, now }) =>
    Promise.resolve(fromWire(BackupStatusSchema, env.backup.status(now)).message),

  async restoreBackup({ backup }, { env, now }) {
    const started = await env.backup.start(backup, now);
    if (!started.ok) throw pianoError(RESTORE_REFUSALS[started.code].reason);
    await env.arm();
    return fromWire(BackupStatusSchema, env.backup.status(now)).message;
  },
};
