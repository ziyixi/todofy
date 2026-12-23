/**
 * 期刊: the stories of every issue as cards, a day at a time, the newest first, with the subjects beside them. A card
 * opens its story in one window; the address holds the subject, the month the feed starts from and the open story.
 */
import { useInfiniteQuery } from '@tanstack/react-query';
import { Rail } from '@ziyixi/ui-charts/react';
import { Button } from '@ziyixi/ui-kit';
import { useEffect, useMemo, useState } from 'react';
import type { Edition } from '@ziyixi/proto/newsletter/ui/v1/edition_wire';
import { editionsQuery } from './api.ts';
import { Art } from './Art.tsx';
import {
  feedIssues,
  feedRail,
  issueTrouble,
  neighbours,
  openingOf,
  originWords,
  storyId,
  subjectStyle,
  TESTS,
  type FeedIssue,
  type Story,
} from './feed.ts';
import { editionKind, issueDate, month, sectionKind } from './format.ts';
import { Mark } from './Mark.tsx';
import { issueHref, issuesHref, openWindow, type FeedPlace } from './route.ts';
import { drawable, SmallChart } from './StoryChart.tsx';
import { StoryWindow } from './StoryDetail.tsx';

/** How many days the page draws at first and with every 「再看几天」, and how many cards of one subject. */
const DAYS = 5;
const CARDS = 24;

function StoryCard({ story, href, lead, dated }: { story: Story; href: string; lead: boolean; dated: boolean }) {
  const { section } = story;
  const { source, date } = originWords(section);
  const charted = drawable(section.chart);
  const names = ['story-card', lead && 'lead', charted && 'charted'].filter(Boolean).join(' ');
  return (
    <li className={names} style={subjectStyle(section.kind)}>
      <a href={href}>
        <span className="story-picture">
          {drawable(section.chart) ? (
            <SmallChart chart={section.chart} />
          ) : (
            <Art kind={section.kind} seed={section.heading ?? ''} />
          )}
        </span>
        <span className="story-body">
          <span className="story-heading">{section.heading || '未命名的一条'}</span>
          <span className="story-meta">
            {dated ? (
              <span>{issueDate(story.date)}</span>
            ) : (
              <span className="story-kind">{sectionKind(section.kind)}</span>
            )}
            <span>
              {source}
              {date ? <time>{date}</time> : null}
            </span>
          </span>
          <span className="story-summary">{openingOf(section)}</span>
        </span>
      </a>
    </li>
  );
}

function DayHead({ edition, tests }: { edition: Edition; tests: boolean }) {
  const trouble = issueTrouble(edition);
  return (
    <header className="feed-day">
      <h2>{issueDate(edition.issue_date, true)}</h2>
      {tests ? <span className="muted">{edition.title}</span> : null}
      {edition.kind === 'correction' ? <span className="chip quiet">{editionKind(edition.kind)}</span> : null}
      {trouble ? <Mark word={trouble} /> : null}
      <a href={issueHref(edition.name)} aria-label={`读整期，${issueDate(edition.issue_date)}`}>
        读整期
      </a>
    </header>
  );
}

function Days({
  issues,
  tests,
  hrefOf,
}: {
  issues: readonly FeedIssue[];
  tests: boolean;
  hrefOf: (story: Story) => string;
}) {
  return issues.map(({ edition, stories }) => (
    <section key={edition.name} aria-label={issueDate(edition.issue_date, true)}>
      <DayHead edition={edition} tests={tests} />
      {stories.length === 0 ? <p className="muted">这一期没有留下正文。</p> : null}
      <ul className="story-grid day">
        {stories.map((story, index) => (
          <StoryCard key={storyId(story)} story={story} href={hrefOf(story)} lead={index === 0} dated={false} />
        ))}
      </ul>
    </section>
  ));
}

/** The way to older issues, and that they could not be read. */
function More({ reading, unread, onMore }: { reading: boolean; unread: boolean; onMore: () => void }) {
  return (
    <>
      {unread && !reading ? <p className="feed-more muted">更早的期刊暂时读不到。</p> : null}
      <p className="feed-more">
        <Button disabled={reading} onClick={onMore}>
          {reading ? '正在读取' : '再往前看'}
        </Button>
      </p>
    </>
  );
}

const NOTHING: readonly Edition[] = [];

/** What stands where the cards would, when there are none. */
function emptyWords(pending: boolean, failed: boolean, topic: string): string {
  if (pending) return '正在读取期刊…';
  if (failed) return '期刊暂时读不到，稍后刷新。';
  return topic === '' ? '还没有期刊。' : '这个栏目还没有内容。';
}

export function IssuesPage({ topic = '', month: start = '', open }: FeedPlace) {
  const list = useInfiniteQuery(editionsQuery(start));
  const editions = useMemo(() => list.data?.pages.flatMap((page) => page.editions ?? []) ?? NOTHING, [list.data]);
  const issues = useMemo(() => feedIssues(editions, topic), [editions, topic]);
  const rail = useMemo(() => feedRail(editions), [editions]);
  const [pages, setPages] = useState(1);
  const grouped = topic === '' || topic === TESTS;
  const stories = useMemo(() => issues.flatMap((issue) => issue.stories), [issues]);
  const days = issues.slice(0, pages * DAYS);
  const cards = stories.slice(0, pages * CARDS);
  const all = grouped ? days.length === issues.length : cards.length === stories.length;
  const short = grouped ? days.length < pages * DAYS : cards.length < pages * CARDS;
  const { hasNextPage, isFetchingNextPage, isError, fetchNextPage } = list;
  // A month that has just begun holds few issues, and a page asked for more: the month before comes with them.
  useEffect(() => {
    if (short && hasNextPage && !isFetchingNextPage && !isError) void fetchNextPage();
  }, [short, hasNextPage, isFetchingNextPage, isError, fetchNextPage]);
  // After a failed read the page asks no more by itself: the owner's press does.
  const unread = all && hasNextPage && isError;
  const showMore = () => {
    setPages(pages + 1);
    if (unread) void fetchNextPage();
  };

  const place = { topic, month: start };
  const hrefOf = (story: Story) => issuesHref({ ...place, open: storyId(story) });
  const beside = open === undefined ? {} : neighbours(stories, open);
  return (
    <div className="pc-railed feed">
      <Rail
        label="看哪个栏目"
        current={topic === '' ? undefined : topic}
        all={{ name: '全部', href: issuesHref({ month: start }) }}
        groups={rail}
      />
      <div className="feed-main">
        {start ? (
          <p className="muted">
            从{month(start)}往前看。<a href={issuesHref({ topic })}>回到最近</a>
          </p>
        ) : null}
        {stories.length === 0 && issues.length === 0 ? (
          <p className={list.isPending ? 'muted' : 'notice'}>{emptyWords(list.isPending, list.isError, topic)}</p>
        ) : null}
        {grouped ? (
          <Days issues={days} tests={topic === TESTS} hrefOf={hrefOf} />
        ) : (
          <ul className="story-grid" aria-label={sectionKind(topic)}>
            {cards.map((story) => (
              <StoryCard key={storyId(story)} story={story} href={hrefOf(story)} lead={false} dated />
            ))}
          </ul>
        )}
        {all && !hasNextPage ? null : <More reading={isFetchingNextPage} unread={unread} onMore={showMore} />}
      </div>
      {open === undefined ? null : (
        <StoryWindow
          id={open}
          listed={stories.find((story) => storyId(story) === open)}
          before={beside.before}
          after={beside.after}
          onOpen={(story) => openWindow(hrefOf(story))}
          onClose={() => openWindow(issuesHref(place))}
        />
      )}
    </div>
  );
}
