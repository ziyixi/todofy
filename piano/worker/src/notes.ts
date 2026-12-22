/**
 * What one device changed in a piece's notes (ChangeNotes): checked first, then put into the store in one transaction.
 * Everything a change names it names by an ID of the page's own, a passage says when it was practised, and a count only
 * grows, so the same change twice leaves the notes as they are.
 */
import {
  Stroke_Color as Color,
  type Passage,
  type PracticeCount,
  type Stroke,
} from '@ziyixi/proto/piano/ui/v1/notes_pb';
import type { ChangeNotesRequest } from '@ziyixi/proto/piano/ui/v1/piano_ui_service_pb';
import { badRequest, dayStart } from '@ziyixi/worker-kit/request';
import { atMost, between, coordinateOf, idOf, pageOf, spotOf, timeOf } from './checks.ts';
import {
  BARS_MAX,
  BEATS_PER_MINUTE,
  DAY_SECONDS,
  DAYS_MAX,
  DEVICES_MAX,
  NEW_STROKES_MAX,
  PASSAGES_MAX,
  POINTS_MAX,
  STROKE_POINTS_MAX,
  STROKE_WIDTH_MAX,
  STROKES_MAX,
} from './limits.ts';
import { pianoError } from './reasons.ts';
import type { DayRow, PassageRow, Store, StrokeRow } from './store.ts';

const INT32_MAX = 2_147_483_647;
const COLORS: ReadonlySet<Color> = new Set([Color.RED, Color.BLUE, Color.GREY]);

export interface NotesChange {
  readonly passages: readonly PassageRow[];
  readonly gonePassages: readonly string[];
  readonly strokes: readonly StrokeRow[];
  readonly goneStrokes: readonly string[];
  readonly count: {
    readonly device: string;
    readonly days: readonly DayRow[];
    readonly bars: readonly number[];
  } | null;
}

function passageOf(passage: Passage, now: number): PassageRow {
  const start = spotOf(passage.startSpot, 'start_spot');
  const end = spotOf(passage.endSpot, 'end_spot');
  const { least, most } = BEATS_PER_MINUTE;
  return {
    id: idOf(passage.passageId, 'passage_id'),
    start_page: start.page,
    start_x: start.x,
    start_y: start.y,
    end_page: end.page,
    end_x: end.x,
    end_y: end.y,
    beats_per_minute: between(passage.beatsPerMinute, least, most, 'beats_per_minute'),
    rounds: between(passage.roundCount, 0, INT32_MAX, 'round_count'),
    practiced_at: timeOf(passage.practiceTime, now),
  };
}

function strokeOf({ strokeId, page, systemY, color, width, coordinates }: Stroke): StrokeRow {
  if (!COLORS.has(color)) badRequest('color is no colour');
  const points = coordinates.length / 2;
  if (!Number.isInteger(points) || points < 1 || points > STROKE_POINTS_MAX)
    badRequest('a line has no or too many points');
  return {
    id: idOf(strokeId, 'stroke_id'),
    page: pageOf(page),
    system_y: coordinateOf(systemY),
    color,
    width: between(width, 1, STROKE_WIDTH_MAX, 'width'),
    points,
    coordinates: JSON.stringify(coordinates.map(coordinateOf)),
  };
}

function countOf({ device, days, barSeconds }: PracticeCount): NotesChange['count'] {
  idOf(device, 'device');
  atMost(days, DAYS_MAX, 'days');
  atMost(barSeconds, BARS_MAX, 'bar_seconds');
  return {
    device,
    days: days.map(({ day, practiceSeconds }) => {
      dayStart(day);
      return { device, day, seconds: between(practiceSeconds, 0, DAY_SECONDS, 'practice_seconds') };
    }),
    bars: barSeconds.map((seconds) => between(seconds, 0, INT32_MAX, 'bar_seconds')),
  };
}

/** The change a request holds; refused whole when a part of it is not valid. */
export function changeOf(request: ChangeNotesRequest, now: number): NotesChange {
  atMost(request.passages, PASSAGES_MAX, 'passages');
  atMost(request.removedPassageIds, PASSAGES_MAX, 'removed_passage_ids');
  atMost(request.strokes, NEW_STROKES_MAX, 'strokes');
  atMost(request.removedStrokeIds, STROKES_MAX, 'removed_stroke_ids');
  return {
    passages: request.passages.map((passage) => passageOf(passage, now)),
    gonePassages: request.removedPassageIds.map((id) => idOf(id, 'a removed passage')),
    strokes: request.strokes.map(strokeOf),
    goneStrokes: request.removedStrokeIds.map((id) => idOf(id, 'a removed line')),
    count: request.practiceCount === undefined ? null : countOf(request.practiceCount),
  };
}

/** The larger number of each bar, without the bars at the end that nobody practised. */
export function grown(kept: readonly number[], sent: readonly number[]): number[] {
  const longer = kept.length < sent.length ? sent : kept;
  const bars = longer.map((_, i) => Math.max(kept[i] ?? 0, sent[i] ?? 0));
  return bars.slice(0, bars.findLastIndex((seconds) => seconds > 0) + 1);
}

function count(store: Store, piece: string, { device, days, bars }: NonNullable<NotesChange['count']>): boolean {
  const kept = store.bars(piece, device);
  const seconds = grown(kept ?? [], bars);
  const moreDays = days.filter((day) => store.growDay(piece, day)).length > 0;
  const moreBars = seconds.some((bar, i) => bar > (kept?.[i] ?? 0));
  if (!moreDays && !moreBars) return false;
  store.putBars(piece, device, seconds);
  if (store.deviceCount(piece) > DEVICES_MAX || store.dayCount(piece, device) > DAYS_MAX)
    throw pianoError('COUNTS_FULL');
  return true;
}

/**
 * Puts a change into the store, in the caller's transaction; whether the notes are others now. What a change both brings
 * and takes away is gone.
 */
export function applyChange(store: Store, piece: string, change: NotesChange): boolean {
  const [gonePassages, goneStrokes] = [new Set(change.gonePassages), new Set(change.goneStrokes)];
  const changed = [
    store.remove('passages', piece, change.gonePassages),
    store.remove('strokes', piece, change.goneStrokes),
  ];
  for (const passage of change.passages)
    if (!gonePassages.has(passage.id)) changed.push(store.putPassage(piece, passage));
  if (store.passageCount(piece) > PASSAGES_MAX) throw pianoError('NOTES_FULL');
  const strokes = change.strokes.filter(({ id }) => !goneStrokes.has(id));
  if (store.addStrokes(piece, strokes)) {
    const { lines, points } = store.strokeCounts(piece);
    if (lines > STROKES_MAX || points > POINTS_MAX) throw pianoError('NOTES_FULL');
    changed.push(true);
  }
  if (change.count !== null) changed.push(count(store, piece, change.count));
  return changed.includes(true);
}
