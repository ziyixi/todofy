/**
 * Every change by the time it was found (`/?range=7d`): the time is chosen over a chart of the changes a day, and those
 * found in it stand under it, one line each. A line opens its window, which marks the change read; 都看过了 beside those
 * not read marks all of that time, and its toast takes it back.
 */
import {
  chartBox,
  clock,
  DAY,
  dayWords,
  history,
  legend,
  panel,
  rangeBar,
  rangeOf,
  rangeSpan,
  records,
  type RecordGroup,
  type RecordRow,
  type Span,
} from '@ziyixi/ui-charts';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { Change_State, type Change } from '@ziyixi/proto/watch/ui/v1/change_pb';
import { el, emptyState, kitButton, kitLink, segmented, toast } from '@ziyixi/ui-dom';
import {
  changeHours,
  changesWithin,
  dayTotals,
  endOfDays,
  historyOf,
  type ChangeHours,
  type History,
} from '../activity.ts';
import { api, errorMessage, listAllWatches, newRequestId, withRetry } from '../api.ts';
import type { ViewContext } from '../app.ts';
import { changeText, ms, SUPPRESSION, watchIdOf } from '../format.ts';
import { CHANGED, FILTERED, openChange, type WindowData } from './windows.ts';

/** The parent of every watch's changes. */
export const ALL_CHANGES = 'watches/-';
/** Where the changes of the last week are. */
export const RECORD_PATH = '/?range=7d';

const PAGE = 20;
/** The hours of a longer time are too thin to tell apart. */
const HOURS_SHOWN = 2 * DAY;
const READY = [
  { value: '24h', name: '24 小时' },
  { value: '7d', name: '7 天' },
  { value: '28d', name: '28 天' },
] as const;

/** Which changes: every real one, those not read, or what the rules dropped. */
type Shown = 'real' | 'new' | 'noise';
const SHOWN: Readonly<Record<Shown, { readonly name: string; readonly filter: string; readonly none: string }>> = {
  real: { name: '有变化', filter: 'state != SUPPRESSED', none: '这段时间没有变化' },
  new: { name: '没读', filter: 'state = NEW', none: '这段时间的变化都读过了' },
  noise: { name: '被过滤', filter: 'state = SUPPRESSED', none: '这段时间没有被过滤的变化' },
};
const CHOICES = (['real', 'new', 'noise'] as const).map((shown) => [shown, SHOWN[shown].name] as const);

export interface Asked {
  readonly range: string;
  readonly span: Span;
  readonly shown: Shown;
}

/** What the address asks for, or null for the charts. */
export function recordAsked(search: string, now: number): Asked | null {
  const query = new URLSearchParams(search);
  const range = query.get('range');
  if (range === null) return null;
  const shown = query.get('show');
  const span = rangeSpan(range, now);
  return {
    ...(span === null ? { range: '7d', span: rangeSpan('7d', now) ?? [0, now] } : { range, span }),
    shown: shown === 'new' || shown === 'noise' ? shown : 'real',
  };
}

const addressOf = ({ range, shown }: Asked) => `/?range=${range}${shown === 'real' ? '' : `&show=${shown}`}`;

function kindOf(change: Change): string | undefined {
  if (change.state === Change_State.CONFIRMED) return '没读';
  if (change.state === Change_State.PENDING_CONFIRMATION) return '等着再确认';
  return change.state === Change_State.SUPPRESSED ? SUPPRESSION[change.suppressionReason] : undefined;
}

/** The changes as lines, by the day they were found; they come newest first. */
export function recordGroups(changes: readonly Change[], pick: (change: Change) => void): RecordGroup[] {
  const groups = new Map<string, RecordRow[]>();
  for (const change of changes) {
    const at = ms(change.detectTime) ?? 0;
    const kind = kindOf(change);
    const day = dayWords(at);
    const rows = groups.get(day) ?? [];
    groups.set(day, rows);
    rows.push({
      id: change.name,
      time: clock(at),
      name: change.watchDisplayName,
      text: changeText(change),
      ...(kind === undefined ? {} : { kind }),
      pick: () => pick(change),
    });
  }
  return [...groups].map(([title, rows]) => ({ title, rows }));
}

interface Found {
  readonly days: History;
  readonly hours: ChangeHours;
}

function chartPanel({ days, hours }: Found, asked: Asked, choose: (next: Partial<Asked>) => void): HTMLElement {
  const totals = dayTotals(days);
  const [from, to] = asked.span;
  const byHour = to - from <= HOURS_SHOWN;
  const title = byHour ? '每小时的变化' : '每天的变化';
  return panel(
    { title, note: '拖下面的窗口换一段时间，点一根柱子只看那一段', aside: legend([CHANGED, FILTERED]) },
    chartBox(
      history({
        label: title,
        at: days.days,
        to: endOfDays(days.days),
        series: [
          { ...CHANGED, values: totals.map((count) => count.changed) },
          { ...FILTERED, values: totals.map((count) => count.filtered) },
        ],
        window: asked.span,
        onWindow: (span) => choose({ range: rangeOf(span), span }),
        ...(byHour && {
          detail: {
            at: hours.at,
            to: hours.to,
            series: [
              { ...CHANGED, values: hours.changed },
              { ...FILTERED, values: hours.filtered },
            ],
          },
        }),
        height: 140,
      }),
    ),
  );
}

const rangeTimes = (span: Span) => ({ startTime: timestampFromMs(span[0]), endTime: timestampFromMs(span[1]) });

/**
 * Marks what was not read of `span` and was confirmed by `seen` as read, with 撤销 in the toast for just those; `done`
 * shows the list anew.
 */
async function readAll(span: Span, seen: number, done: () => void): Promise<void> {
  const parent = ALL_CHANGES;
  const mark = {
    parent,
    ...rangeTimes(span),
    latestResolveTime: timestampFromMs(seen),
    requestId: newRequestId(),
  };
  const { names } = await withRetry(() => api.acknowledgeChanges(mark));
  done();
  if (names.length === 0) return;
  const undo = async () => {
    const back = { parent, names, requestId: newRequestId() };
    try {
      await withRetry(() => api.unacknowledgeChanges(back));
      toast('已撤销');
      done();
    } catch (error) {
      toast(errorMessage(error), { tone: 'danger' });
    }
  };
  toast(`${String(names.length)} 处都算读过了`, { action: { label: '撤销', run: () => void undo() } });
}

/** The changes found in the time asked for, a page of them at first. `open` opens one. */
function changeList(open: (change: Change) => void, choose: (next: Partial<Asked>) => void) {
  const box = el('div');
  let asked: Asked | null = null;
  let changes: Change[] = [];
  /** What `changes` answer: not `asked` while that is read. */
  let listed: Asked | null = null;
  let tail: HTMLElement | null = null;
  const paint = () => {
    if (asked === null) return;
    const { shown } = asked;
    const aside = el(
      'div',
      { class: 'record-which' },
      shown === 'new' && changes.length > 0 && allRead(asked),
      segmented('看哪些', CHOICES, shown, (next) => choose({ shown: next })),
    );
    box.replaceChildren(
      panel(
        { title: '变了什么', aside },
        changes.length > 0 && records({ label: '变化', groups: recordGroups(changes, open) }),
        tail ?? (changes.length === 0 && emptyState(SHOWN[shown].none)),
      ),
    );
  };
  /**
   * Nobody saw what was confirmed after the lines shown: the time chosen lasts until midnight, and a change is told
   * under the time it was found, however long its second look took.
   */
  const allRead = ({ span }: Asked) => {
    const seen = Math.max(...changes.map(({ resolveTime }) => ms(resolveTime) ?? 0));
    const link = kitLink(
      '都看过了',
      () => {
        link.disabled = true;
        readAll(span, seen, () => void (asked !== null && show({ ...asked }))).catch((error: unknown) => {
          link.disabled = false;
          toast(errorMessage(error), { tone: 'danger' });
        });
      },
      { disabled: listed !== asked },
    );
    return link;
  };
  const status = (text: string) => el('p', { class: 'status', role: 'status' }, text);
  /** Reads the first page, or the one after it; an answer to what is no longer asked is dropped. */
  const load = async (wanted: Asked, pageToken = ''): Promise<void> => {
    const { filter } = SHOWN[wanted.shown];
    try {
      const page = await api.listChanges({
        parent: ALL_CHANGES,
        filter,
        ...rangeTimes(wanted.span),
        pageSize: PAGE,
        pageToken,
      });
      if (asked !== wanted) return;
      changes = pageToken === '' ? page.changes : [...changes, ...page.changes];
      listed = wanted;
      const more = () => {
        tail = status('加载中…');
        paint();
        void load(wanted, page.nextPageToken);
      };
      tail = page.nextPageToken === '' ? null : el('p', { class: 'more' }, kitButton('更多', more));
    } catch (error) {
      if (asked !== wanted) return;
      // The lines of the choice before are no answer to this one; a failed 更多 keeps its own.
      if (pageToken === '') changes = [];
      tail = status(errorMessage(error));
    }
    box.removeAttribute('aria-busy');
    paint();
  };
  /** The lines shown stay, paler, until the ones asked for are there. */
  const show = (next: Asked): Promise<void> => {
    tail = changes.length === 0 ? status('加载中…') : null;
    asked = next;
    box.setAttribute('aria-busy', 'true');
    paint();
    return load(next);
  };
  return {
    box,
    show,
    read: (names: readonly string[]) => {
      for (const change of changes) if (names.includes(change.name)) change.state = Change_State.ACKNOWLEDGED;
      paint();
    },
  };
}

export async function renderRecord(ctx: ViewContext, first: Asked): Promise<void> {
  const now = ctx.host.now();
  let asked = first;
  let found: Found | null = null;
  let windows: WindowData | null = null;
  const [top, chart] = [el('div', { class: 'record-top' }), el('div')];

  const paintTime = () => {
    const counts = found === null ? null : changesWithin(found.hours, asked.span);
    const note = counts && `${String(counts.changed)} 处变化，${String(counts.filtered)} 处被过滤`;
    const onRange = (range: string) => choose({ range, span: rangeSpan(range, now) ?? asked.span });
    top.replaceChildren(
      rangeBar({ range: asked.range, ready: READY, now, onRange, ...(note === null ? {} : { note }) }),
      kitLink('回到图表', () => ctx.go('/')),
    );
    chart.replaceChildren(...(found === null ? [] : [chartPanel(found, asked, choose)]));
  };
  const choose = (next: Partial<Asked>) => {
    asked = { ...asked, ...next };
    window.history.replaceState(null, '', addressOf(asked));
    if (next.span !== undefined) paintTime();
    void list.show(asked);
  };
  // Without the charts a change still opens, on its watch's page.
  const open = (change: Change) =>
    windows === null ? ctx.go(`/watches/${watchIdOf(change.name)}`) : openChange(windows, change);
  const list = changeList(open, choose);

  const readCharts = async (): Promise<void> => {
    try {
      const [activity, watches] = await Promise.all([api.getActivity({ name: 'activity' }), listAllWatches()]);
      const days = historyOf(activity, now);
      found = { days, hours: changeHours(activity, days.days, now) };
      const byId = new Map(watches.map((watch) => [watchIdOf(watch.name), watch]));
      windows = { ctx, history: days, watches: byId, changed: list.read };
      paintTime();
    } catch {
      // The list stands without its chart.
    }
  };
  ctx.main.replaceChildren(
    el('h1', { class: 'visually-hidden' }, '全部变化'),
    el('div', { class: 'record' }, top, chart, list.box),
  );
  paintTime();
  await Promise.all([list.show(asked), readCharts()]);
}
