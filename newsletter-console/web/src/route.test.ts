import { describe, expect, it } from 'vitest';
import {
  issueHref,
  issuesHref,
  modelsHref,
  openToday,
  openWindow,
  readTime,
  routeOf,
  runHref,
  runsHref,
  sourcesHref,
  todayHref,
} from './route.ts';

const RUN = '00000000-0000-4000-8000-000000002800';

describe('a page in the address', () => {
  it('reads the hash as a page of the console, never anything else', () => {
    for (const hash of ['', '#/', '#/somewhere', '#/constructor']) expect(routeOf(hash)).toEqual({ page: 'overview' });
    expect(routeOf(`#/runs/${RUN}`)).toEqual({ page: 'run', id: RUN, part: 'leads' });
    expect(routeOf(`#/runs/${RUN}?part=calls`)).toEqual({ page: 'run', id: RUN, part: 'calls' });
    expect(routeOf(`#/runs/${RUN}?part=x`)).toEqual({ page: 'run', id: RUN, part: 'leads' });
    expect(routeOf('#/runs/a%2Fb')).toEqual({ page: 'runs' });
    expect(routeOf('#/issues/abc-1')).toEqual({ page: 'issue', id: 'abc-1', view: 'read' });
    expect(routeOf('#/issues/abc-1?view=mail')).toEqual({ page: 'issue', id: 'abc-1', view: 'mail' });
    expect(routeOf('#/issues/abc-1?view=html')).toEqual({ page: 'issue', id: 'abc-1', view: 'read' });
    expect(routeOf('#/issues/a%2Fb')).toEqual({ page: 'issues' });
    expect(routeOf('#/backup?open=2026-10-27')).toEqual({ page: 'backup', day: '2026-10-27' });
    expect(routeOf('#/backup?open=<b>')).toEqual({ page: 'backup' });
  });

  it('passes on only a query value of the form its page reads', () => {
    expect(routeOf('#/issues?topic=ai_ml&month=2026-09&open=abc-1.2')).toEqual({
      page: 'issues',
      topic: 'ai_ml',
      month: '2026-09',
      open: 'abc-1.2',
    });
    expect(routeOf('#/issues?topic=a/b&month=2026-9&open=<b>')).toEqual({ page: 'issues' });
    for (const time of ['all', '7d', '24h', '2026-10-01_2026-10-07', '2026-10-01T06_2026-10-01T18']) {
      expect(routeOf(`#/runs?time=${time}`)).toEqual({ page: 'runs', time });
      expect(routeOf(`#/models?time=${time}`)).toEqual({ page: 'models', time });
    }
    for (const time of ['7', 'week', '2026-10-01', '../x'])
      expect(routeOf(`#/runs?time=${time}`)).toEqual({ page: 'runs' });
    expect(routeOf('#/sources?show=01-ai-ml&open=feed.example')).toEqual({
      page: 'sources',
      show: '01-ai-ml',
      open: 'feed.example',
    });
  });

  it('writes the address it reads, without what is usual', () => {
    expect([issuesHref(), runsHref(), modelsHref(), sourcesHref()]).toEqual([
      '#/issues',
      '#/runs',
      '#/models',
      '#/sources',
    ]);
    expect(runHref(`runs/${RUN}`)).toBe(`#/runs/${RUN}`);
    expect(routeOf(runHref(`runs/${RUN}`, 'must'))).toEqual({ page: 'run', id: RUN, part: 'must' });
    expect(routeOf(issueHref('editions/abc-1', 'text'))).toEqual({ page: 'issue', id: 'abc-1', view: 'text' });
    const place = { topic: 'world', month: '2026-10', open: 'abc-1.1' };
    expect(routeOf(issuesHref(place))).toEqual({ page: 'issues', ...place });
  });

  it('goes back past the stretches that were tried, and closes a window with one step', () => {
    window.location.hash = '#/runs';
    const before = window.history.length;
    readTime(runsHref({ time: '7d' }));
    readTime(runsHref({ time: 'all' }));
    expect(window.history.length).toBe(before);
    openWindow(runsHref({ time: 'all', open: RUN }));
    openWindow(runsHref({ time: 'all' }));
    expect(window.location.hash).toBe('#/runs?time=all');
    expect(window.history.length).toBe(before + 1);
  });
});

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
