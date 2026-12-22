/** The scores, what was written on them and how long they were practised. */
import { Stroke_Color as Color } from '@ziyixi/proto/piano/ui/v1/notes_pb';
import { PianoUiService } from '@ziyixi/proto/piano/ui/v1/piano_ui_service_pb';
import { Piece_Kind as Kind, Piece_State as State } from '@ziyixi/proto/piano/ui/v1/score_pb';
import { expect } from 'vitest';
import { sendPart, statusOf, taken, type AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';

const page = (account: Cloud) => account.client('piano', PianoUiService);
const pieces = async (account: Cloud) => (await page(account).getShelf({ name: 'shelf' })).pieces;
const bytes = (text: string) => new TextEncoder().encode(text);

const MINUET = 'pieces/invented-minuet';
const PICTURES = 'pieces/invented-pictures';
const BINNED = 'pieces/invented-in-the-bin';
const HALF = 'pieces/invented-half-here';
/** One of its two parts is here. */
const HALF_BYTES = 16 * 1024 * 1024 + 9;
const FILES: Readonly<Record<string, readonly string[]>> = {
  [MINUET]: ['%PDF-1.7 a minuet nobody wrote'],
  [PICTURES]: ['the first page', 'the second page, another size'],
  [BINNED]: ['%PDF-1.7 a mistake'],
};
const TITLES: Readonly<Record<string, string>> = {
  [MINUET]: '小步舞曲 G 大调',
  [PICTURES]: 'Étude « sans titre »',
  [BINNED]: 'A Mistake',
};

/** Puts a piece on the shelf with its file. */
async function add(account: Cloud, name: string, title: string, files: readonly string[]): Promise<void> {
  const pieceId = name.slice('pieces/'.length);
  const kind = files.length > 1 ? Kind.PICTURES : Kind.PDF;
  const piece = { title, composer: 'Nobody', kind, fileSizes: files.map((file) => bytes(file).length) };
  await page(account).createPiece({ pieceId, piece });
  expect(await sendPart(account, 'piano', `/upload/${pieceId}/0`, bytes(files.join('')))).toBe(200);
  await page(account).finishUpload({ name });
}

const spot = (at: number) => ({ page: 1, x: 100, y: at });
const line = (strokeId: string, color: Color) => ({
  strokeId,
  page: 2,
  color,
  width: 20,
  systemY: 700,
  coordinates: Array.from({ length: 400 }, (_, index) => (index * 37) % 5000),
});
const passage = (passageId: string, beatsPerMinute: number) => ({
  passageId,
  startSpot: spot(200),
  endSpot: spot(900),
  beatsPerMinute,
  roundCount: 3,
});
const count = (device: string, ...days: string[]) => ({
  device,
  days: days.map((day, index) => ({ day, practiceSeconds: 600 + index })),
  barSeconds: [12, 0, 7, 31],
});

export const piano: AppRebuild = {
  name: 'piano',
  namespace: 'piano-copies',
  async fill(account) {
    await taken(account, () => pieces(account));
    const shelf = page(account);
    for (const [name, files] of Object.entries(FILES)) await add(account, name, TITLES[name] ?? '', files);
    await shelf.updatePiece({
      piece: {
        name: MINUET,
        beatsPerMinute: 96,
        beatsPerBar: 3,
        skipRepeats: true,
        barNumberOffset: 1,
        place: spot(5),
      },
      updateMask: { paths: ['beats_per_minute', 'beats_per_bar', 'skip_repeats', 'bar_number_offset', 'place'] },
    });
    await shelf.changeNotes({
      name: `${MINUET}/notes`,
      passages: [passage('hard-place-1', 60), passage('hard-place-2', 72)],
      strokes: [line('a-red-line', Color.RED), line('a-blue-line', Color.BLUE), line('a-wiped-line', Color.GREY)],
      practiceCount: count('ipad-at-the-piano', '2026-11-30', '2026-12-01'),
    });
    await shelf.changeNotes({ name: `${MINUET}/notes`, removedStrokeIds: ['a-wiped-line'] });
    await shelf.changeNotes({ name: `${MINUET}/notes`, practiceCount: count('the-old-phone', '2026-12-01') });
    await shelf.changeNotes({ name: `${PICTURES}/notes`, strokes: [line('another-line', Color.RED)] });
    await shelf.deletePiece({ name: BINNED });
    const half = { title: 'Half of it', kind: Kind.PDF, fileSizes: [HALF_BYTES] };
    await shelf.createPiece({ pieceId: HALF.slice('pieces/'.length), piece: half });
    expect(await sendPart(account, 'piano', `/upload/${HALF.slice('pieces/'.length)}/1`, bytes('the rest!'))).toBe(200);
  },
  // The device at the piano sends by itself what it holds, and again later when nobody takes it.
  early: (account) => add(account, MINUET, TITLES[MINUET] ?? '', FILES[MINUET] ?? []).catch(() => undefined),
  restored: async (account) => {
    const { modes } = await statusOf(account, 'piano');
    return modes['maintenance'] === false && (await pieces(account)).length > 0;
  },
  async works(account) {
    const back = new Map((await pieces(account)).map((piece) => [piece.name, piece]));
    expect(back.get(HALF)).toMatchObject({ state: State.UPLOADING, uploadedParts: [] });
    expect(back.get(MINUET)).toMatchObject({ beatsPerMinute: 96, beatsPerBar: 3, skipRepeats: true, place: spot(5) });
    expect(back.get(BINNED)?.deleteTime).toBeDefined();
    for (const name of [MINUET, PICTURES]) {
      expect(back.get(name)).toMatchObject({ title: TITLES[name], state: State.READY });
      const file = await account.fetch('piano', `/files/${name.slice('pieces/'.length)}`);
      expect(await file.text()).toBe(FILES[name]?.join(''));
    }
    const notes = await page(account).getNotes({ name: `${MINUET}/notes` });
    expect(notes.strokes.map(({ strokeId }) => strokeId)).toEqual(['a-red-line', 'a-blue-line']);
    expect(notes.passages).toHaveLength(2);
    expect(notes.practiceCounts).toHaveLength(2);
    // Another piece, and a line on it.
    const name = 'pieces/invented-after-all';
    await add(account, name, 'Nach dem Umzug', ['%PDF-1.7 written afterwards']);
    await page(account).changeNotes({ name: `${name}/notes`, strokes: [line('a-new-line', Color.BLUE)] });
    expect((await page(account).getNotes({ name: `${name}/notes` })).strokes).toHaveLength(1);
  },
  lost: {
    'PianoState meta': 'the shelf has another name (`uid`), by which the devices know to send what they hold',
    'PianoState parts': 'a file that was on its way: its page sends it again from the first part',
    BACKUPS: 'the part of that file: no backup names it',
  },
};
