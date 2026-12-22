import {
  binTotals,
  dayBins,
  dayGroups,
  hourBins,
  tookBar,
  tookWords,
  type HistoryBins,
  type RecordGroup,
  type SeriesName,
  type Share,
  type Span,
  type State,
} from '@ziyixi/ui-charts';
import { quoteLiteral } from '@ziyixi/proto/filter';
import {
  eventErrors,
  eventStates,
  idOf,
  iso,
  type EventState,
  type MailEvent,
  type MailEventDay,
  type MailEventHour,
  type SummarizeMailEventsResponse,
} from '../api/types';
import { EVENT_ERRORS, EVENT_STATE_ORDER, EVENT_STATES } from './labels';

/** What the 事件 page counts, draws and lists, as plain values. */

/** What the list is narrowed to: nothing, what needs a look, or one state. */
export type EventChoice = '' | 'attention' | EventState;

const CHOICES: readonly EventChoice[] = ['', 'attention', ...EVENT_STATE_ORDER];

export function choiceOf(text: string | null): EventChoice {
  return CHOICES.find((choice) => choice === text) ?? '';
}

/** ListMailEventsRequest.filter (AIP-160): the choice, and the time it is read for. */
export function eventFilter(choice: EventChoice, span: Span | null): string {
  const kind = choice === 'attention' ? 'attention = true' : choice && `state = ${choice.toUpperCase()}`;
  const [from = '', to = ''] = (span ?? []).map((ms) => quoteLiteral(new Date(ms).toISOString()));
  const time = span === null ? [] : [`receive_time >= ${from}`, `receive_time < ${to}`];
  return [kind, ...time].filter(Boolean).join(' AND ');
}

/** How many events of a day or an hour are in `state`. */
function countOf({ activeCounts, completeCount, ignoredCount }: MailEventDay | MailEventHour, state: EventState) {
  const counts: Record<EventState, number | undefined> = {
    pending: activeCounts?.pendingCount,
    summarizing: activeCounts?.summarizingCount,
    summarized: activeCounts?.summarizedCount,
    todo_sending: activeCounts?.todoSendingCount,
    todo_unknown: activeCounts?.todoUnknownCount,
    todo_created: activeCounts?.todoCreatedCount,
    complete: completeCount,
    ignored: ignoredCount,
    failed_summary: activeCounts?.failedSummaryCount,
  };
  return counts[state] ?? 0;
}

/** The chart's series, and the states each of them counts. */
const GROUPS: readonly (SeriesName & { readonly states: readonly EventState[] })[] = [
  { name: '已完成', colour: 1, states: ['complete'] },
  {
    name: '还没写好',
    colour: 'warn',
    states: ['pending', 'summarizing', 'summarized', 'todo_sending', 'todo_unknown', 'todo_created'],
  },
  { name: '摘要失败', colour: 'danger', states: ['failed_summary'] },
  { name: '已忽略', colour: 'neutral', states: ['ignored'] },
];

const NAMES: readonly SeriesName[] = GROUPS.map(({ name, colour }) => ({ name, ...(colour ? { colour } : {}) }));

type Answer = SummarizeMailEventsResponse | undefined;

function binsOf(answer: Answer, now: number, series: readonly SeriesName[], values: (day: MailEventDay) => number[]) {
  const start = iso(answer?.startTime);
  const days = (answer?.days ?? []).map((day) => ({ day: day.day, values: values(day) }));
  return dayBins({ start: start === null ? null : Date.parse(start), now, days, series });
}

const grouped = (counts: MailEventDay | MailEventHour) =>
  GROUPS.map(({ states }) => states.reduce((sum, state) => sum + countOf(counts, state), 0));

export function eventBins(answer: Answer, now: number): HistoryBins {
  return binsOf(answer, now, NAMES, grouped);
}

const receivedAt = (event: MailEvent) => Date.parse(iso(event.receiveTime) ?? '');

/** The hours of a short stretch. */
export function eventHours(answer: SummarizeMailEventsResponse, span: Span): HistoryBins {
  const hours = answer.hours.map((hour) => ({ at: Date.parse(iso(hour.startTime) ?? ''), values: grouped(hour) }));
  return hourBins(span, NAMES, hours);
}

/** What the chosen time holds, for the line of facts: the parts that are there at all. */
export function eventFacts(bins: HistoryBins, span: Span | null) {
  const totals = binTotals(bins, span);
  if (totals === null) return [];
  const words = (count: number) => `${count.toLocaleString('zh-CN')} 封`;
  const parts = GROUPS.map(({ name }, index) => ({ name, count: totals[index] ?? 0 }));
  return [
    { name: '这段时间', value: words(totals.reduce((sum, count) => sum + count, 0)) },
    ...parts.filter(({ count }) => count > 0).map(({ name, count }) => ({ name, value: words(count) })),
  ];
}

const CHOICE_NAME = (choice: EventChoice) => {
  if (choice === '') return '全部';
  return choice === 'attention' ? '需要关注' : EVENT_STATES[choice].label;
};

/** The choices the chosen time has events for, with how many; the one that is chosen stays. */
export function eventChoices(answer: Answer, now: number, span: Span | null, chosen: EventChoice) {
  const all = (day: MailEventDay) => EVENT_STATE_ORDER.map((state) => countOf(day, state));
  const count = (day: MailEventDay, choice: EventChoice) => {
    if (choice === '') return all(day).reduce((sum, each) => sum + each, 0);
    return choice === 'attention' ? day.attentionCount : countOf(day, choice);
  };
  const bins = binsOf(
    answer,
    now,
    CHOICES.map((choice) => ({ name: choice })),
    (day) => CHOICES.map((choice) => count(day, choice)),
  );
  // A stretch that begins within a day has no counts of its own: which choices there are at all still holds.
  const counts = binTotals(bins, span);
  const known = counts ?? binTotals(bins, null) ?? [];
  return CHOICES.map((choice, index) => ({ choice, found: known[index] ?? 0 }))
    .filter(({ choice, found }) => choice === '' || choice === chosen || found > 0)
    .map(({ choice, found }) => ({
      value: choice,
      label: counts === null ? CHOICE_NAME(choice) : `${CHOICE_NAME(choice)} ${found.toLocaleString('zh-CN')}`,
    }));
}

const MARKS: Readonly<Partial<Record<EventState, State>>> = {
  complete: 'ok',
  pending: 'warn',
  summarizing: 'warn',
  failed_summary: 'danger',
};

/** From when the mail came in until its summary was there, in ms; null while it is not, or for an imported row. */
export function eventTook(event: MailEvent): number | null {
  const done = iso(event.updateTime);
  if (eventStates.name(event.state) !== 'complete' || event.imported || done === null) return null;
  return Date.parse(done) - receivedAt(event);
}

/** What went wrong and how often in a row; null when nothing did, or the code is one this build does not know. */
function trouble({ errorCode, attemptCount }: MailEvent): string | null {
  const code = eventErrors.name(errorCode);
  if (code === null) return null;
  return `${EVENT_ERRORS[code].title}${attemptCount > 0 ? `，${attemptCount} 次没写成` : ''}`;
}

export const eventWords = (event: MailEvent) => {
  const state = eventStates.name(event.state);
  return state === null ? '未知状态' : EVENT_STATES[state].label;
};

/** One line for each event, by day: which mail, what its summary says or what went wrong, and how long it took. */
export function eventRows(events: readonly MailEvent[], open: (id: string) => void): readonly RecordGroup[] {
  const bar = tookBar(events.map(eventTook).filter((took) => took !== null));
  return dayGroups(events, receivedAt, (event, time) => {
    const took = eventTook(event);
    const state = eventStates.name(event.state);
    return {
      id: event.name,
      time,
      state: (state === null ? undefined : MARKS[state]) ?? 'idle',
      name: event.subject || '没有标题的信',
      text: trouble(event) ?? event.brief,
      kind: eventWords(event),
      ...(took === null ? {} : { size: bar(took) }),
      figures: [took === null ? '—' : tookWords(took)],
      pick: () => open(idOf(event.name)),
    };
  });
}

/** The stretches between an event's transitions, each with how long it lasted: waiting, and every time it was written. */
export function eventSteps(event: MailEvent): readonly Share[] {
  let tries = 0;
  return event.transitions.slice(0, -1).map((step, index) => {
    const [from, next] = [step, event.transitions[index + 1]];
    const lasted = Date.parse(iso(next?.transitionTime) ?? '') - Date.parse(iso(from.transitionTime) ?? '');
    const state = eventStates.name(step.state);
    const writing = state === 'summarizing';
    if (writing) tries += 1;
    const wrote = next !== undefined && ['complete', 'ignored'].includes(eventStates.name(next.state) ?? '');
    return {
      name: writing
        ? `写第 ${tries} 次`
        : state === 'pending'
          ? '等着写'
          : state === null
            ? '其他'
            : EVENT_STATES[state].label,
      value: lasted,
      text: tookWords(lasted),
      colour: !writing ? 'neutral' : wrote ? 1 : 'danger',
    };
  });
}
