/** The notes of a piece in workerd, as two devices change them. Invented notes only. */
import { Stroke_Color as Color } from '@ziyixi/proto/piano/ui/v1/notes_pb';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { describe, expect, it } from 'vitest';
import { addPiece, withPiano, type Piano } from './harness.ts';

const A = 'piece-of-tests-a';
const name = `pieces/${A}/notes`;
const [IPAD, LAPTOP] = ['device-ipad', 'device-laptop'];

type Change = Omit<Parameters<Piano['api']['changeNotes']>[0], 'name' | '$typeName'>;

const passage = (passageId: string, beatsPerMinute = 60) => ({
  passageId,
  startSpot: { page: 1, x: 100, y: 200 },
  endSpot: { page: 1, x: 900, y: 200 },
  beatsPerMinute,
});
const stroke = (strokeId: string, coordinates = [1, 2, 3, 4]) => ({
  strokeId,
  page: 1,
  systemY: 1200,
  color: Color.RED,
  width: 30,
  coordinates,
});
const ids = (count: number, first = 0) =>
  Array.from({ length: count }, (_, i) => `number-${String(first + i).padStart(6, '0')}`);

/** A piece with nothing on it, and its two calls. */
const withNotes = (test: (change: (what: Change) => Promise<number[]>, piano: Piano) => Promise<void>): Promise<void> =>
  withPiano(async (piano) => {
    await addPiece(piano, A);
    const change = async (what: Change) => {
      const { previousRevision, revision } = await piano.api.changeNotes({ name, ...what });
      return [previousRevision, revision];
    };
    await test(change, piano);
  });
const read = (piano: Piano) => piano.api.getNotes({ name });

describe('the notes', () => {
  it('take what two devices changed, and nothing twice', () =>
    withNotes(async (change, piano) => {
      expect(await read(piano)).toMatchObject({ name, passages: [], strokes: [], practiceCounts: [], revision: 0 });
      const mine = {
        passages: [passage('passage-1')],
        strokes: [stroke('stroke-10'), stroke('stroke-11', [-5, 70_000])],
      };
      expect(await change(mine)).toEqual([0, 1]);
      expect(await change(mine)).toEqual([1, 1]);
      const others = {
        passages: [passage('passage-2')],
        strokes: [stroke('stroke-20')],
        removedStrokeIds: ['stroke-10'],
      };
      expect(await change(others)).toEqual([1, 2]);
      expect(await change({ ...others, strokes: [] })).toEqual([2, 2]);
      const slower = { ...passage('passage-1', 48), roundCount: 3, practiceTime: timestampFromMs(5000) };
      expect(await change({ passages: [slower] })).toEqual([2, 3]);

      const notes = await read(piano);
      expect(notes).toMatchObject({ revision: 3, passages: [slower, passage('passage-2')] });
      expect(notes.strokes).toMatchObject([stroke('stroke-11', [-5, 70_000]), stroke('stroke-20')]);
      expect((await piano.api.getShelf({ name: 'shelf' })).pieces).toMatchObject([{ notesRevision: 3 }]);
      expect(await change({ removedPassageIds: ['passage-1', 'passage-1', 'never-there'] })).toEqual([3, 4]);
      expect((await read(piano)).passages).toMatchObject([passage('passage-2')]);
    }));

  it('keep a passage as the device left it that practised it last, whatever comes again or late', () =>
    withNotes(async (change, piano) => {
      const at = Date.now() - 100_000;
      const practised = (beatsPerMinute: number, roundCount: number, ms: number) => ({
        ...passage('passage-1', beatsPerMinute),
        roundCount,
        practiceTime: timestampFromMs(ms),
      });
      const [ipad, laptop] = [practised(72, 8, at), practised(100, 20, at + 1000)];
      expect(await change({ passages: [ipad] })).toEqual([0, 1]);
      expect(await change({ passages: [laptop] })).toEqual([1, 2]);
      // The iPad never heard the first answer.
      expect(await change({ passages: [ipad] })).toEqual([2, 2]);
      expect((await read(piano)).passages).toMatchObject([laptop]);
      // It played on without a network, before the laptop did: its rounds count, not its speed.
      expect(await change({ passages: [practised(76, 23, at + 500)] })).toEqual([2, 3]);
      expect((await read(piano)).passages).toMatchObject([{ ...laptop, roundCount: 23 }]);
      // Its speed or its ends change without another round, also when nobody ever practised it.
      expect(await change({ passages: [practised(104, 20, at + 1000)] })).toEqual([3, 4]);
      expect((await read(piano)).passages).toMatchObject([{ beatsPerMinute: 104, roundCount: 23 }]);
      await change({ passages: [passage('passage-2', 60)] });
      expect(await change({ passages: [passage('passage-2', 50)] })).toEqual([5, 6]);
      // A clock that is an hour ahead would keep every other device from changing it for an hour.
      expect(await change({ passages: [practised(200, 1, Date.now() + 3_600_000)] })).toEqual([6, 6]);
    }));

  it('keep the larger number of each day and bar of a device, whatever comes again or late', () =>
    withNotes(async (change, piano) => {
      const count = (device: string, day: string, practiceSeconds: number, barSeconds: number[]) =>
        change({ practiceCount: { device, days: [{ day, practiceSeconds }], barSeconds } });
      expect(await count(IPAD, '2026-12-20', 300, [10, 20, 30, 0])).toEqual([0, 1]);
      expect(await count(IPAD, '2026-12-20', 300, [10, 20, 30])).toEqual([1, 1]);
      expect(await count(IPAD, '2026-12-20', 100, [5, 25])).toEqual([1, 2]);
      expect(await count(IPAD, '2026-12-19', 60, [])).toEqual([2, 3]);
      expect(await count(LAPTOP, '2026-12-20', 40, [1])).toEqual([3, 4]);
      expect(await count(LAPTOP, '2026-12-20', 0, [0, 0])).toEqual([4, 4]);
      const days = [
        { day: '2026-12-19', practiceSeconds: 60 },
        { day: '2026-12-20', practiceSeconds: 300 },
      ];
      expect((await read(piano)).practiceCounts).toMatchObject([
        { device: IPAD, days, barSeconds: [10, 25, 30] },
        { device: LAPTOP, days: [{ day: '2026-12-20', practiceSeconds: 40 }], barSeconds: [1] },
      ]);
    }));

  it('refuse a change whole when a part of it is wrong', () =>
    withNotes(async (change, piano) => {
      const practiceCount = { device: IPAD, days: [{ day: '2026-12-20', practiceSeconds: 5 }] };
      const wrong: Change[] = [
        { strokes: [stroke('stroke-20', [1, 2, 3])] },
        { strokes: [stroke('stroke-20', [])] },
        {
          strokes: [
            stroke(
              'stroke-20',
              Array.from({ length: 4002 }, () => 1),
            ),
          ],
        },
        { strokes: [stroke('stroke-20', [1, 100_001])] },
        { strokes: [{ ...stroke('stroke-20'), page: 0 }] },
        { strokes: [{ ...stroke('stroke-20'), systemY: 100_001 }] },
        { strokes: [{ ...stroke('stroke-20'), width: 501 }] },
        { strokes: [{ ...stroke('stroke-20'), color: Color.UNSPECIFIED }] },
        { strokes: [stroke('Stroke 20')] },
        { strokes: ids(501).map((id) => stroke(id)) },
        { passages: [passage('passage-1', 301)] },
        { passages: [{ passageId: 'passage-1', beatsPerMinute: 60 }] },
        { removedPassageIds: ['short'] },
        { practiceCount: { ...practiceCount, device: '' } },
        { practiceCount: { ...practiceCount, days: [{ day: '2026-02-30', practiceSeconds: 5 }] } },
        { practiceCount: { ...practiceCount, days: [{ day: '2026-12-20', practiceSeconds: 86_401 }] } },
        { practiceCount: { ...practiceCount, barSeconds: [-1] } },
        { practiceCount: { ...practiceCount, barSeconds: Array.from({ length: 20_001 }, () => 1) } },
      ];
      for (const [i, one] of wrong.entries()) {
        const whole = { strokes: [stroke('stroke-10')], ...one };
        expect(await piano.refusal(change(whole)), `change ${String(i)}`).toBe('BAD_REQUEST');
      }
      expect(await read(piano)).toMatchObject({ strokes: [], passages: [], practiceCounts: [], revision: 0 });
    }));

  it('are full at their limits, and then leave everything as it was', () =>
    withNotes(async (change, piano) => {
      const lines = (count: number, first: number) => ({ strokes: ids(count, first).map((id) => stroke(id)) });
      for (let first = 0; first < 5000; first += 500) await change(lines(500, first));
      expect(await piano.refusal(change({ ...lines(1, 5000), passages: [passage('passage-1')] }))).toBe('NOTES_FULL');
      expect(await change({ ...lines(1, 5000), removedStrokeIds: ids(1) })).toEqual([10, 11]);

      expect(await change({ passages: ids(200).map((id) => passage(id)) })).toEqual([11, 12]);
      expect(await piano.refusal(change({ passages: [passage('passage-1')] }))).toBe('NOTES_FULL');

      const played = (device: string) => change({ practiceCount: { device, barSeconds: [1] } });
      for (const device of ids(50)) await played(device);
      const removedStrokeIds = ids(1, 1);
      const practiceCount = { device: IPAD, barSeconds: [1] };
      expect(await piano.refusal(change({ removedStrokeIds, practiceCount }))).toBe('COUNTS_FULL');
      const notes = await read(piano);
      expect([notes.strokes.length, notes.passages.length, notes.practiceCounts.length]).toEqual([5000, 200, 50]);
      // One device too many keeps its time to itself; the rest of what it did is taken.
      expect(await change({ removedStrokeIds })).toEqual([62, 63]);
    }));

  it('hold the longest lines, up to half a million points in all', () =>
    withNotes(async (change, piano) => {
      const long = Array.from({ length: 4000 }, (_, i) => 90_000 + i);
      const seconds = Array.from({ length: 20_000 }, (_, i) => 1_000_000 + i);
      await change({ practiceCount: { device: IPAD, barSeconds: seconds } });
      // 40 lines of 2000 points are just below the largest request.
      const some = (first: number, count = 40) => ({ strokes: ids(count, first).map((id) => stroke(id, long)) });
      for (let first = 0; first < 240; first += 40) await change(some(first));
      expect(await piano.refusal(change(some(240)))).toBe('NOTES_FULL');
      await change(some(240, 10));
      const { strokes, practiceCounts } = await read(piano);
      expect([strokes.length, strokes[249]?.coordinates]).toEqual([250, long]);
      expect(practiceCounts[0]?.barSeconds).toEqual(seconds);
      const send = (space: number) =>
        piano.fetch(`/api/v1/${name}:change`, { method: 'POST', body: '{}' + ' '.repeat(space) });
      expect([(await send(1024 * 1024 - 2)).status, (await send(1024 * 1024 - 1)).status]).toEqual([200, 400]);
    }));
});
