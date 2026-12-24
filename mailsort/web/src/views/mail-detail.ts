/** The window behind any part of the overview: the mails of a tier, a place, a sender, a day or an hour. */
import type { InspectMailResponse } from '@ziyixi/proto/mailsort/ui/v2/mailsort_ui_service_pb';
import type { MailLetter } from '@ziyixi/proto/mailsort/ui/v2/overview_pb';
import { timestampFromMs, timestampMs } from '@ziyixi/proto/protobuf/wkt';
import {
  bars,
  chartBox,
  clock,
  columns,
  count,
  monthDay,
  openDetail,
  type DetailWindow,
  type Drawing,
} from '@ziyixi/ui-charts';
import { el } from '@ziyixi/ui-dom';
import { api, errorMessage } from '../api.ts';
import { chip } from '../components.ts';
import {
  between,
  hoursOf,
  perDay,
  perHour,
  placeName,
  placeOf,
  readSelection,
  selectionQuery,
  spanOf,
  tierName,
  tierOf,
  TIERS,
  total,
  type HourOfMail,
  type Selection,
} from '../mail.ts';

export const HOURS = Array.from({ length: 24 }, (_, hour) => `${String(hour)} 点`);

/** An amount of mail; a scale's step between two whole mails has no name. */
export const letters = (n: number): string => (Number.isInteger(n) ? `${count(n)} 封` : '');

/** A sender as `Name <domain>`: the name alone, and the domain for the tip. */
export function senderOf(text: string): { name: string; domain: string } {
  const [, name = '', domain = ''] = /^(.*?)\s*<([^<>]*)>$/.exec(text) ?? [];
  if (text === '') return { name: '名字已清除', domain: '' };
  return { name: name === '' ? domain || text : name, domain };
}

export type OpenMail = (selection: Selection) => void;

/** Who wrote most; a row opens the sender's mail. */
export function senderBars(
  label: string,
  senders: InspectMailResponse['senders'],
  pick: (sender: string) => void,
): Drawing {
  const parts = senders.map(({ key, displayName, mailCount }) => {
    const { name, domain } = senderOf(displayName);
    return {
      name,
      value: mailCount,
      text: letters(mailCount),
      ...(domain === '' ? {} : { rows: [{ name: '域名', value: domain }] }),
      pick: () => pick(key),
    };
  });
  return bars({ label, parts, dots: false });
}

/** The same mail by tier; the tier that is picked already lets go of it. */
function tierBars(hours: readonly HourOfMail[], selection: Selection, pick: OpenMail): Drawing {
  const parts = TIERS.map(({ id, name, colour }) => ({
    name,
    colour,
    value: total(hours.filter(({ tier }) => tier === id)),
    pick: () => {
      const { tier, ...rest } = selection;
      pick(tier === id ? rest : { ...rest, tier: id });
    },
  })).filter(({ value }) => value > 0);
  return bars({
    label: '分到哪一级',
    parts: parts.map((part) => ({ ...part, text: letters(part.value) })),
    dots: true,
  });
}

function letterRow({ sender, subject, reason, receiveTime, label }: MailLetter, showTier: boolean): HTMLElement {
  const at = receiveTime === undefined ? 0 : timestampMs(receiveTime);
  const tier = tierOf(label);
  return el(
    'li',
    { class: 'letter' },
    el(
      'p',
      { class: 'letter-head' },
      el('span', { class: 'letter-sender' }, senderOf(sender).name),
      showTier && tier !== '' ? chip(tier.toUpperCase()) : null,
      el('time', { class: 'meta' }, `${monthDay(at)} ${clock(at)}`),
    ),
    el('p', { class: 'letter-subject' }, subject === '' ? '没有主题' : subject),
    reason === '' ? null : el('p', { class: 'meta' }, reason),
  );
}

/** The newest mails; the text of a mail is cleared after 14 days, so an old one is only counted. */
function letterList({ letters: newest, totalCount }: InspectMailResponse, showTier: boolean): (HTMLElement | null)[] {
  const readable = newest.filter(({ sender, subject }) => sender !== '' || subject !== '');
  const rest = totalCount - readable.length;
  const why = readable.length < newest.length ? '内容在 14 天后清除' : '这里只列最新的';
  return [
    el('h3', {}, `${count(totalCount)} 封信`),
    readable.length === 0
      ? null
      : el('ul', { class: 'letters' }, ...readable.map((letter) => letterRow(letter, showTier))),
    rest > 0 ? el('p', { class: 'hint' }, `另有 ${count(rest)} 封，${why}。`) : null,
  ];
}

/** What the page has read of the senders' names, by key: a day without a sender's mail does not name it. */
type Names = Map<string, string>;

function learn(names: Names, senders: InspectMailResponse['senders']): void {
  // The name in an old mail is cleared; what a newer one said stays.
  for (const { key, displayName } of senders) names.set(key, displayName || (names.get(key) ?? ''));
}

function titleOf(selection: Selection, names: Names): string {
  const { tier, place, sender, week, day, hour } = selection;
  const name = sender === undefined ? '' : names.get(sender);
  const who = sender === undefined ? '' : name === undefined ? '这个发件人' : senderOf(name).name;
  const what = [who, tier === undefined ? '' : tierName(tier), place === undefined ? '' : placeName(place)];
  const time = day === undefined ? `最近 ${week === true ? '7' : '28'} 天` : monthDay(day);
  return [
    what.filter((part) => part !== '').join('，') || '来信',
    hour === undefined ? time : `${time} ${String(hour)} 点`,
  ].join(' · ');
}

export interface MailDays {
  readonly now: number;
  /** The midnights of the days the page counts, today's last. */
  readonly days: readonly number[];
  /** Who wrote most in those days. */
  readonly senders: InspectMailResponse['senders'];
}

function charts(
  { days }: MailDays,
  selection: Selection,
  span: readonly [number, number],
  answer: InspectMailResponse,
  pick: OpenMail,
): HTMLElement[] {
  const hours = hoursOf(answer.seriesStartTime, answer.series);
  const { day, hour, week, ...what } = selection;
  const inside = between(hours, ...(hour === undefined || day === undefined ? span : spanOf({ day }, days, 0)));
  const colour = TIERS.find(({ id }) => id === selection.tier)?.colour ?? 1;
  const trend = columns({
    label: '每天多少封',
    at: days.map(monthDay),
    series: perDay(hours, days),
    height: 150,
    every: 3,
    format: letters,
    pick: (index) => {
      const next = days[index];
      pick(next === undefined || next === day ? what : { ...what, day: next });
    },
    ...(day === undefined ? {} : { selected: days.indexOf(day) }),
  });
  const clockwise = columns({
    label: '几点到的',
    at: HOURS,
    series: [{ name: '来信', values: perHour(inside), colour }],
    height: 210,
    every: 6,
    format: letters,
    ...(day === undefined
      ? {}
      : { pick: (index: number) => pick(index === hour ? { ...what, day } : { ...what, day, hour: index }) }),
    ...(hour === undefined ? {} : { selected: hour }),
  });
  const keep = week === true ? { week } : {};
  const second =
    selection.sender === undefined
      ? ([
          '谁写来的',
          senderBars('谁写来的', answer.senders, (sender) =>
            pick({ sender, ...keep, ...(day === undefined ? {} : { day }) }),
          ),
        ] as const)
      : (['分到哪一级', tierBars(between(hours, ...span), selection, pick)] as const);
  return [
    chartBox(trend),
    el(
      'div',
      { class: 'pc-detail-columns' },
      el('section', {}, el('h3', {}, '几点到的'), chartBox(clockwise)),
      el('section', {}, el('h3', {}, second[0]), chartBox(second[1])),
    ),
  ];
}

function ask(selection: Selection, [from, to]: readonly [number, number]): Promise<InspectMailResponse> {
  const { tier, place, sender = '' } = selection;
  return api.inspectMail({
    startTime: timestampFromMs(from),
    endTime: timestampFromMs(to),
    sender,
    ...(tier === undefined ? {} : tier === '' ? { unlabeled: true } : { label: `labels/${tier}` }),
    ...(place === undefined ? {} : { place: placeOf(place) }),
  });
}

/**
 * One window for the whole page: a pick opens it, a pick inside it changes what it shows, and the page's address names
 * it, so a reload or a link opens it again. `opened` runs when it opens: the page closes it when it is left.
 */
export function mailWindow(page: MailDays, opened: (close: () => void) => void): OpenMail {
  let shown: DetailWindow | null = null;
  let turn = 0;
  const names: Names = new Map();
  learn(names, page.senders);
  const address = (selection: Selection) => `/overview${selectionQuery(selection)}`;

  const open = (title: string): DetailWindow => {
    const loading = el('p', { class: 'hint' }, '加载中…');
    const window_ = openDetail(title, loading);
    let left = false;
    loading.closest('dialog')?.addEventListener('close', () => {
      shown = null;
      turn += 1;
      if (!left) window.history.replaceState(null, '', '/overview');
    });
    opened(() => {
      left = true;
      window_.close();
    });
    return window_;
  };

  const pick: OpenMail = (selection) => {
    const path = address(selection);
    if (shown === null && `${window.location.pathname}${window.location.search}` !== path)
      window.history.pushState(null, '', path);
    else window.history.replaceState(null, '', path);
    shown ??= open(titleOf(selection, names));
    const mine = shown;
    const at = (turn += 1);
    const span = spanOf(selection, page.days, page.now);
    ask(selection, span).then(
      (answer) => {
        if (at !== turn) return;
        learn(names, answer.senders);
        const list = letterList(answer, selection.tier === undefined);
        mine.show(titleOf(selection, names), ...charts(page, selection, span, answer, pick), ...list);
      },
      (error: unknown) => {
        if (at === turn) mine.show(titleOf(selection, names), el('p', { class: 'hint' }, errorMessage(error)));
      },
    );
  };
  return pick;
}

/** Opens the window the page's address names, if it names one. */
export function openAddressed(days: readonly number[], pick: OpenMail): void {
  const selection = readSelection(window.location.search, days);
  if (selection !== null) pick(selection);
}
