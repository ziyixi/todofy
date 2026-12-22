import { describe, expect, it } from 'vitest';
import { openToday, routeOf, todayHref } from './route.ts';

describe("the first screen's window in the address", () => {
  it('reads what is open, and nothing it does not know', () => {
    expect(routeOf('#/?open=feeds')).toEqual({ page: 'overview', open: { kind: 'feeds', id: '' } });
    expect(routeOf('#/?open=day-2026-10-28')).toEqual({ page: 'overview', open: { kind: 'day', id: '2026-10-28' } });
    expect(routeOf('#/?open=node-story_plan')).toEqual({ page: 'overview', open: { kind: 'node', id: 'story_plan' } });
    expect(routeOf('#/?open=somewhere')).toEqual({ page: 'overview' });
    expect(routeOf('#/?open=day-<b>')).toEqual({ page: 'overview' });
  });

  it('writes the address it reads', () => {
    for (const open of [{ kind: 'direction', id: '03-world' } as const, { kind: 'review', id: '' } as const]) {
      expect(routeOf(todayHref(open))).toEqual({ page: 'overview', open });
    }
    expect(todayHref()).toBe('#/');
  });

  it('adds one step to the history for the window, however much is opened inside it', () => {
    window.location.hash = '#/';
    const before = window.history.length;
    openToday({ kind: 'feeds', id: '' });
    expect(window.location.hash).toBe('#/?open=feeds');
    openToday({ kind: 'direction', id: '03-world' });
    openToday({ kind: 'day', id: '2026-10-28' });
    expect(window.location.hash).toBe('#/?open=day-2026-10-28');
    openToday();
    expect(window.location.hash).toBe('#/');
    expect(window.history.length).toBe(before + 1);
  });
});
