import { AttemptResult, type AttemptCounts } from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import type { Endpoint } from '@ziyixi/proto/mailhero/ui/v2/endpoint_pb';
import type { SummarizeDeliveryAttemptsResponse } from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import type { Overview } from '@ziyixi/proto/mailhero/ui/v2/settings_pb';
import { columns, heat, ring, type Colour, type Drawing, type Fact, type State, type Step } from '@ziyixi/ui-charts';
import { timeOf } from '../api/client';
import { ATTEMPT_RESULTS, countAll, countOf, resultLabel } from './attemptResults';
import { bucketLabel, granularityOf, localDate, localHour } from './attemptWindow';
import { blockWords } from './blocks';
import { shortWhen } from './letters';

/** What the 投递 page says and draws, as plain values. */

const COLOURS: Readonly<Partial<Record<AttemptResult, Colour>>> = {
  [AttemptResult.SUCCEEDED]: 1,
  [AttemptResult.RETRIED]: 'warn',
  [AttemptResult.FAILED]: 'danger',
};
const colourOf = (result: AttemptResult): Colour => COLOURS[result] ?? 'neutral';

const times = (count: number) => `${count.toLocaleString('zh-CN')} 次`;

/** Every result but an unknown one nobody has seen. */
function resultsIn(totals: AttemptCounts | undefined): readonly AttemptResult[] {
  return ATTEMPT_RESULTS.filter((result) => result !== AttemptResult.UNKNOWN || countOf(totals, result) > 0);
}

export function attemptLegend(totals: AttemptCounts | undefined) {
  return resultsIn(totals).map((result) => ({ name: resultLabel(result), colour: colourOf(result) }));
}

/** The attempts of each hour or day by result; the hour alone when they are all of one date. */
export function attemptColumns(
  stats: SummarizeDeliveryAttemptsResponse,
  options: { height: number; oneDay?: boolean; selected?: number; pick: (index: number) => void },
): Drawing {
  const { height, oneDay = false, selected, pick } = options;
  const { buckets, timeZone, totals } = stats;
  const bucket = granularityOf(stats);
  const starts = buckets.map((each) => timeOf(each.startTime) ?? '');
  return columns({
    label: bucket === 'hour' ? '每小时的投递' : '每天的投递',
    at: starts.map((start) =>
      oneDay ? String(localHour(Date.parse(start), timeZone)).padStart(2, '0') : bucketLabel(start, bucket, timeZone),
    ),
    series: resultsIn(totals).map((result) => ({
      name: resultLabel(result),
      colour: colourOf(result),
      values: buckets.map((each) => countOf(each.counts, result)),
    })),
    height,
    pick,
    ...(selected === undefined || selected < 0 ? {} : { selected }),
  });
}

/** What the attempts of a range came to; a part opens the deliveries behind it. */
export function attemptRing(totals: AttemptCounts | undefined, open: (result: AttemptResult) => void): Drawing {
  return ring({
    label: '投递的结果',
    centre: { value: countAll(totals).toLocaleString('zh-CN'), lines: ['次投递'] },
    parts: resultsIn(totals).map((result) => {
      const count = countOf(totals, result);
      return {
        name: resultLabel(result),
        value: count,
        text: times(count),
        colour: colourOf(result),
        ...(count > 0 ? { pick: () => open(result) } : {}),
      };
    }),
  });
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const HOURS = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, '0'));

/** The last seven dates of the zone, oldest first (`date` is YYYY-MM-DD). */
export function lastDates(now: number, tz: string): readonly { date: string; name: string }[] {
  const [year = 0, month = 1, day = 1] = localDate(now, tz).split('-').map(Number);
  return Array.from({ length: 7 }, (_, index) => {
    const at = new Date(Date.UTC(year, month - 1, day - 6 + index));
    return { date: at.toISOString().slice(0, 10), name: WEEKDAYS[at.getUTCDay()] ?? '' };
  });
}

/** Weekday by hour: null where the API answered no bucket (the hour has not come yet). */
export function attemptHeat(
  stats: SummarizeDeliveryAttemptsResponse,
  now: number,
  pick: (date: string, start: string) => void,
): Drawing {
  const { timeZone } = stats;
  const dates = lastDates(now, timeZone);
  const cells = new Map<string, { count: number; start: string }>();
  for (const bucket of stats.buckets) {
    const start = timeOf(bucket.startTime) ?? '';
    const at = Date.parse(start);
    const key = `${localDate(at, timeZone)} ${localHour(at, timeZone)}`;
    // The hour a clock goes back through is one cell of two buckets.
    const before = cells.get(key);
    cells.set(key, { count: (before?.count ?? 0) + countAll(bucket.counts), start: before?.start ?? start });
  }
  const cellAt = (row: number, hour: number) => cells.get(`${dates[row]?.date ?? ''} ${hour}`);
  return heat({
    label: '几点在投递',
    rows: dates.map(({ name }) => name),
    columns: HOURS,
    values: dates.map((_, row) => HOURS.map((_, hour) => cellAt(row, hour)?.count ?? null)),
    height: 190,
    unit: ' 次',
    pick: (row, hour) => {
      const cell = cellAt(row, hour);
      if (cell !== undefined) pick(dates[row]?.date ?? '', cell.start);
    },
  });
}

export function deliveryFacts(
  period: string,
  totals: AttemptCounts | undefined,
  overview: Overview | undefined,
): readonly Fact[] {
  const all = countAll(totals);
  const good = countOf(totals, AttemptResult.SUCCEEDED);
  return [
    { name: period, value: times(all) },
    ...(all === 0 ? [] : [{ name: '成功', value: `${Math.floor((good / all) * 1000) / 10}%` }]),
    ...(overview === undefined ? [] : [{ name: '停着', value: `${overview.failedDeliveryCount} 封` }]),
  ];
}

/** Whether sending goes wrong now: the last hour that had any attempts had none that got through. */
export function lastAttemptsFailed(stats: SummarizeDeliveryAttemptsResponse | undefined): boolean {
  const last = stats?.buckets.findLast(({ counts }) => countAll(counts) > 0);
  return last !== undefined && countOf(last.counts, AttemptResult.SUCCEEDED) === 0;
}

/** What the overview's counts leave out: the target new mail goes to, and whether the last attempts all failed. */
interface Sending {
  readonly target: Endpoint | undefined;
  readonly missed: boolean;
}

/** The deliveries that wait, whenever they were made: the overview counts them without a time. */
const WAITING = '/deliveries?status=waiting&range=all';

/** Mail for a blocked target, or one that answers 500, waits for its next attempt: it is in no count of failures. */
function sendingStep({ failedDeliveryCount, pendingDeliveryCount }: Overview, { target, missed }: Sending): Step {
  const name = '投递';
  if (target?.blockedReason)
    return { name, text: blockWords(target.blockedReason), state: 'danger', href: '/endpoints' };
  if (failedDeliveryCount > 0)
    return {
      name,
      text: `${failedDeliveryCount} 封停着`,
      state: 'danger',
      href: '/deliveries?status=failed&range=all',
    };
  if (target?.paused) return { name, text: '目标已暂停', state: 'warn', href: '/endpoints' };
  if (missed && pendingDeliveryCount > 0) return { name, text: '最近几次都没送到', state: 'warn', href: WAITING };
  return { name, text: '没有失败' };
}

/** A letter on its way to the webhook target, and how each step stands. */
export function deliverySteps(
  overview: Overview | undefined,
  now: number,
  sending: Sending = { target: undefined, missed: false },
): readonly Step[] {
  if (overview === undefined)
    return ['收取', '解析', '排队', '投递', '备份'].map((name) => ({ name, text: '还不知道', state: 'unknown' }));
  const { messageCount, parseFailedCount: unread, pendingDeliveryCount: waiting } = overview;
  const backup = timeOf(overview.lastBackupTime);
  const queue = waiting > 0 ? `${waiting} 封在等` : '没有在等';
  return [
    { name: '收取', text: `${messageCount.toLocaleString('zh-CN')} 封` },
    unread > 0
      ? { name: '解析', text: `${unread} 封没解析成`, state: 'warn', href: '/inbox?parse_state=failed&range=all' }
      : { name: '解析', text: '都解析了' },
    overview.sendPaused
      ? { name: '排队', text: `已暂停，${queue}`, state: 'warn', href: '/settings' }
      : { name: '排队', text: queue, ...(waiting > 0 ? { href: WAITING } : {}) },
    sendingStep(overview, sending),
    backup === null
      ? { name: '备份', text: '还没有', state: 'idle' }
      : {
          name: '备份',
          text: shortWhen(backup, now),
          // As long as the Worker waits before its alert (backup_stale).
          state: now - Date.parse(backup) >= 36 * 3_600_000 ? 'warn' : 'ok',
        },
  ];
}

/** How a webhook target stands, in one word and one line. */
export function endpointState(endpoint: Endpoint, now: number): { state: State; text: string } {
  if (endpoint.blockedReason) {
    const until = timeOf(endpoint.blockExpireTime);
    const why = blockWords(endpoint.blockedReason);
    return { state: 'danger', text: until === null ? why : `${why}，${shortWhen(until, now)} 再试` };
  }
  if (endpoint.paused) return { state: 'warn', text: '已暂停' };
  return { state: 'ok', text: `每分钟最多 ${endpoint.ratePerMinute} 次` };
}
