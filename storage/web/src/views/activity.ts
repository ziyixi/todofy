/** The activity page and a day's window: the requests of the last 14 days, how they ended, and the newest failures. */
import { bars, board, chartBox, columns, facts, legend, panel, type Colour, type Share } from '@ziyixi/ui-charts';
import { UsageCount_Operation as Operation, type RequestFailure } from '@ziyixi/proto/storage/ui/v1/overview_pb';
import { el, emptyState } from '@ziyixi/ui-dom';
import { bytes, dayTurns, ms, num, shortDay, utcDays, when } from '../format.ts';
import { allRequests, batchesOf, GRID_DAYS, requestsOf } from '../model.ts';
import { FIXED_KEYS, OPERATIONS, reasonOf } from '../names.ts';
import { heading, marked, note, rows, type Detail, type Page } from '../page.ts';
import { keyName } from './keys.ts';

const onDay = (page: Page, day: string) => page.model.overview.usage.filter((count) => count.day === day);

const ENDS: readonly { readonly name: string; readonly colour: Colour; readonly of: 'ok' | 'limited' | 'failed' }[] = [
  { name: '正常', colour: 1, of: 'ok' },
  { name: '限流', colour: 'warn', of: 'limited' },
  { name: '失败', colour: 'danger', of: 'failed' },
];

function requestColumns(page: Page, height: number, selected?: string): HTMLElement {
  const days = utcDays(page.model.now, GRID_DAYS);
  const byDay = days.map((day) => requestsOf(onDay(page, day)));
  return chartBox(
    columns({
      label: '每天的请求',
      at: days.map(shortDay),
      series: ENDS.map(({ name, colour, of }) => ({ name, colour, values: byDay.map((each) => each[of]) })),
      height,
      pick: (index) => page.open(`requests/${days[index] ?? ''}`),
      ...(selected === undefined || !days.includes(selected) ? {} : { selected: days.indexOf(selected) }),
    }),
  );
}

function operationBars(page: Page, day: string): HTMLElement {
  const counts = onDay(page, day);
  const parts = Object.entries(OPERATIONS)
    .map(([operation, name = '']): Share => {
      const own = requestsOf(counts.filter((count) => count.operation === (Number(operation) as Operation)));
      const lost = own.limited + own.failed;
      return {
        name,
        value: allRequests(own),
        text: num(allRequests(own)),
        ...(lost === 0 ? {} : { sub: `${num(lost)} 没成` }),
      };
    })
    .filter((part) => part.value > 0)
    .sort((a, b) => b.value - a.value);
  return parts.length === 0
    ? emptyState('还没有请求')
    : chartBox(bars({ label: `${shortDay(day)} 的请求按操作`, parts }));
}

/** One failure; `whole` adds the status the app was answered with. */
function failureLine(page: Page, failure: RequestFailure, whole = false): HTMLElement {
  const { state, title } = reasonOf(failure.reason, failure.httpStatus);
  const said = [
    whole ? `HTTP ${failure.httpStatus}` : '',
    failure.retryAfterSeconds > 0 ? `等 ${failure.retryAfterSeconds} 秒再试` : '',
  ].filter((part) => part !== '');
  return el(
    'li',
    {},
    el(
      'span',
      {},
      marked(state, title),
      el(
        'small',
        {},
        `${keyName(page, failure.client, FIXED_KEYS)}，${page.name(failure.namespace)}，${OPERATIONS[failure.operation] ?? '其他操作'}`,
      ),
    ),
    said.length === 0 ? null : el('span', {}, said.join('，')),
    el('span', {}, when(ms(failure.failureTime), page.model.now)),
  );
}

export function activityPage(page: Page): HTMLElement[] {
  const { overview, today, now } = page.model;
  const own = requestsOf(onDay(page, today));
  const failures = overview.recentFailures;
  return [
    facts([
      { name: '今天的请求', value: num(allRequests(own)) },
      { name: '没成功', value: num(own.limited + own.failed) },
      { name: '上传', value: bytes(own.uploaded) },
      { name: '下载', value: bytes(own.downloaded) },
    ]),
    board(
      panel(
        {
          title: '每天的请求',
          note: `最近 ${GRID_DAYS} 天，每天 ${dayTurns(now)} 换日${overview.usageTruncated ? '；记录太多，最早几天不全' : ''}`,
          aside: legend(ENDS.map(({ name, colour }) => ({ name, colour }))),
        },
        requestColumns(page, 210),
      ),
    ),
    board(
      panel(
        {
          title: '最近的失败',
          note: '最多 50 条；同一个密钥、同一个原因，一分钟只记一条',
          span: 8,
        },
        failures.length === 0
          ? emptyState('最近没有失败')
          : el(
              'ul',
              { class: 'pc-detail-rows failures', tabindex: '0', 'aria-label': '最近的失败' },
              ...failures.map((failure) => failureLine(page, failure)),
            ),
      ),
      panel({ title: '今天在做什么', note: '按操作', span: 4 }, operationBars(page, today)),
    ),
  ];
}

export function requestsDetail(page: Page, day: string): Detail {
  const counts = onDay(page, day);
  const own = requestsOf(counts);
  const batches = batchesOf(counts);
  const failures = page.model.overview.recentFailures.filter(
    (failure) => new Date(ms(failure.failureTime)).toISOString().slice(0, 10) === day,
  );
  return {
    title: `${shortDay(day)} 的请求`,
    body: [
      requestColumns(page, 160, day),
      heading('按操作'),
      operationBars(page, day),
      rows([
        ['正常', num(own.ok)],
        ['限流', num(own.limited)],
        ['失败', num(own.failed)],
        ['写入的文件', `${num(own.written)} 个`, bytes(own.uploaded)],
        ['下载', bytes(own.downloaded)],
        ...(batches.batches === 0
          ? []
          : [
              [
                '批量写入',
                `${num(batches.batches)} 次`,
                `平均 ${batches.average.toFixed(1)} 个，最多 ${batches.largest} 个（上限 32）`,
              ] as const,
            ]),
      ]),
      ...(failures.length === 0
        ? []
        : [
            heading('这一天的失败'),
            el('ul', { class: 'pc-detail-rows' }, ...failures.map((failure) => failureLine(page, failure, true))),
          ]),
      note('文件不存在、版本冲突是正常的回答，不算失败。计数大约 30 秒存一次，重启最多少计 30 秒。'),
    ],
  };
}
