import { ChangeNotesRequestSchema } from '@ziyixi/proto/piano/ui/v1/piano_ui_service_pb';
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { describe, expect, it } from 'vitest';
import { before, timeOf } from '../src/checks.ts';
import { changeOf, grown } from '../src/notes.ts';

const NOW = Date.parse('2026-12-22T12:00:00Z');

describe('the time a device says', () => {
  it('may be a little ahead of the server’s clock; further ahead it is none', () => {
    const minutes = (ahead: number) => timeOf(timestampFromMs(NOW + ahead * 60_000), NOW);
    expect([minutes(-9000), minutes(5)]).toEqual([NOW - 9000 * 60_000, NOW + 5 * 60_000]);
    expect([minutes(5.001), timeOf(undefined, NOW)]).toEqual([null, null]);
  });

  it('is after none at all', () => {
    expect([before(null, 0), before(0, null), before(null, null), before(1, 1)]).toEqual([true, false, false, false]);
  });
});

describe('the seconds of the bars', () => {
  it('only grow, and end with the last bar that was practised', () => {
    expect(grown([5, 0, 7], [6, 0, 2, 0, 1, 0, 0])).toEqual([6, 0, 7, 0, 1]);
    expect(grown([5, 0, 7], [])).toEqual([5, 0, 7]);
    expect(grown([], [0, 0])).toEqual([]);
  });
});

describe('a change of the notes', () => {
  it('is nothing for an empty request', () => {
    expect(changeOf(create(ChangeNotesRequestSchema), NOW)).toEqual({
      passages: [],
      gonePassages: [],
      strokes: [],
      goneStrokes: [],
      count: null,
    });
  });

  it('takes at most as many names as there can be', () => {
    const removedStrokeIds = Array.from({ length: 5001 }, () => 'stroke-10');
    expect(() => changeOf(create(ChangeNotesRequestSchema, { removedStrokeIds }), NOW)).toThrow('removed_stroke_ids');
    const removedPassageIds = Array.from({ length: 201 }, () => 'passage-1');
    expect(() => changeOf(create(ChangeNotesRequestSchema, { removedPassageIds }), NOW)).toThrow('removed_passage_ids');
  });
});
