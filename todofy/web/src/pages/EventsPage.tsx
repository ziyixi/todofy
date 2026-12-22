import { isShort, rangeSpan } from '@ziyixi/ui-charts';
import { Board, DayHistory, DayRecords, Facts, Panel } from '@ziyixi/ui-charts/react';
import { LinkButton, Segmented } from '@ziyixi/ui-kit';
import { useCallback, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useEventDays, useEventList } from '../api/queries';
import type { MailEvent } from '../api/types';
import { ErrorPanel, Loading } from '../components/ui';
import {
  choiceOf,
  eventBins,
  eventChoices,
  eventFacts,
  eventFilter,
  eventHours,
  eventRows,
  type EventChoice,
} from '../lib/events';
import { EventWindow } from './eventWindow';

const NO_EVENTS: readonly MailEvent[] = [];

/** The page's place in its address: the time it reads (?range=7d), what it is narrowed to, the open event. */
function usePlace() {
  const [query, setQuery] = useSearchParams();
  const [now] = useState(() => Date.now());
  const range = query.get('range') ?? '30d';
  const go = useCallback(
    (change: Readonly<Record<string, string>>, replace: boolean) =>
      setQuery(
        (before) => {
          const kept = Object.entries({ ...Object.fromEntries(before), ...change });
          return kept.filter(([, value]) => value !== '');
        },
        { replace },
      ),
    [setQuery],
  );
  return {
    now,
    range,
    span: useMemo(() => rangeSpan(range, now), [range, now]),
    choice: choiceOf(query.get('state')),
    opened: query.get('open'),
    setRange: useCallback((next: string) => go({ range: next }, false), [go]),
    choose: (next: EventChoice) => go({ state: next }, false),
    open: useCallback((id: string) => go({ open: id }, false), [go]),
    close: () => go({ open: '' }, true),
  };
}
type Place = ReturnType<typeof usePlace>;

function useEvents({ choice, span }: Place) {
  const list = useEventList(eventFilter(choice, span));
  const events = useMemo(() => list.data?.pages.flatMap((page) => page.mailEvents) ?? NO_EVENTS, [list.data]);
  const whole = list.isSuccess && !list.hasNextPage && !list.isPlaceholderData;
  return { list, events, whole };
}
type Events = ReturnType<typeof useEvents>;

function NoEvents({ place: { choice, span, setRange } }: { place: Place }) {
  const time = span === null ? '' : '这段时间';
  return (
    <p className="muted">
      {choice === 'attention'
        ? `${time}没有需要关注的信。写不出摘要的，和收到 6 小时还没写好的，会出现在这里。`
        : `${time}没有${choice === '' ? '来信' : '这个状态的信'}。`}
      {span === null ? null : <LinkButton onClick={() => setRange('all')}>看全部时间</LinkButton>}
    </p>
  );
}

/** The events by day, one line each; mounted anew for every filter, so it begins at the first again. */
function EventList({ place, events: { list, events } }: { place: Place; events: Events }) {
  const { open } = place;
  if (list.isPending) return <Loading />;
  if (list.isError) return <ErrorPanel error={list.error} onRetry={() => void list.refetch()} />;
  if (events.length === 0) return <NoEvents place={place} />;
  return (
    <DayRecords
      label="每一封信"
      figures={['用时']}
      items={events}
      groups={(shown) => eventRows(shown, open)}
      unit="封"
      onMore={list.hasNextPage ? () => void list.fetchNextPage() : undefined}
    />
  );
}

export function EventsPage() {
  const place = usePlace();
  const { now, range, span, choice, opened } = place;
  const found = useEvents(place);
  const { events, whole } = found;
  const days = useEventDays();
  const bins = useMemo(() => eventBins(days.data, now), [days.data, now]);
  // The chart counts every state, so only an unnarrowed list has its hours.
  const hours = useMemo(
    () => (choice === '' && whole && isShort(span) ? eventHours(span, events) : null),
    [choice, whole, span, events],
  );
  return (
    <>
      <h1 className="visually-hidden">事件</h1>
      {days.isSuccess ? <Facts items={eventFacts(hours ?? bins, span)} /> : null}
      <Board>
        <DayHistory
          title="每天的邮件"
          range={range}
          span={span}
          now={now}
          bins={bins}
          hours={hours}
          height={150}
          onRange={place.setRange}
          failed={days.isError ? <ErrorPanel error={days.error} onRetry={() => void days.refetch()} /> : null}
        />
        <Panel title="每一封" note="从收到到写好摘要。点一行看它的经过">
          <div className="event-choice">
            <Segmented<EventChoice>
              label="按状态筛选"
              options={eventChoices(days.data, now, span, choice)}
              value={choice}
              onChange={place.choose}
            />
          </div>
          <EventList key={`${choice} ${range}`} place={place} events={found} />
        </Panel>
      </Board>
      {opened === null ? null : <EventWindow id={opened} onClose={place.close} />}
    </>
  );
}
