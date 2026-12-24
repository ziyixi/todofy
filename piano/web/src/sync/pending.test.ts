import { describe, expect, it } from 'vitest';
import { practised } from '../piece.ts';
import { pieceOf, strokeOf } from '../test/pieces.ts';
import { changed, isPending, nothingPending, owed, settled } from './pending.ts';

const none = nothingPending('piece-01');
const blank = pieceOf('piece-01');
const [one, two] = [strokeOf('stroke-0001'), strokeOf('stroke-0002')];

describe('changed', () => {
  it('names the fields, lines and days that changed, and nothing else', () => {
    const after = practised({ ...blank, title: 'Other', strokes: [one] }, [0], 10, Date.parse('2026-12-20T20:00:00Z'));
    expect(changed(none, blank, after)).toEqual({
      ...none,
      fields: ['title'],
      strokes: ['stroke-0001'],
      days: ['2026-12-20'],
    });
    expect(changed(none, blank, { ...blank, parts: 3, cover: 'x' })).toEqual(none);
  });

  it('takes a line back that was undone, and brings one again that was rubbed out', () => {
    const written = { ...blank, strokes: [one, two] };
    const rubbed = changed(none, written, { ...blank, strokes: [two] });
    expect(rubbed).toMatchObject({ strokes: [], strokesGone: ['stroke-0001'] });
    expect(changed(rubbed, { ...blank, strokes: [two] }, written)).toMatchObject({
      strokes: ['stroke-0001'],
      strokesGone: [],
    });
  });

  it('sends the place again when only the time it was open changed', () => {
    expect(changed(none, blank, { ...blank, opened: 9 }).fields).toEqual(['place']);
  });
});

describe('settled', () => {
  it('crosses off what arrived and keeps what changed on the way', () => {
    const sent = { ...none, fields: ['title', 'bpm'] as const, strokes: ['stroke-0001'] };
    const now = { ...blank, bpm: 90 };
    const left = settled({ ...sent, strokesGone: ['stroke-0001'], strokes: [] }, now, sent, blank);
    expect(left).toMatchObject({ fields: ['bpm'], strokes: [], strokesGone: ['stroke-0001'] });
    expect(isPending(settled(sent, blank, sent, blank))).toBe(false);
  });
});

describe('owed', () => {
  const piece = { ...blank, strokes: [one, two], mine: { bars: [1], days: { '2026-12-20': 1 } } };

  it('is all of a piece for a server that lost it, and only the notes where it has the later fields', () => {
    const notes = { strokes: ['stroke-0001', 'stroke-0002'], days: ['2026-12-20'] };
    expect(owed(none, piece, 'piece')).toMatchObject({ create: true, bin: null, ...notes });
    expect(owed(none, piece, 'notes')).toMatchObject({ create: false, bin: null, fields: [], ...notes });
    // Where it was open last goes back too: the shelf takes it only when it was open there later than it knows.
    expect(owed(none, { ...piece, place: { page: 2, x: 0, y: 0 } }, 'notes').fields).toEqual(['place']);
  });

  it('says whether the piece is in the bin when this device heard of it last, and what was taken away here', () => {
    const rubbed = { ...none, strokesGone: ['stroke-0003'] };
    expect(owed(rubbed, piece, 'fields')).toMatchObject({ bin: 'out', strokesGone: ['stroke-0003'] });
    expect(owed(none, { ...piece, gone: 9 }, 'fields').bin).toBe('in');
  });
});
