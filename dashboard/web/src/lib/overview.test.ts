import { describe, expect, it } from 'vitest';
import { NOW } from '../test/fixtures';
import { levels, STARTS_AT, systemOverview } from '../test/overview-fixtures';
import {
  affectedApps,
  amount,
  dayCell,
  lastDays,
  linkBusy,
  linkWidth,
  cycleDays,
  cycleEnd,
  providerName,
  standing,
  stateRuns,
  stopText,
  stretches,
  within,
} from './overview';

// The tests' zone is Asia/Shanghai: NOW is 01:00 on 9-30 there.
const local = (text: string): number => new Date(text).getTime();

describe('the owner’s days', () => {
  it('are the browser’s calendar days, oldest first, and today ends now', () => {
    const days = lastDays(NOW);
    expect(days).toHaveLength(14);
    expect(days[0]).toEqual({
      from: local('2026-09-17T00:00:00'),
      to: local('2026-09-18T00:00:00'),
      label: '9/17',
    });
    expect(days.at(-1)).toEqual({ from: local('2026-09-30T00:00:00'), to: NOW.getTime(), label: '9/30' });
    expect(lastDays(NOW, 1)).toHaveLength(1);
  });

  it('show an entry’s worst state and how long it lasted', () => {
    const [entry] = systemOverview().entries;
    const all = stretches(entry ?? { levels: '' }, STARTS_AT);
    const days = lastDays(NOW);
    const day = days.find((each) => each.label === '9/28') ?? days[0]!;
    expect(dayCell(all, day)).toEqual({ state: 'danger', text: '中断约 1 小时，小问题约 半小时' });
    expect(dayCell(all, days[0]!)).toEqual({ state: 'ok', text: '正常' });
  });

  it('call a day without a record unknown, never fine, and count what is held as fine', () => {
    const days = lastDays(NOW);
    expect(dayCell(stretches({ levels: '-'.repeat(700) }, STARTS_AT), days[3]!)).toEqual({
      state: 'unknown',
      text: '没有记录',
    });
    expect(dayCell(stretches({ levels: 'u'.repeat(700) }, STARTS_AT), days[3]!)).toEqual({
      state: 'unknown',
      text: '状态读不到',
    });
    expect(dayCell(stretches({ levels: 'h'.repeat(700) }, STARTS_AT), days[3]!).state).toBe('ok');
  });

  it('do not call a day fine that was mostly not read, and say how long nobody knew', () => {
    const days = lastDays(NOW);
    const day = days.find((each) => each.label === '9/28') ?? days[0]!;
    // 9/28 in Shanghai begins at 16:00 UTC the day before.
    const cell = (letters: string) =>
      dayCell(stretches({ levels: levels([['2026-09-27T16:00:00.000Z', letters]]) }, STARTS_AT), day);
    expect(cell('u'.repeat(32))).toEqual({ state: 'unknown', text: '读不到约 16 小时' });
    expect(cell('u'.repeat(6))).toEqual({ state: 'ok', text: '正常，读不到约 3 小时' });
    expect(cell('-'.repeat(32))).toEqual({ state: 'unknown', text: '约 16 小时没有记录' });
    // Trouble that was seen stays drawn.
    expect(cell(`c${'u'.repeat(32)}`)).toEqual({ state: 'danger', text: '中断约 半小时，读不到约 16 小时' });
  });

  it('do not count the running half hour, which may have no letter yet', () => {
    const now = new Date(NOW.getTime() + 40 * 60_000);
    const today = lastDays(now).at(-1)!;
    expect(dayCell(stretches({ levels: `${levels()}o-` }, STARTS_AT), today)).toEqual({ state: 'ok', text: '正常' });
  });
});

describe('an entry’s levels as stretches', () => {
  it('join the half hours that stood the same, and keep a gap a gap', () => {
    const all = stretches({ levels: 'oo-oww' }, STARTS_AT);
    const at = (index: number) => Date.parse(STARTS_AT) + index * 1_800_000;
    expect(all).toEqual([
      { state: 'ok', from: at(0), to: at(2) },
      { state: 'ok', from: at(3), to: at(4) },
      { state: 'warn', from: at(4), to: at(6) },
    ]);
    expect(within(all, { from: at(1), to: at(5) })).toEqual([
      { state: 'ok', from: at(1), to: at(2) },
      { state: 'ok', from: at(3), to: at(4) },
      { state: 'warn', from: at(4), to: at(5) },
    ]);
  });

  it('are drawn with their state and times', () => {
    const all = stretches({ levels: levels([['2026-09-28T01:00:00.000Z', 'cc']]) }, STARTS_AT);
    expect(stateRuns(all)[1]).toMatchObject({
      colour: 'danger',
      tip: { title: '中断', note: '9/28 09:00 到 9/28 10:00' },
    });
  });
});

describe('a stop’s words', () => {
  const [mailbox, inbox, report] = systemOverview().stops;

  it('say how much went through it, when it last worked, or nothing known', () => {
    expect(stopText(inbox!, 'day', NOW)).toBe('37 封');
    expect(stopText(inbox!, 'week', NOW)).toBe('222 封');
    expect(stopText(report!, 'day', NOW)).toBe('今天 00:10');
    expect(stopText({ ...report!, last_at: '2026-09-28T02:00:00.000Z' }, 'day', NOW)).toBe('9月28日 10:00');
    expect(stopText(mailbox!, 'day', NOW)).toBe('');
    expect(amount(1_300_000_000, '字节')).toBe('1.3 GB');
  });

  it('make a line wider by the logarithm of what went along it', () => {
    const wide = (value: number | null) => linkWidth({ last_day: value, last_week: null }, 'day');
    expect(wide(null)).toBe(2);
    expect(wide(0)).toBe(2);
    expect(wide(9)).toBeCloseTo(4.6);
    expect(wide(9_999)).toBeCloseTo(12.4);
    expect(linkWidth({ last_day: 5, last_week: null }, 'week')).toBe(2);
  });

  it('call a line busy by what a day brings, and still when nothing came or nothing counts it', () => {
    const busy = (value: number | null) => linkBusy({ last_day: value, last_week: null }, 'day');
    expect([busy(null), busy(0), busy(1_000_000)]).toEqual([0, 0, 1]);
    expect(busy(9)).toBeCloseTo(1 / 3.5);
    expect(linkBusy({ last_day: null, last_week: 63 }, 'week')).toBeCloseTo(1 / 3.5);
  });
});

describe('how several apps stand', () => {
  it('puts interruptions first, leaving unknown and unread states out of the problem names', () => {
    const entries = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id }));
    expect(affectedApps(entries, undefined)).toEqual([]);
    expect(affectedApps(entries, ['warning', 'unknown', 'critical', 'ok', 'warning'])).toEqual(['c', 'a', 'e']);
  });
  it('names what is wrong and what is not known, and says all is well only when it is', () => {
    expect(standing(3, undefined)).toBe('3 个');
    expect(standing(3, ['ok', 'link', 'ok'])).toBe('3 个，都正常');
    expect(standing(4, ['critical', 'warning', 'unknown', 'ok'])).toBe('4 个，1 个中断，1 个有小问题，1 个未知');
  });
});

describe('the month’s model cost', () => {
  it('goes on at the pace so far, and says nothing in its first two days', () => {
    expect(cycleDays({ budget_cycle_days: 30, budget_cycle_days_left: 24 })).toEqual({ days: 30, left: 24 });
    expect(cycleDays({ budget_cycle_days: 30 })).toBeNull();
    expect(cycleEnd(12, { days: 30, left: 24 })).toBe(60);
    expect(cycleEnd(3, { days: 31, left: 29.5 })).toBeNull();
  });

  it('names the providers it knows', () => {
    expect(providerName('anthropic')).toBe('Claude');
    expect(providerName('constructor')).toBe('constructor');
  });
});
