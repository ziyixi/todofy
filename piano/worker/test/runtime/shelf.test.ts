/** The shelf in workerd: files come in, are changed, fetched back and thrown away. Invented pieces only. */
import { Piece_Kind as Kind, Piece_State as State, type Piece } from '@ziyixi/proto/piano/ui/v1/score_pb';
import { timestampFromMs, timestampMs } from '@ziyixi/proto/protobuf/wkt';
import { describe, expect, it } from 'vitest';
import { addPiece, digest, put, reasonOf, until, withPiano, type Piano } from './harness.ts';

const A = 'piece-of-tests-a';
const B = 'piece-of-tests-b';
const C = 'piece-of-tests-c';
const PART = 16 * 1024 * 1024;

const shelf = async (piano: Piano) => (await piano.api.getShelf({ name: 'shelf' })).pieces;
const names = async (piano: Piano) => (await shelf(piano)).map(({ name }) => name.slice('pieces/'.length));
/** Sends some fields of a piece. */
const update = (piano: Piano, id: string, paths: string[], fields: object) =>
  piano.api.updatePiece({ piece: { ...fields, name: `pieces/${id}` }, updateMask: { paths } });
const openedAt = ({ openTime }: Piece) => (openTime === undefined ? null : timestampMs(openTime));
/** The days a deleted piece is kept. */
const keptDays = ({ deleteTime, purgeTime }: Piece) =>
  deleteTime && purgeTime && (timestampMs(purgeTime) - timestampMs(deleteTime)) / 86_400_000;

describe('the files of a piece', () => {
  it('come in parts over all of them, go on where they broke off, and come back as one', () =>
    withPiano(async (piano) => {
      const files = [new Uint8Array(PART - 3).fill(1), new Uint8Array(10).fill(2), new Uint8Array(5).fill(3)];
      const whole = new Uint8Array(await new Blob(files).arrayBuffer());
      const piece = { title: 'Three Pages', kind: Kind.PICTURES, fileSizes: files.map(({ length }) => length) };
      const create = () => piano.api.createPiece({ pieceId: A, piece });
      expect(await create()).toMatchObject({ state: State.UPLOADING, partSizeBytes: PART, uploadedParts: [] });
      expect((await put(piano, A, 1, whole.slice(PART))).status).toBe(200);
      expect(await create()).toMatchObject({ uploadedParts: [1], fileSizes: piece.fileSizes });
      expect(await shelf(piano)).toMatchObject([{ state: State.UPLOADING, uploadedParts: [1] }]);
      expect(await piano.refusal(piano.api.finishUpload({ name: `pieces/${A}` }))).toBe('PARTS_MISSING');
      expect((await piano.fetch(`/files/${A}`)).status).toBe(404);
      expect((await put(piano, A, 0, whole.slice(0, PART))).status).toBe(200);

      const done = await piano.api.finishUpload({ name: `pieces/${A}` });
      expect(done).toMatchObject({ state: State.READY, uploadedParts: [], notesRevision: 0 });
      expect(await piano.api.finishUpload({ name: `pieces/${A}` })).toEqual(done);
      expect(await create()).toEqual(done);

      const answer = await piano.fetch(`/files/${A}`);
      expect(Object.fromEntries(answer.headers)).toMatchObject({
        'content-type': 'application/octet-stream',
        'content-length': String(whole.length),
        'cache-control': 'no-store',
        etag: expect.stringMatching(/^"[0-9a-f]{64}"$/) as string,
      });
      expect(digest(new Uint8Array(await answer.arrayBuffer()))).toBe(digest(whole));
      const head = await piano.fetch(`/files/${A}`, { method: 'HEAD' });
      expect([head.status, head.headers.get('etag')]).toEqual([200, answer.headers.get('etag')]);
      expect((await piano.fetch(`/files/${A}`, { method: 'DELETE' })).status).toBe(405);
      expect((await piano.fetch(`/upload/${A}/0`)).status).toBe(405);

      await piano.backUp();
      expect((await piano.copied()).filter((key) => key.startsWith('evidence/')).sort()).toEqual([
        `evidence/scores/${A}/000`,
        `evidence/scores/${A}/001`,
      ]);
    }));

  it('are taken only as they were announced, and only from the owner’s page', () =>
    withPiano(async (piano) => {
      const reason = async (answer: Promise<Response>) => reasonOf(await (await answer).json());
      expect(await reason(put(piano, A, 0, 'four'))).toBe('NOT_FOUND');
      await piano.api.createPiece({ pieceId: A, piece: { title: 'A', kind: Kind.PDF, fileSizes: [4] } });
      expect(await reason(put(piano, A, 0, 'five!'))).toBe('BAD_REQUEST');
      expect(await reason(put(piano, A, 0, 'four', { 'x-part-sha256': digest('five') }))).toBe('BAD_REQUEST');
      expect(await reason(put(piano, A, 0, 'four', { 'x-part-sha256': 'none' }))).toBe('BAD_REQUEST');
      expect(await reason(put(piano, A, 1, 'four'))).toBe('WRONG_STATE');
      expect(await reason(put(piano, A, 0, 'four', { origin: 'https://elsewhere.example' }))).toBe('CSRF_FAILED');
      expect(await reason(put(piano, A, 0, 'four', { 'x-csrf-token': '' }))).toBe('CSRF_FAILED');
      expect(await piano.bucket('evidence/')).toEqual([]);
      expect((await put(piano, A, 0, 'four')).status).toBe(200);
      expect((await put(piano, A, 0, 'four')).status).toBe(200);
      await piano.api.finishUpload({ name: `pieces/${A}` });
      expect(await reason(put(piano, A, 0, 'four'))).toBe('WRONG_STATE');
    }));

  it('are refused when they are none, too many or too large, or others under a name that is taken', () =>
    withPiano(async (piano) => {
      const create = (kind: Kind, fileSizes: number[]) =>
        piano.refusal(piano.api.createPiece({ pieceId: A, piece: { title: 'A', kind, fileSizes } }));
      const whole = 256 * 1024 * 1024;
      expect(await create(Kind.PDF, [])).toBe('FILE_TOO_LARGE');
      expect(await create(Kind.PDF, [4, 4])).toBe('FILE_TOO_LARGE');
      expect(await create(Kind.PICTURES, [4, 0])).toBe('FILE_TOO_LARGE');
      expect(await create(Kind.PICTURES, [whole, 1])).toBe('FILE_TOO_LARGE');
      expect(
        await create(
          Kind.PICTURES,
          Array.from({ length: 401 }, () => 1),
        ),
      ).toBe('FILE_TOO_LARGE');
      expect(await create(Kind.UNSPECIFIED, [4])).toBe('BAD_REQUEST');
      await addPiece(piano, A, ['one', 'three']);
      expect(await create(Kind.PICTURES, [5, 3])).toBe('BAD_REQUEST');
      expect(await shelf(piano)).toHaveLength(1);
    }));
});

describe('a piece', () => {
  it('has the fields it was made with, and changes the ones an update names', () =>
    withPiano(async (piano) => {
      const place = { page: 2, x: 5000, y: -40 };
      const piece = { title: ' Etude ', kind: Kind.PDF, fileSizes: [4], beatsPerMinute: 88, place, skipRepeats: true };
      const made = await piano.api.createPiece({ pieceId: A, piece: { ...piece, openTime: timestampFromMs(1000) } });
      expect(made).toMatchObject({ title: 'Etude', beatsPerMinute: 88, beatsPerBar: 0, place, skipRepeats: true });
      const changed = await update(piano, A, ['composer', 'beats_per_minute'], { composer: 'Nobody', title: 'No' });
      expect(changed).toMatchObject({ title: 'Etude', composer: 'Nobody', beatsPerMinute: 0, place });
      const again = await update(piano, A, ['composer'], { composer: 'Nobody' });
      expect(again.updateTime).toEqual(changed.updateTime);
      const all = await update(piano, A, [], { ...piece, title: 'Other', beatsPerBar: 3, barNumberOffset: -1 });
      expect(all).toMatchObject({ title: 'Other', composer: '', beatsPerBar: 3, barNumberOffset: -1 });
      expect(all).toMatchObject({ beatsPerMinute: 88, place, openTime: made.openTime });
      expect(await shelf(piano)).toEqual([all]);
    }));

  it('keeps no field that is out of its bounds', () =>
    withPiano(async (piano) => {
      await addPiece(piano, A);
      const before = await shelf(piano);
      const wrong: [string, object][] = [
        ['title', { title: '  ' }],
        ['title', { title: 'a'.repeat(301) }],
        ['composer', { composer: 'a'.repeat(301) }],
        ['beats_per_minute', { beatsPerMinute: 19 }],
        ['beats_per_bar', { beatsPerBar: 17 }],
        ['bar_number_offset', { barNumberOffset: 1001 }],
        ['place', { place: { page: 0 } }],
        ['place', { place: { page: 1, x: 100_001 } }],
        ['state', { state: State.UPLOADING }],
      ];
      for (const [path, fields] of wrong)
        expect(await piano.refusal(update(piano, A, [path], fields)), path).toBe('BAD_REQUEST');
      expect(await piano.refusal(update(piano, 'no-such-piece', ['title'], { title: 'A' }))).toBe('NOT_FOUND');
      expect(await piano.refusal(update(piano, 'No-Such-Name', ['title'], { title: 'A' }))).toBe('NOT_FOUND');
      expect(await shelf(piano)).toEqual(before);
    }));

  it('stays where the device that had it open last left it', () =>
    withPiano(async (piano) => {
      const { updateTime } = await addPiece(piano, A);
      const now = Date.now();
      const open = (at: number, page: number) =>
        update(piano, A, ['place', 'open_time'], { place: { page }, openTime: timestampFromMs(at) });
      // After a restore this time says whose title is the newer one: a turned page must not move it.
      expect(await open(now - 5000, 3)).toMatchObject({ place: { page: 3 }, updateTime });
      const late = await open(now - 9000, 1);
      expect([late.place?.page, openedAt(late)]).toEqual([3, now - 5000]);
      const ahead = await open(now + 3_600_000, 1);
      expect([ahead.place?.page, openedAt(ahead)]).toEqual([3, now - 5000]);
      const newer = await open(now - 1000, 7);
      expect([newer.place?.page, openedAt(newer)]).toEqual([7, now - 1000]);
      expect(await update(piano, A, ['place'], {})).not.toHaveProperty('place');
    }));

  it('believes a clock that is a little ahead, and keeps the place without the time when it is far ahead', () =>
    withPiano(async (piano) => {
      const piece = { title: 'A', kind: Kind.PDF, fileSizes: [4], place: { page: 5 } };
      const make = (pieceId: string, openTime: number) =>
        piano.api.createPiece({ pieceId, piece: { ...piece, openTime: timestampFromMs(openTime) } });
      const soon = Date.now() + 60_000;
      const made = await make(A, soon);
      expect([made.place?.page, openedAt(made)]).toEqual([5, soon]);
      const fields = { place: { page: 6 }, openTime: timestampFromMs(soon + 1) };
      const moved = await update(piano, A, ['place', 'open_time'], fields);
      expect([moved.place?.page, openedAt(moved)]).toEqual([6, soon + 1]);
      const far = await make(B, soon + 3_600_000);
      expect([far.place?.page, openedAt(far)]).toEqual([5, null]);
    }));

  it('stands where it was opened last; the deleted ones come at the end', () =>
    withPiano(async (piano) => {
      for (const id of [A, B, C]) await addPiece(piano, id);
      const now = Date.now();
      await update(piano, A, ['open_time'], { openTime: timestampFromMs(now - 2000) });
      await update(piano, B, ['open_time'], { openTime: timestampFromMs(now - 1000) });
      expect(await names(piano)).toEqual([B, A, C]);
      await piano.api.deletePiece({ name: `pieces/${B}` });
      expect(await names(piano)).toEqual([A, C, B]);
      expect((await piano.status()).counters).toMatchObject({ pieces: 2 });
      expect(piano.logs.join('\n')).not.toContain('Minuet');
    }));
});

describe('a piece whose files never came whole', () => {
  it('goes 30 days after the last part, its parts later, and may be made again', () =>
    withPiano(async (piano) => {
      const files = [new Uint8Array(PART).fill(1), new Uint8Array(4).fill(2)];
      const piece = { title: 'A', kind: Kind.PICTURES, fileSizes: files.map(({ length }) => length) };
      const create = () => piano.api.createPiece({ pieceId: A, piece });
      await create();
      await addPiece(piano, B);
      await piano.pass(29);
      expect((await put(piano, A, 1, files[1] ?? '')).status).toBe(200);
      await piano.pass(29);
      expect(await create()).toMatchObject({ uploadedParts: [1] });
      await piano.pass(2);
      await until('the purge', async () => (await names(piano)).length === 1);
      expect(await names(piano)).toEqual([B]);
      expect(await piano.bucket(`evidence/scores/${A}/`)).toHaveLength(1);
      expect(await create()).toMatchObject({ state: State.UPLOADING, uploadedParts: [] });
    }));
});

describe('a deleted piece', () => {
  it('comes back within 30 days with everything on it; after them it is gone, its files later', () =>
    withPiano(async (piano) => {
      const name = `pieces/${A}`;
      await addPiece(piano, A);
      const device = 'device-of-tests';
      await piano.api.changeNotes({ name: `${name}/notes`, practiceCount: { device, barSeconds: [4] } });
      const gone = await piano.api.deletePiece({ name });
      expect(keptDays(gone)).toBe(30);
      expect(await piano.api.deletePiece({ name })).toEqual(gone);
      expect((await piano.fetch(`/files/${A}`)).status).toBe(404);

      const back = await piano.api.undeletePiece({ name });
      expect(back).not.toHaveProperty('deleteTime');
      expect(await piano.api.undeletePiece({ name })).toEqual(back);
      expect(await (await piano.fetch(`/files/${A}`)).text()).toBe('onetwo');
      expect((await piano.api.getNotes({ name: `${name}/notes` })).practiceCounts).toMatchObject([{ barSeconds: [4] }]);

      await piano.api.deletePiece({ name });
      await piano.pass(29);
      expect(await names(piano)).toEqual([A]);
      await piano.pass(2);
      await until('the purge', async () => (await names(piano)).length === 0);
      expect(await piano.refusal(piano.api.getNotes({ name: `${name}/notes` }))).toBe('NOT_FOUND');
      // The backups of the last 30 days still name its files.
      expect(await piano.bucket('evidence/')).toEqual([`evidence/scores/${A}/000`]);
      await piano.pass(36);
      await until('the files', async () => (await piano.bucket('evidence/')).length === 0);
    }));

  it('leaves its files to a new piece of the same name', () =>
    withPiano(async (piano) => {
      await addPiece(piano, A);
      await piano.api.deletePiece({ name: `pieces/${A}` });
      await piano.pass(31);
      await until('the purge', async () => (await names(piano)).length === 0);
      await addPiece(piano, A);
      await addPiece(piano, B);
      await piano.api.deletePiece({ name: `pieces/${B}` });
      await piano.pass(67);
      await until('the purge of the other', async () => (await names(piano)).length === 1);
      await piano.pass(36);
      await until('its files', async () => (await piano.bucket(`evidence/scores/${B}/`)).length === 0);
      expect(await (await piano.fetch(`/files/${A}`)).text()).toBe('onetwo');
    }));

  it('takes no more of its files, but what a device still has to say about it', () =>
    withPiano(async (piano) => {
      const name = `pieces/${A}`;
      await piano.api.createPiece({ pieceId: A, piece: { title: 'A', kind: Kind.PDF, fileSizes: [4] } });
      await piano.api.deletePiece({ name });
      expect((await put(piano, A, 0, 'four')).status).toBe(400);
      expect(await piano.refusal(piano.api.finishUpload({ name }))).toBe('WRONG_STATE');
      expect(await update(piano, A, ['title'], { title: 'Late' })).toMatchObject({ title: 'Late' });
      expect(await piano.api.changeNotes({ name: `${name}/notes` })).toMatchObject({ revision: 0 });
    }));
});
