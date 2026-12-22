/**
 * The daily backup in workerd: the Alarm writes it, with the owner's files, and copies both to Storage; an object that
 * lost everything takes them back by itself, from the bucket or, on a new account, from the copy. Invented pieces only.
 */
import { Stroke_Color as Color, type Notes } from '@ziyixi/proto/piano/ui/v1/notes_pb';
import { Piece_Kind as Kind, Piece_State as State, type Shelf } from '@ziyixi/proto/piano/ui/v1/score_pb';
import { expect, it } from 'vitest';
import { addPiece, put, reasonOf, until, withPiano, type Piano } from './harness.ts';

const READY = 'piece-of-tests-a';
const HALF = 'piece-of-tests-b';
const name = `pieces/${READY}/notes`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface Everything {
  readonly shelf: Shelf;
  readonly notes: Notes;
}
const everything = async ({ api }: Piano): Promise<Everything> => ({
  shelf: await api.getShelf({ name: 'shelf' }),
  notes: await api.getNotes({ name }),
});

/** A shelf with one whole piece and one on its way, which is backed up; what the shelf said before. */
async function backedUp(piano: Piano): Promise<Everything> {
  await addPiece(piano, READY);
  await piano.api.changeNotes({
    name,
    passages: [{ passageId: 'passage-1', startSpot: { page: 1 }, endSpot: { page: 2 }, beatsPerMinute: 60 }],
    strokes: [{ strokeId: 'stroke-10', page: 1, systemY: 7, color: Color.GREY, width: 9, coordinates: [1, 2] }],
    practiceCount: { device: 'device-ipad', days: [{ day: '2026-12-20', practiceSeconds: 9 }], barSeconds: [4, 5] },
  });
  await piano.api.createPiece({ pieceId: HALF, piece: { title: 'B', kind: Kind.PDF, fileSizes: [4] } });
  await put(piano, HALF, 0, 'four');
  const before = await everything(piano);
  await piano.startBackup();
  await until('the copy', async () => {
    const { lastBackup } = await piano.backups.getBackupStatus({ name: 'backupStatus' });
    return lastBackup !== '' && (await piano.copied()).includes(`${lastBackup}manifest.json`);
  });
  return before;
}

async function comesBack(piano: Piano, before: Everything): Promise<void> {
  // A page that asked for a file must not take it for gone.
  expect(reasonOf(await (await piano.fetch(`/files/${READY}`)).json())).toBe('RESTORE_RUNNING');
  await until('the restore', async () => {
    const shelf = await piano.fetch('/api/v1/shelf');
    return shelf.ok && (await piano.api.getShelf({ name: 'shelf' })).pieces.length === 2;
  });
  const { shelf, notes } = await everything(piano);
  // The part of the unfinished piece is asked for again: no backup holds it.
  expect(before.shelf.pieces.map(({ uploadedParts }) => uploadedParts)).toContainEqual([0]);
  expect(shelf.pieces).toEqual(before.shelf.pieces.map((piece) => ({ ...piece, uploadedParts: [] })));
  expect(notes).toEqual(before.notes);
  // The devices see that this is another store, whose revisions are not the ones they know.
  expect([before.shelf.uid, shelf.uid]).toEqual([expect.stringMatching(UUID), expect.stringMatching(UUID)]);
  expect(shelf.uid).not.toBe(before.shelf.uid);
  expect((await piano.api.getShelf({ name: 'shelf' })).uid).toBe(shelf.uid);
  expect(await (await piano.fetch(`/files/${READY}`)).text()).toBe('onetwo');
  await put(piano, HALF, 0, 'four');
  expect(await piano.api.finishUpload({ name: `pieces/${HALF}` })).toMatchObject({ state: State.READY });
}

it('holds every table and the owner’s files, and tells Home about nothing', () =>
  withPiano(async (piano) => {
    await backedUp(piano);
    const copied = await piano.copied();
    expect(copied.filter((key) => key.startsWith('evidence/'))).toEqual([`evidence/scores/${READY}/000`]);
    const tables = copied.flatMap((key) => /\/tables\/(\w+)/.exec(key)?.[1] ?? []);
    for (const table of ['pieces', 'parts', 'passages', 'strokes', 'practice_days', 'bar_counts'])
      expect(tables, table).toContain(table);
    const { signals, counters } = await piano.status();
    // Outside the loopback the dev bypass is no login at all.
    expect(signals.map(({ code }) => code)).toEqual(['access_not_configured']);
    expect(counters).toMatchObject({ pieces: 2 });
  }));

it('brings a lost shelf back from the bucket', () =>
  withPiano(async (piano) => {
    const before = await backedUp(piano);
    await piano.loseEverything();
    await comesBack(piano, before);
  }));

it('brings it back from the second copy on a new account', () =>
  withPiano(async (piano) => {
    const before = await backedUp(piano);
    await piano.emptyBucket();
    await piano.loseEverything();
    await comesBack(piano, before);
  }));

it('does not load a backup over a shelf that has pieces', () =>
  withPiano(async (piano) => {
    await backedUp(piano);
    const { lastBackup: backup } = await piano.backups.getBackupStatus({ name: 'backupStatus' });
    expect(await piano.refusal(piano.backups.restoreBackup({ name: 'backupStatus', backup }))).toBe('STORE_NOT_EMPTY');
  }));
