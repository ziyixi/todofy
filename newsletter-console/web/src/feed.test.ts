import { describe, expect, it } from 'vitest';
import type { Edition } from '@ziyixi/proto/newsletter/ui/v1/edition_wire';
import {
  feedIssues,
  feedRail,
  issueTrouble,
  neighbours,
  originWords,
  storiesOf,
  storyId,
  subjectColour,
  TESTS,
} from './feed.ts';

const issue = (id: string, date: string, kind: NonNullable<Edition['kind']>, ...sections: string[]): Edition => ({
  name: `editions/${id}`,
  issue_date: date,
  kind,
  delivery: { state: 'provider_accepted' },
  sections: sections.map((section, index) => ({ kind: section, heading: `${id}-${index + 1}` })),
});

const EDITIONS = [
  issue('t', '2026-10-29', 'test', 'world'),
  issue('d29', '2026-10-29', 'daily', 'world', 'ai_ml'),
  issue('c27', '2026-10-27', 'correction', 'ai_ml', 'ai_ml'),
  issue('d27', '2026-10-27', 'daily', 'ai_ml'),
];

const ids = (topic: string) => feedIssues(EDITIONS, topic).map(({ stories }) => stories.map(storyId));

describe('the feed of stories', () => {
  it('takes one issue a day: a correction for the one it corrects, and no test among them', () => {
    expect(ids('')).toEqual([
      ['d29.1', 'd29.2'],
      ['c27.1', 'c27.2'],
    ]);
    expect(ids(TESTS)).toEqual([['t.1']]);
  });

  it('keeps the stories of one subject, and the place each has in its issue', () => {
    expect(ids('ai_ml')).toEqual([['d29.2'], ['c27.1', 'c27.2']]);
    expect(ids('health')).toEqual([]);
  });

  it('keeps a day whose issue has no text left, but only among all of them', () => {
    const empty = [issue('d28', '2026-10-28', 'daily')];
    expect(feedIssues(empty, '')).toHaveLength(1);
    expect(feedIssues(empty, 'world')).toEqual([]);
  });

  it('lists only the subjects there are, with how many stories each has, and the tests apart', () => {
    expect(feedRail(EDITIONS).map(({ items }) => items.map(({ id, text }) => [id, text]))).toEqual([
      [
        ['world', '1'],
        ['ai_ml', '3'],
      ],
      [[TESTS, '1']],
    ]);
    expect(feedRail(EDITIONS.slice(1))).toHaveLength(1);
    expect(feedRail(EDITIONS, '2026-09')[0]?.items[0]?.href).toBe('#/issues?topic=world&month=2026-09');
  });

  it("finds a story's neighbours over the days, and none for one it does not hold", () => {
    const stories = EDITIONS.slice(1, 3).flatMap(storiesOf);
    const { before, after } = neighbours(stories, 'c27.1');
    expect([before && storyId(before), after && storyId(after)]).toEqual(['d29.2', 'c27.2']);
    expect(neighbours(stories, 'd29.1').before).toBeUndefined();
    expect(neighbours(stories, 'gone.1')).toEqual({});
  });
});

describe('what a card says', () => {
  it('names the first source, how many more there are, and its day', () => {
    const lead = { url: 'https://www.example.org/a', publication_date: '2026-12-21T08:00:00Z' };
    expect(originWords({ lead_reference: lead, reference_count: 3 })).toEqual({
      source: 'www.example.org 等 3 处',
      date: '12/21',
    });
    expect(originWords({ lead_reference: { title: '合成报告', publication_date: 'Fall 2026' } })).toEqual({
      source: '合成报告',
      date: 'Fall 2026',
    });
    expect(originWords({})).toEqual({ source: '没有列出来源', date: '' });
  });

  it('says when an issue did not simply go out, but not of a test', () => {
    const [test, daily] = EDITIONS;
    expect(issueTrouble(daily!)).toBeNull();
    expect(issueTrouble({ ...daily, delivery: { state: 'unknown' } })).not.toBeNull();
    // An issue without a delivery state is not one that went out.
    expect(issueTrouble({ ...daily, delivery: {} })).toEqual({ label: '状态未记录', tone: 'warn' });
    expect(issueTrouble({ ...test, delivery: { state: 'not_requested' } })).toBeNull();
  });

  it('gives every subject its own colour, and an unknown one a colour too', () => {
    const colours = ['world', 'ai_ml', 'science', 'economy', 'technology', 'health', 'feature'].map(subjectColour);
    expect(new Set(colours).size).toBe(7);
    expect(colours).not.toContain(subjectColour('brand_new'));
  });
});
