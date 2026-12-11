import { describe, expect, it } from 'vitest';
import { keyboardInset } from './phone';
import { PULL_ACT, pullOffset } from './usePullToRefresh';

describe('keyboardInset', () => {
  it('is the layout height the keyboard covers, never negative', () => {
    // An 844px layout viewport with a 336px keyboard, the page not scrolled.
    expect(keyboardInset(844, { height: 508, offsetTop: 0 })).toBe(336);
    // iOS scrolls the visual viewport to keep the field in view: the covered part shrinks by that offset.
    expect(keyboardInset(844, { height: 508, offsetTop: 40 })).toBe(296);
    expect(keyboardInset(844, { height: 844, offsetTop: 0 })).toBe(0);
    expect(keyboardInset(844, { height: 900, offsetTop: 0 })).toBe(0);
  });
});

describe('pullOffset', () => {
  it('follows the finger at half speed, from zero to a ceiling past the refresh point', () => {
    expect(pullOffset(-20)).toBe(0);
    expect(pullOffset(0)).toBe(0);
    expect(pullOffset(60)).toBe(30);
    expect(pullOffset(PULL_ACT * 2)).toBe(PULL_ACT);
    expect(pullOffset(1000)).toBeGreaterThan(PULL_ACT);
    expect(pullOffset(1000)).toBe(pullOffset(2000));
  });
});
