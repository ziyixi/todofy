/** The rows of the store as the messages of the owner API (proto/piano/ui/v1). */
import {
  NotesSchema,
  PassageSchema,
  PracticeCountSchema,
  type Notes,
  type Passage,
} from '@ziyixi/proto/piano/ui/v1/notes_pb';
import {
  Piece_State as State,
  PieceSchema,
  ShelfSchema,
  type Piece,
  type Shelf,
} from '@ziyixi/proto/piano/ui/v1/score_pb';
import { create, type MessageInitShape } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { PART_BYTES, PURGE_MS } from './limits.ts';
import type { PassageRow, PieceRow, Store } from './store.ts';

/** The times a piece may have, each one unset without its moment. */
function timesOf(row: PieceRow): Pick<MessageInitShape<typeof PieceSchema>, 'openTime' | 'deleteTime' | 'purgeTime'> {
  return {
    ...(row.opened_at === null ? {} : { openTime: timestampFromMs(row.opened_at) }),
    ...(row.deleted_at === null
      ? {}
      : { deleteTime: timestampFromMs(row.deleted_at), purgeTime: timestampFromMs(row.deleted_at + PURGE_MS) }),
  };
}

function message(row: PieceRow, uploadedParts: number[]): Piece {
  return create(PieceSchema, {
    name: `pieces/${row.id}`,
    title: row.title,
    composer: row.composer,
    kind: row.kind,
    fileSizes: JSON.parse(row.file_sizes) as number[],
    state: row.state,
    partSizeBytes: PART_BYTES,
    uploadedParts,
    beatsPerMinute: row.beats_per_minute,
    beatsPerBar: row.beats_per_bar,
    skipRepeats: row.skip_repeats === 1,
    barNumberOffset: row.bar_number_offset,
    ...(row.place_page === 0 ? {} : { place: { page: row.place_page, x: row.place_x, y: row.place_y } }),
    notesRevision: row.notes_revision,
    createTime: timestampFromMs(row.created_at),
    updateTime: timestampFromMs(row.updated_at),
    ...timesOf(row),
  });
}

/** One piece as the shelf shows it. */
export function pieceMessage(store: Store, row: PieceRow): Piece {
  return message(row, row.state === State.UPLOADING ? store.parts(row.id).map(({ part }) => part) : []);
}

export function shelfMessage(store: Store): Shelf {
  const parts = Map.groupBy(store.partsOnTheWay(), ({ piece }) => piece);
  return create(ShelfSchema, {
    name: 'shelf',
    pieces: store.pieces().map((row) => message(row, parts.get(row.id)?.map(({ part }) => part) ?? [])),
    uid: store.uid(),
  });
}

function passageMessage(row: PassageRow): Passage {
  return create(PassageSchema, {
    passageId: row.id,
    startSpot: { page: row.start_page, x: row.start_x, y: row.start_y },
    endSpot: { page: row.end_page, x: row.end_x, y: row.end_y },
    beatsPerMinute: row.beats_per_minute,
    roundCount: row.rounds,
    ...(row.practiced_at === null ? {} : { practiceTime: timestampFromMs(row.practiced_at) }),
  });
}

export function notesMessage(store: Store, { id, notes_revision: revision }: PieceRow): Notes {
  const days = Map.groupBy(store.practiceDays(id), ({ device }) => device);
  return create(NotesSchema, {
    name: `pieces/${id}/notes`,
    passages: store.passages(id).map(passageMessage),
    strokes: store.strokes(id).map(({ id: strokeId, page, system_y: systemY, color, width, coordinates }) => ({
      strokeId,
      page,
      systemY,
      color,
      width,
      coordinates: JSON.parse(coordinates) as number[],
    })),
    practiceCounts: store.barCounts(id).map(({ device, seconds }) =>
      create(PracticeCountSchema, {
        device,
        days: (days.get(device) ?? []).map((row) => ({ day: row.day, practiceSeconds: row.seconds })),
        barSeconds: JSON.parse(seconds) as number[],
      }),
    ),
    revision,
  });
}
