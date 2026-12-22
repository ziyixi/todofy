/** Two readings of one page beside each other. Invented words only. */
import { CALLER_MODELS } from '@ziyixi/model-router-client';
import { PageBlock_Kind as Kind, PageReadingSchema } from '@ziyixi/proto/books/convert/v1/books_convert_service_pb';
import { create } from '@ziyixi/proto/protobuf';
import { describe, expect, it } from 'vitest';
import { APART, CHECKED_LETTERS, CLOSER_MODEL } from '../src/limits.ts';
import { apart, lettersOf } from '../src/readings.ts';

const page = (...blocks: [kind: Kind, text: string][]) =>
  lettersOf(create(PageReadingSchema, { blocks: blocks.map(([kind, text]) => ({ kind, text })) }));

const SAID = 'The lamp stood in the window of the tower, and nobody in the town could say who had lit it that night.';

describe('the letters of a page', () => {
  it('are those of its words, however they are marked, spelled and set apart', () => {
    expect(page([Kind.HEADING, 'One'], [Kind.TEXT, 'Let <i>x</i><sup>2</sup> = 4, if a < b.'])).toBe('oneletx24ifab');
    expect(page([Kind.HEADING, 'ONE'], [Kind.TEXT, 'Let x² = 4,\nif a < b.'])).toBe('oneletx24ifab');
  });

  it('leave out what two readers may tell in different ways', () => {
    const other = [Kind.RUNNING, Kind.TABLE, Kind.FORMULA, Kind.CODE, Kind.PICTURE] as const;
    expect(page(...other.map((kind): [Kind, string] => [kind, 'words']))).toBe('');
  });
});

describe('how far two readings are apart', () => {
  const letters = page([Kind.TEXT, SAID]);

  it('is nothing for the same words in another order of the pieces, or next to nothing', () => {
    expect(apart(letters, letters)).toBe(0);
    const [one, two] = [
      page([Kind.TEXT, 'A first piece.'], [Kind.NOTE, SAID]),
      page([Kind.NOTE, SAID], [Kind.TEXT, 'A first piece.']),
    ];
    expect(apart(one, two)).toBeLessThan(APART);
    expect(apart(letters, letters.replace('lit', 'let'))).toBeLessThan(APART);
  });

  it('shows words that were made up, left out or said twice', () => {
    expect(apart(letters, letters.replace('stoodinthewindow', 'hungoverthegates'))).toBeGreaterThan(APART);
    expect(apart(letters, letters.slice(20))).toBeGreaterThan(APART);
    expect(apart(letters, letters + letters.slice(-20))).toBeGreaterThan(APART);
    expect(apart(letters, '')).toBe(1);
  });

  it('is nothing between two texts too short to have a run', () => {
    expect(apart('ab', 'x')).toBe(0);
    expect(letters.length).toBeGreaterThan(CHECKED_LETTERS);
  });
});

it('may ask the better model', () => {
  expect(CALLER_MODELS.books.generate).toContain(CLOSER_MODEL);
});
