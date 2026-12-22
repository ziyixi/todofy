import { expect, it } from 'vitest';
import { scoreOf, type Score } from '../score.ts';
import { pageOf } from '../test/pieces.ts';
import { leftOut, lengthOf, named, placeOf } from './names.ts';

/** Nine bars on two pages, numbered from 1. */
const one = scoreOf([pageOf([0.2, 0.6]), pageOf([0.2])]);
/** The same bars as two pieces: one of four bars and one of five, each numbered from 1. */
const two: Score = { ...one, counted: [0, 1, 2, 3, 0, 1, 2, 3, 4], begins: [0, 4] };
const piece = { first: 1 };

it('names bars by their numbers', () => {
  expect(named(one, piece, 2)).toBe('第 3 小节');
  expect(named(one, { first: 0 }, 2, 5)).toBe('第 2–5 小节');
  expect(placeOf(one, piece, [6, 7, 8])).toBe('第 7–9 小节，共 9 小节');
  expect(lengthOf(one, { first: 0 })).toBe('8 小节');
  // An upbeat is bar 0, and nothing begins again behind it.
  const upbeat = { ...one, counted: [-1, 0, 1, 2, 3, 4, 5, 6, 7] };
  expect(placeOf(upbeat, piece, [0, 1, 2])).toBe('第 0–2 小节，共 8 小节');
});

it('says the page too where the numbers begin again, and which piece on it where it shows two', () => {
  expect(named(two, piece, 1)).toBe('第 1 页第 1 首第 2 小节');
  expect(named(two, piece, 4, 5)).toBe('第 1 页第 2 首第 1–2 小节');
  expect(named(two, piece, 6, 8)).toBe('第 2 页第 3–5 小节');
  expect(named(two, piece, 4, 7)).toBe('第 1–2 页第 1–4 小节');
  // Another piece begins in between, also where the last number is not lower than the first.
  expect(named(two, piece, 3, 6)).toBe('第 1 页第 1 首第 4 小节到下一首第 3 小节');
  expect(named(two, piece, 1, 5)).toBe('第 1 页第 1 首第 2 小节到下一首第 2 小节');
  const three = { ...two, counted: [0, 1, 2, 3, 0, 1, 2, 0, 1], begins: [0, 4, 7] };
  expect(named(three, piece, 1, 8)).toBe('第 1 页第 1 首第 2 小节到第 2 页第 2 首第 2 小节');
  // What stands on the screen is seen there: the page is enough.
  expect(placeOf(two, piece, [6, 7, 8])).toBe('第 2 页第 3–5 小节，共 2 页');
  expect(placeOf(two, piece, [3, 4, 5])).toBe('第 1 页第 4 小节到下一首第 2 小节，共 2 页');
  expect(lengthOf(two, piece)).toBe('9 小节');
});

it('counts a score nobody could read in pages and halves', () => {
  const blind = scoreOf([pageOf([]), pageOf([])]);
  expect(placeOf(blind, piece, [2])).toBe('第 3 半页，共 4 半页');
  expect(named(blind, piece, 2)).toBe('第 3 半页');
  expect(lengthOf(blind, piece)).toBe('2 页');
  expect(leftOut(blind, { kind: 'pictures' })).toBe('');
});

it('says which pages show no staves, but for the cover of a PDF and what stands behind its music', () => {
  const pages = [[], [0.2], [], [0.2], []].map(pageOf);
  expect(leftOut(scoreOf(pages), { kind: 'pdf' })).toBe('第 3 页没认出谱');
  expect(leftOut(scoreOf(pages), { kind: 'pictures' })).toBe('第 1、3、5 页没认出谱');
  expect(leftOut(scoreOf([...pages, pageOf([])]), { kind: 'pictures' })).toBe('4 页没认出谱');
  expect(leftOut(one, { kind: 'pictures' })).toBe('');
});
