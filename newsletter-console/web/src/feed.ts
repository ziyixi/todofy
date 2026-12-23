/**
 * 期刊 as a feed: the stories of every issue, newest first, from the list the engine answers a month at a time. Pure
 * functions; the page and its window (Issues.tsx, StoryDetail.tsx) only draw what they say.
 */
import { ink, type Colour } from '@ziyixi/ui-charts';
import type { RailGroup } from '@ziyixi/ui-charts/react';
import type { CSSProperties } from 'react';
import type { Edition, EditionReference, EditionSection } from '@ziyixi/proto/newsletter/ui/v1/edition_wire';
import { EDITION_DELIVERY, count, deliveryState, hostOf, idOf, sectionKind, shortDate, type Word } from './format.ts';
import { issuesHref } from './route.ts';

/** The subjects in the order the list names them; `test` is the test issues, not a subject. */
export const SUBJECTS = ['world', 'ai_ml', 'science', 'economy', 'technology', 'health', 'feature', 'context'] as const;
export const TESTS = 'test';

const COLOURS: Readonly<Record<string, Colour>> = {
  world: 1,
  ai_ml: 5,
  science: 2,
  economy: 3,
  technology: 7,
  health: 4,
  feature: 6,
};
/** A subject's colour: its picture, the dot beside its name and its charts. */
export const subjectColour = (kind: string | undefined): Colour => COLOURS[kind ?? ''] ?? 8;
/** The same for style.css, which reads it as --art. */
export const subjectStyle = (kind: string | undefined): CSSProperties =>
  ({ '--art': ink(subjectColour(kind)) }) as CSSProperties;

/** One story: its place in its issue, from 0, says which one it is. */
export interface Story {
  readonly edition: string;
  readonly index: number;
  readonly date: string;
  readonly section: EditionSection;
}

/** One issue of the feed and its stories. */
export interface FeedIssue {
  readonly edition: Edition;
  readonly stories: readonly Story[];
}

/** A story's short name in the address: its issue's ID and its place, from 1. */
export const storyId = (story: Story): string => `${idOf(story.edition)}.${story.index + 1}`;

export const storiesOf = (edition: Edition): Story[] =>
  (edition.sections ?? []).map((section, index) => ({
    edition: edition.name ?? '',
    index,
    date: edition.issue_date ?? '',
    section,
  }));

/**
 * One issue a date, the newest first: what the owner got that day. A correction stands for the issue it corrects; a
 * test stands only among the tests.
 */
export function feedIssues(editions: readonly Edition[], topic: string): FeedIssue[] {
  const tests = topic === TESTS;
  const seen = new Set<string>();
  const issues: FeedIssue[] = [];
  for (const edition of editions) {
    const date = edition.issue_date ?? '';
    if ((edition.kind === 'test') !== tests || (!tests && seen.has(date))) continue;
    seen.add(date);
    const stories = storiesOf(edition).filter(
      ({ section }) => tests || topic === '' || (section.kind ?? 'context') === topic,
    );
    if (stories.length > 0 || topic === '') issues.push({ edition, stories });
  }
  return issues;
}

const storyCount = (issues: readonly FeedIssue[]): number =>
  issues.reduce((sum, { stories }) => sum + stories.length, 0);

/** The list beside the feed: the subjects the loaded issues have, and the tests when there are any. */
export function feedRail(editions: readonly Edition[], month = ''): RailGroup[] {
  const item = (id: string, name: string, stories: number) => ({
    id,
    name,
    href: issuesHref({ topic: id, month }),
    text: count(stories),
  });
  const subjects = SUBJECTS.map((id) => ({ id, stories: storyCount(feedIssues(editions, id)) }))
    .filter(({ stories }) => stories > 0)
    .map(({ id, stories }) => item(id, sectionKind(id), stories));
  const tests = feedIssues(editions, TESTS);
  return [
    { name: '栏目', items: subjects },
    ...(tests.length > 0 ? [{ name: '没有发出的', items: [item(TESTS, '测试期', storyCount(tests))] }] : []),
  ];
}

/** 2026-12-21T08:00:00Z and 2026-12-21 as 12/21; the source's own words when they are no date. */
export function publishedDay(reference: EditionReference | undefined): string {
  const text = reference?.publication_date ?? '';
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? shortDate(text.slice(0, 10)) : text;
}

/** Where a story comes from and when: `example.org 等 3 处`, `12/21`. */
export function originWords(section: EditionSection): { source: string; date: string } {
  const lead = section.lead_reference;
  const source = hostOf(lead?.url) ?? lead?.title ?? '没有列出来源';
  const more = section.reference_count ?? 0;
  return { source: more > 1 ? `${source} 等 ${more} 处` : source, date: publishedDay(lead) };
}

export const openingOf = (section: EditionSection): string => section.paragraphs?.[0]?.text ?? '';

/** What a day's heading adds when its issue did not simply go out; nothing for one that did. */
export function issueTrouble(edition: Edition): Word | null {
  if (edition.kind === 'test') return null;
  if (edition.delivery?.state !== 'provider_accepted') return deliveryState(edition.delivery?.state, EDITION_DELIVERY);
  return null;
}

/** The stories before and after one, in the order the feed shows them. */
export function neighbours(stories: readonly Story[], id: string): { before?: Story; after?: Story } {
  const at = stories.findIndex((story) => storyId(story) === id);
  if (at < 0) return {};
  const [before, after] = [stories[at - 1], stories[at + 1]];
  return { ...(before ? { before } : {}), ...(after ? { after } : {}) };
}
