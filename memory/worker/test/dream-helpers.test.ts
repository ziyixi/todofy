/** Pure unit tests for Memory Dream helpers: polarity contradiction guard, quote merging, and ask keys. */
import { expect, it } from 'vitest';
import { askKey, isPolarityContradiction, mergeQuotes } from '../src/dream-helpers.ts';

it('detects Chinese and English polarity contradictions while allowing matching polarities', () => {
  expect(isPolarityContradiction('早上十点前不开会', '早上十点前可以开会')).toBe(true);
  expect(isPolarityContradiction('Prefer window seat', 'Never book window seat')).toBe(true);
  expect(isPolarityContradiction('Avoid dairy', 'Likes dairy')).toBe(true);
  expect(isPolarityContradiction('早上十点前不开会', '上午十点前不安排会议')).toBe(false);
  expect(isPolarityContradiction('客厅灯偏好暖光', '客厅使用暖色温灯泡')).toBe(false);
  expect(isPolarityContradiction('不仅喜欢喝茶也喝咖啡', '喜欢喝茶和咖啡')).toBe(false);
  // `别` inside 特别/别人/分别 must not be misread as negation.
  expect(isPolarityContradiction('特别喜欢冷光', '不喜欢冷光')).toBe(true);
  expect(isPolarityContradiction('特别喜欢暖光', '喜欢暖光')).toBe(false);
  expect(isPolarityContradiction('别在周末安排会议', '周末可以安排会议')).toBe(true);
});

it('merges quotes byte-for-byte without inventing words and rejects overflow', () => {
  expect(mergeQuotes('', '')).toBe('');
  expect(mergeQuotes('Warm light', '')).toBe('Warm light');
  expect(mergeQuotes('', '暖光')).toBe('暖光');
  expect(mergeQuotes('Warm light', 'Warm light')).toBe('Warm light');
  expect(mergeQuotes('Warm light only', 'Warm light')).toBe('Warm light only');
  expect(mergeQuotes('暖光', 'Warm light')).toBe('暖光 / Warm light');
  expect(() => mergeQuotes('a'.repeat(300), 'b'.repeat(300))).toThrow();
});

it('builds deterministic sorted ask keys', () => {
  expect(
    askKey([
      ['zoo', 2],
      ['alpha', 1],
    ]),
  ).toBe('alpha@r1+zoo@r2');
});
