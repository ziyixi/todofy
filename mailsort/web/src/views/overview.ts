/**
 * 总览, the first page of the 邮件 suite: today's mail from receiving to the daily report, where it went, when it came
 * and who wrote it. Every number comes from one SummarizeMail; a click opens what is behind it (mail-detail.ts).
 */
import type { SummarizeMailResponse } from '@ziyixi/proto/mailsort/ui/v2/mailsort_ui_service_pb';
import { MailPlace } from '@ziyixi/proto/mailsort/ui/v2/overview_pb';
import { Mode, type ServiceStatus } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { timestampFromMs, timestampMs } from '@ziyixi/proto/protobuf/wkt';
import {
  board,
  chartBox,
  clock,
  columns,
  count,
  facts,
  flow,
  heat,
  legend,
  monthDay,
  openDetail,
  panel,
  steps,
  type Fact,
  type Step,
} from '@ziyixi/ui-charts';
import { fill, onShownAgain } from '@ziyixi/ui-dom';
import { APPS, appUrl } from '@ziyixi/ui-shell';
import { api } from '../api.ts';
import type { ViewContext } from '../app.ts';
import { emptyState, segmented } from '../components.ts';
import { relative } from '../format.ts';
import {
  between,
  hoursOf,
  lastDays,
  pathsOf,
  perDay,
  perDayAndHour,
  placeName,
  TIERS,
  total,
  type HourOfMail,
  type PlaceId,
  type Selection,
} from '../mail.ts';
import { classifierDetails, loginProblem, sortingNote } from './classifier.ts';
import { frame } from './common.ts';
import { HOURS, letters, mailWindow, openAddressed, senderBars, type OpenMail } from './mail-detail.ts';

const DAYS = 28;
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

interface Page {
  readonly now: number;
  readonly days: readonly number[];
  readonly hours: readonly HourOfMail[];
  readonly mail: SummarizeMailResponse;
  readonly status: ServiceStatus | null;
  readonly pick: OpenMail;
  readonly openClassifier: () => void;
}

const today = ({ days }: Page): number => days.at(-1) ?? 0;
const todays = (page: Page): HourOfMail[] => between(page.hours, today(page), Infinity);
/** Sorted already or not: what still waits since yesterday, or in a batch of old mail, did not come today. */
const cameToday = (page: Page): number => total(todays(page)) + page.mail.waitingTodayCount;

function factLine(page: Page): HTMLElement {
  const { mail, now } = page;
  const { intake, digest, decideTime } = mail;
  const line: Fact[] = [{ name: '今天到信', value: letters(cameToday(page)) }];
  if (digest !== undefined) {
    line.push({ name: '摘要', value: `${count(digest.summarizedCount)} / ${count(digest.receivedCount)}` });
    line.push({ name: '成了任务', value: letters(digest.taskCount) });
  }
  if (intake !== undefined)
    line.push({
      name: '送达',
      value: intake.deliveryFailedCount === 0 ? '没有失败' : `${letters(intake.deliveryFailedCount)}没送到`,
    });
  if (decideTime !== undefined) line.push({ name: '分拣', value: relative(decideTime, now) });
  return facts(line);
}

/** A step of a neighbour that did not answer: nothing is known, which is not the same as nothing happened. */
const SILENT = { text: '没有回应', state: 'unknown' } as const;

type Standing = Pick<Step, 'text' | 'state'>;

const counted = (n: number): Standing => (n === 0 ? { text: '今天还没有', state: 'idle' } : { text: letters(n) });

function parsing({ intake }: SummarizeMailResponse): Standing {
  if (intake === undefined) return SILENT;
  if (intake.parseFailedCount > 0) return { text: `${letters(intake.parseFailedCount)}没读出来`, state: 'warn' };
  return counted(intake.parsedCount);
}

function summarizing({ digest }: SummarizeMailResponse): Standing {
  if (digest === undefined) return SILENT;
  if (digest.failedCount > 0) return { text: `${letters(digest.failedCount)}没写成`, state: 'warn' };
  const seconds = digest.summaryMedianSeconds;
  if (seconds === undefined) return counted(digest.summarizedCount);
  return { text: seconds < 120 ? `中位 ${String(seconds)} 秒` : `中位 ${String(Math.round(seconds / 60))} 分钟` };
}

/** New mail that waits, else what is left of the owner's batch of old unread mail (分级's 批量分级). */
function waitingText(mail: SummarizeMailResponse, status: ServiceStatus | null): string {
  if (mail.waitingCount > 0) return `${letters(mail.waitingCount)}等下一批`;
  const left = status?.unreadClassification?.pendingCount ?? 0;
  return left > 0 ? `批量分级还剩 ${letters(left)}` : '都分好了';
}

function sorting({ mail, status }: Page): Standing {
  const problem = loginProblem(status);
  if (problem !== null) return { text: problem, state: 'danger' };
  if (status?.effectiveMode === Mode.OFF) return { text: '已关闭', state: 'idle' };
  const failing = status !== null && (status.classifier?.lastErrorCode ?? '') !== '';
  return { text: waitingText(mail, status), state: failing ? 'warn' : 'ok' };
}

/** The report is made every morning; one older than this was missed. */
const REPORT_LATE_MS = 26 * 3_600_000;

function reporting(page: Page): Standing {
  const { digest } = page.mail;
  if (digest === undefined) return SILENT;
  if (digest.reportTime === undefined) return { text: '还没有', state: 'idle' };
  const at = timestampMs(digest.reportTime);
  const day = at >= today(page) ? '今天' : monthDay(at);
  return { text: `${day} ${clock(at)}`, state: page.now - at > REPORT_LATE_MS ? 'warn' : 'ok' };
}

/** A page of a neighbour, in the zone of this page. */
function link(id: string, path: string): string {
  const app = APPS.find((candidate) => candidate.id === id);
  return app === undefined ? path : appUrl(app, window.location, path);
}

function pipeline(page: Page): HTMLElement {
  const { mail } = page;
  const archived = total(todays(page).filter(({ place }) => place === MailPlace.ARCHIVED));
  return steps('一封信经过的地方', [
    {
      name: '收取',
      ...(mail.intake === undefined ? SILENT : counted(mail.intake.receivedCount)),
      href: link('mail-hero', '/inbox'),
    },
    { name: '解析', ...parsing(mail), href: link('mail-hero', '/dashboard') },
    { name: '摘要', ...summarizing(mail), href: link('todofy', '/status') },
    { name: '分拣', ...sorting(page), pick: page.openClassifier },
    { name: '归档', ...counted(archived), pick: () => page.pick({ place: 'archived', day: today(page) }) },
    { name: '日报', ...reporting(page), href: link('todofy', '/digest') },
  ]);
}

/** What a press on a stop of the paths opens: a tier's or a place's mail; how mail is decided for the middle ones. */
function openStop(page: Page, ids: readonly string[], span: Selection): void {
  const tier = ids.find((id) => id.startsWith('tier-'))?.slice('tier-'.length);
  const place = ids.find((id) => placeName(id) !== '') as PlaceId | undefined;
  if (tier === undefined && place === undefined && !ids.every((id) => id === 'in')) page.openClassifier();
  else page.pick({ ...span, ...(tier === undefined ? {} : { tier }), ...(place === undefined ? {} : { place }) });
}

/** Before the day's first letter, as at night, seven days say more than an empty box. */
const quiet = (page: Page): boolean => cameToday(page) === 0;

function pathsPanel(page: Page, week = quiet(page)): HTMLElement {
  const span: Selection = week ? { week } : { day: today(page) };
  const from = week ? (page.days.at(-7) ?? 0) : today(page);
  const { waitingCount, waitingTodayCount } = page.mail;
  const paths = pathsOf(between(page.hours, from, Infinity), week ? waitingCount : waitingTodayCount);
  const title = week ? '近 7 天的信去了哪' : '今天的信去了哪';
  const aside = segmented('范围', [[false, '今天'] as const, [true, '近 7 天'] as const], week, (next) => {
    const fresh = pathsPanel(page, next);
    box.replaceWith(fresh);
    fresh.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus();
  });
  const box = panel(
    { title, note: '线的粗细是封数', span: 8, aside },
    paths.total === 0
      ? emptyState(week ? '近 7 天没有来信' : '今天还没有来信')
      : chartBox(
          flow({
            label: title,
            stops: paths.stops,
            links: paths.links,
            height: 276,
            unit: '封',
            pickStop: (id) => openStop(page, [id], span),
            pickLink: (...ends) => openStop(page, ends, span),
          }),
        ),
  );
  return box;
}

function arrivalsPanel(page: Page): HTMLElement {
  const days = page.days.slice(-7);
  return panel(
    { title: '几点到信', note: '最近 7 天', span: 4 },
    chartBox(
      heat({
        label: '最近 7 天每个钟头到了多少封',
        rows: days.map((day) => (day === today(page) ? '今天' : (WEEKDAYS[new Date(day).getDay()] ?? ''))),
        columns: HOURS,
        values: perDayAndHour(page.hours, days, page.now),
        height: 276,
        unit: ' 封',
        pick: (row, hour) => page.pick({ day: days[row] ?? today(page), hour }),
      }),
    ),
  );
}

function daysPanel(page: Page): HTMLElement {
  const series = perDay(page.hours, page.days);
  const named = TIERS.filter(({ name }) => series.some((each) => each.name === name));
  return panel(
    { title: '每天多少封', note: '最近 28 天', span: 8, aside: legend(named) },
    chartBox(
      columns({
        label: '最近 28 天每天多少封，按分级',
        at: page.days.map(monthDay),
        series,
        height: 198,
        every: 3,
        format: letters,
        pick: (index) => page.pick({ day: page.days[index] ?? today(page) }),
      }),
    ),
  );
}

function sendersPanel({ mail, pick }: Page): HTMLElement {
  return panel(
    { title: '谁写得最多', note: '最近 28 天', span: 4 },
    mail.senders.length === 0
      ? emptyState('还没有来信')
      : chartBox(senderBars('最近 28 天谁写得最多', mail.senders.slice(0, 5), (sender) => pick({ sender }))),
  );
}

export async function renderOverview(ctx: ViewContext): Promise<void> {
  ctx.main.classList.add('wide');
  ctx.onLeave(() => ctx.main.classList.remove('wide'));
  let read = () => Promise.resolve();
  ctx.onLeave(
    onShownAgain(() => {
      ctx.refreshStatus();
      void read();
    }, ctx.host.now),
  );
  let closeWindow = () => {};
  read = await frame(ctx, '总览', async (body) => {
    const now = ctx.host.now();
    const days = lastDays(now, DAYS);
    const [mail, status] = await Promise.all([
      api.summarizeMail({
        dayStartTime: timestampFromMs(days.at(-1) ?? now),
        sendersStartTime: timestampFromMs(days[0] ?? now),
      }),
      // The bar says it when the status cannot be read; the mail is worth showing without it.
      ctx.status().catch(() => null),
    ]);
    // Read again behind an open window: the address still names it, and it opens again with the new numbers.
    closeWindow();
    const pick = mailWindow({ now, days, senders: mail.senders }, (close) => {
      closeWindow = close;
      ctx.onLeave(close);
    });
    const page: Page = {
      now,
      days,
      hours: hoursOf(mail.startTime, mail.series),
      mail,
      status,
      pick,
      openClassifier: () => ctx.onLeave(openDetail('分拣', sortingNote(status), classifierDetails(status, now)).close),
    };
    fill(
      body,
      factLine(page),
      pipeline(page),
      board(pathsPanel(page), arrivalsPanel(page)),
      board(daysPanel(page), sendersPanel(page)),
    );
    openAddressed(days, pick);
  });
}
