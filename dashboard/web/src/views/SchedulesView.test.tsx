import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ScheduledRun, ScheduledTask } from '@ziyixi/proto/assistant/records/v1/records_service_wire';
import { dayCell, everyText, kindOf, nextWords, reasonOf, sinceDone, span, whenNext } from '../lib/schedules';
import { healthy, NOW } from '../test/fixtures';
import { freezeClock, instead, json, onlyOnce, PATHS, pending, renderApp, serve, shellRead } from '../test/harness';
import { reminderOf, schedulesView, silentSchedulesView, sortedSchedulesView, YEARLY } from '../test/records-fixtures';

afterEach(() => {
  vi.useRealTimers();
});

const HOUR = 3_600_000;
const now = NOW.valueOf();

function task(name: string): ScheduledTask {
  const found = schedulesView(now).registry.tasks.find((each) => each.task === name);
  if (found === undefined) throw new Error(`no synthetic task ${name}`);
  return found;
}

const RUN: ScheduledRun = {
  due_at: '2026-09-29T08:00:00.000Z',
  state: 'done',
  made_up: false,
  starts: 1,
  started_at: '2026-09-29T08:01:00.000Z',
  finished_at: '2026-09-29T08:09:00.000Z',
  code: null,
};

describe("a scheduled run in the page's words", () => {
  it('is on time, made up, missed, owed, running or still to come', () => {
    const kind = (state: ScheduledRun['state'], made_up = false) => kindOf({ state, made_up });
    expect([kind('done'), kind('done', true), kind('owed'), kind('running'), kind('waiting')]).toEqual([
      'ok',
      'back',
      'owed',
      'running',
      'later',
    ]);
    // Not done is missed, however it ended: only the task's own word counts.
    expect([kind('missed'), kind('unfinished'), kind('failed')]).toEqual(['missed', 'missed', 'missed']);
  });

  it('says what went wrong first', () => {
    const reason = (patch: Partial<ScheduledRun>) => reasonOf({ ...RUN, ...patch });
    expect(reason({})).toBeNull();
    expect(reason({ state: 'waiting', starts: 0 })).toBeNull();
    expect(reason({ made_up: true })).toBe('not_started');
    expect(reason({ made_up: true, starts: 2 })).toBe('not_finished');
    expect(reason({ state: 'owed', starts: 0 })).toBe('not_started');
    expect(reason({ state: 'unfinished' })).toBe('not_finished');
    expect(reason({ state: 'failed', code: 'source_unavailable' })).toBe('said_failed');
  });
});

describe('a scheduled task', () => {
  it('names its time in the browser’s clock (Shanghai in the tests)', () => {
    expect(everyText(task('morning'))).toBe('每天 23:30');
    expect(everyText(task('round'))).toBe('每天 02:30、13:30');
    expect(everyText(task('pulse'))).toBe('每天 5 次');
    expect(everyText(task('midweek'))).toBe('每周四 11:52');
    expect(everyText(task('monthly'))).toBe('每月 2 日 01:30');
    expect(everyText({ ...task('morning'), next_at: null, upcoming: [] })).toBe('停了');
    expect(whenNext('2026-09-29T17:30:00.000Z', now)).toBe('今天 01:30');
    expect(whenNext('2026-10-09T17:30:00.000Z', now)).toBe('10/10 01:30');
  });

  it('names several weekdays, a day of the year and a single time, and leaves what it cannot read', () => {
    // 09:00 in Los Angeles is the next day in Shanghai.
    const weekdays = (field: string) =>
      everyText({
        ...task('midweek'),
        cron: `0 9 * * ${field}`,
        time_zone: 'America/Los_Angeles',
        next_at: '2026-09-30T16:00:00.000Z',
      });
    expect(weekdays('3')).toBe('每周四 00:00');
    expect(weekdays('1,4')).toBe('每周二、周五 00:00');
    expect(weekdays('1-5')).toBe('周二到周六 00:00');
    expect(weekdays('5-0')).toBe('每周一、周六、周日 00:00');
    expect(weekdays('1#2')).toBe('0 9 * * 1#2');
    // Several times on such a day are not told as one.
    for (const cron of ['0 9,18 * * 1-5', '0 9-17/2 * * 1-5', '*/30 9 * * 3', '0 9,18 1 * *', '0 9,18 1 3 *'])
      expect(everyText({ ...task('midweek'), cron })).toBe(cron);
    const yearly = schedulesView(now, 28, [YEARLY]).registry.tasks[0] as ScheduledTask;
    expect(everyText(yearly)).toBe('每年 3/1 23:30');
    expect(everyText({ ...yearly, cron: '30 15 1 3,9 *' })).toBe('30 15 1 3,9 *');
    const reminder = reminderOf({ task: 'call', name: '打电话', inMinutes: 24 * 60 }, now);
    expect(everyText(reminder)).toBe('10/1 01:00，只这一次');
  });

  it('says of a reminder when it comes, and afterwards how it went', () => {
    const at = (inMinutes: number, patch: Partial<ScheduledTask> = {}, missed = false) =>
      nextWords({ ...reminderOf({ task: 'call', name: '打电话', inMinutes, missed }, now), ...patch }, now);
    expect(at(30)).toBe('今天 01:30');
    expect(at(-30)).toBe('今天 00:30 提醒过');
    expect(at(-3 * 24 * 60)).toBe('9/27 01:00 提醒过');
    expect(at(-30, {}, true)).toBe('漏了');
    expect(at(30, { enabled: false, next_at: null })).toBe('取消了');
    const due: ScheduledRun = { ...RUN, state: 'waiting', starts: 0, started_at: null, finished_at: null };
    expect(at(-5, { enabled: true, runs: [due] })).toBe('到点了，还没提醒');
    expect(nextWords(task('morning'), now)).toBe('今天 23:30');
  });

  it('is unknown before it first reported, never fine and never missed', () => {
    const [silent] = silentSchedulesView(now).registry.tasks;
    expect(dayCell(silent as ScheduledTask, now - 48 * HOUR)).toEqual({ state: 'unknown', text: '还没有记录' });
    expect(dayCell(task('weekly'), new Date(2026, 8, 25).valueOf())).toEqual({ state: 'idle', text: '这天不用跑' });
    expect(dayCell(task('pulse'), new Date(2026, 8, 25).valueOf()).state).toBe('danger');
  });

  it('may go without being done until its next time is too late to make up', () => {
    const done = { ...task('morning'), runs: [RUN], last_done_at: RUN.finished_at };
    const next = { ...done, next_at: '2026-09-30T08:00:00.000Z', valid_minutes: 120 };
    // Done at 08:09; the next one must be done by 10:00 the day after.
    const { since, most } = sinceDone(next, now);
    expect([span(since ?? 0), span(most ?? 0)]).toEqual(['8.9 小时', '26 小时']);
    // A time it missed since then does not move the limit.
    const missed: ScheduledRun = { ...RUN, due_at: '2026-09-29T12:00:00.000Z', state: 'missed' };
    expect(sinceDone({ ...next, runs: [RUN, missed] }, now).most).toBe(
      Date.parse(missed.due_at) + 2 * HOUR - Date.parse(RUN.finished_at ?? ''),
    );
    expect(sinceDone({ ...next, last_done_at: null }, now)).toEqual({ since: null, most: null });
  });
});

describe('定时任务', () => {
  it('only reads the selected task body on opening and renders it as plain text', async () => {
    freezeClock();
    serve(healthy());
    const text = '<img src=x>\nSynthetic task instructions.';
    const calls = instead('/api/v1/schedulesView:queryTaskText', () => json({ text }));
    renderApp('#/schedules');
    const user = userEvent.setup();
    const since = await screen.findByRole('region', { name: '离上次真正做成多久' });
    expect(calls.some((call) => call.path.includes('queryTaskText'))).toBe(false);
    await user.click(within(since).getByRole('button', { name: /上午检查/ }));
    const detail = await screen.findByRole('dialog', { name: '上午检查' });
    const prompt = await within(detail).findByText(/Synthetic task instructions/u);
    expect(prompt.textContent).toBe(text);
    expect(prompt.querySelector('img')).toBeNull();
    expect(
      calls.filter((call) => call.path.includes('queryTaskText')).map(({ method, path }) => [method, path]),
    ).toEqual([['GET', '/api/v1/schedulesView:queryTaskText?task=check']]);
    await user.click(within(detail).getByRole('button', { name: '关闭' }));
    expect(screen.queryByText(/Synthetic task instructions/u)).toBeNull();
  });

  it.each([
    [200, '这个任务还没有保存执行内容。'],
    [409, '暂时读不到执行内容。'],
  ] as const)('keeps a missing text distinct from a failed read (%i)', async (status, words) => {
    freezeClock();
    serve(healthy());
    instead('/api/v1/schedulesView:queryTaskText', () => json({}, status));
    renderApp('#/schedules');
    const since = await screen.findByRole('region', { name: '离上次真正做成多久' });
    await userEvent.click(within(since).getByRole('button', { name: /上午检查/ }));
    const detail = await screen.findByRole('dialog', { name: '上午检查' });
    expect(await within(detail).findByText(words)).toBeVisible();
    expect(within(detail).getByText('怎么登记的')).toBeVisible();
  });

  it('separates channels sharing a time and filters the whole page and detail', async () => {
    freezeClock();
    const schedules = schedulesView(now);
    const check = task('check');
    const tasks = [
      { ...check, channel: 'Team_A-1' },
      { ...check, task: 'other', channel: 'B', name: '午间检查' },
      task('morning'),
    ];
    serve({ ...healthy(), schedules: { ...schedules, registry: { ...schedules.registry, tasks } } });
    instead('/api/v1/schedulesView:queryTaskText', ({ path }) =>
      json({ text: path.endsWith('task=check') ? 'First instructions' : 'Other instructions' }),
    );
    renderApp('#/schedules');
    const user = userEvent.setup();
    const choose = async (name: string) => {
      await user.click(await screen.findByRole('button', { name: /频道/u }));
      await user.click(await screen.findByRole('option', { name }));
    };
    expect(await screen.findByText('3 个，都是助理的')).toBeInTheDocument();
    const timeline = within(screen.getByRole('region', { name: '今天跑了哪些' }));
    // All come every day, so the lanes stand together by channel, not by category.
    expect(timeline.getByText('Team_A-1')).toBeInTheDocument();
    expect(timeline.getByText('B')).toBeInTheDocument();
    const since = screen.getByRole('region', { name: '离上次真正做成多久' });
    expect(within(since).getByRole('button', { name: /上午检查.*Team_A-1/u })).toBeVisible();
    expect(within(since).getByRole('button', { name: /午间检查.*B/u })).toBeVisible();
    await choose('Team_A-1');
    expect(await screen.findByText('1 个，都是助理的')).toBeVisible();
    expect(screen.queryByRole('button', { name: /午间检查/u })).toBeNull();
    await user.click(within(since).getByRole('button', { name: /上午检查/u }));
    const dialog = await screen.findByRole('dialog', { name: '上午检查' });
    expect(within(dialog).getByText('频道')).toBeVisible();
    expect(within(dialog).getByText('Team_A-1')).toBeVisible();
    expect(await within(dialog).findByText('First instructions')).toBeVisible();
    await user.click(within(dialog).getByRole('button', { name: '关闭' }));
    await choose('B');
    await user.click(within(since).getByRole('button', { name: /午间检查/u }));
    const second = await screen.findByRole('dialog', { name: '午间检查' });
    expect(await within(second).findByText('Other instructions')).toBeVisible();
    expect(within(second).queryByText('First instructions')).toBeNull();
    await user.click(within(second).getByRole('button', { name: '关闭' }));
    await choose('全部频道');
    expect(await screen.findByText('3 个，都是助理的')).toBeVisible();
    await choose('未标明频道');
    expect(within(since).getByRole('button', { name: /早间汇总/u })).toBeVisible();
    expect(within(since).queryByRole('button', { name: /上午检查/u })).toBeNull();
  });

  it('shows one category at a time, each at an address of its own', async () => {
    freezeClock();
    serve({ ...healthy(), schedules: sortedSchedulesView(now) });
    renderApp('#/schedules');
    const user = userEvent.setup();
    const kinds = await screen.findByRole('navigation', { name: '分类' });
    expect(
      within(kinds)
        .getAllByRole('link')
        .map((link) => link.textContent),
    ).toEqual(['全部11', '每天5', '每周2', '每月1', '每年1', '一次性提醒2']);
    // Everything together is grouped by category.
    const today = within(screen.getByRole('region', { name: '今天跑了哪些' }));
    for (const group of ['每天', '每周', '每月', '每年', '一次性提醒'])
      expect(today.getByText(group)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /频道/u })).toBeNull();

    await user.click(within(kinds).getByRole('link', { name: /每周/u }));
    expect(window.location.hash).toBe('#/schedules/weekly');
    const weeks = await screen.findByRole('region', { name: '最近四周和下一次' });
    expect(within(weeks).getByText('周三提醒')).toBeInTheDocument();
    expect(within(weeks).queryByText('早间汇总')).toBeNull();
    expect(screen.getByText('2 个')).toBeInTheDocument();
    expect(within(kinds).getByRole('link', { name: /每周/u })).toHaveAttribute('aria-current', 'page');

    await user.click(within(kinds).getByRole('link', { name: /每天/u }));
    expect(await screen.findByText('5 个，都是助理的')).toBeInTheDocument();
    expect(screen.queryByText('每周小结')).toBeNull();
  });

  it('shows the reminders to come and those that are over, each with how it went', async () => {
    freezeClock();
    serve({ ...healthy(), schedules: sortedSchedulesView(now) });
    instead('/api/v1/schedulesView:queryTaskText', () => json({}));
    renderApp('#/schedules/once');
    const user = userEvent.setup();
    const board = await screen.findByRole('region', { name: '一次性提醒' });
    expect(within(board).getByText('等着')).toBeInTheDocument();
    expect(within(board).getByText('过去了')).toBeInTheDocument();
    expect(screen.getByText('周五 02:00 给修车行回电话')).toBeInTheDocument();
    await user.click(within(board).getAllByRole('button', { name: /给修车行回电话/u })[0] as Element);
    const waiting = await screen.findByRole('dialog', { name: '给修车行回电话' });
    expect(within(waiting).getByText('周五 02:00 提醒，只这一次。')).toBeVisible();
    expect(await within(waiting).findByText('只有标题，没有另写内容。')).toBeVisible();
    expect(within(waiting).queryByText('最近几次')).toBeNull();
    await user.click(within(waiting).getByRole('button', { name: '关闭' }));
    await user.click(within(board).getAllByRole('button', { name: /寄出表格/u })[0] as Element);
    const missed = await screen.findByRole('dialog', { name: '寄出表格' });
    expect(within(missed).getByText(/的提醒：到点没开始。$/u)).toBeVisible();
  });

  it('tells a reminder that is just due, told early or set again from one that is over', async () => {
    freezeClock();
    const due = { ...RUN, due_at: new Date(now - 5 * 60_000).toISOString() };
    const early = { ...RUN, due_at: new Date(now + 3 * 60_000).toISOString() };
    const waiting: ScheduledRun = { ...due, state: 'waiting', starts: 0, started_at: null, finished_at: null };
    const told = { enabled: false, next_at: null, upcoming: [] };
    const tasks = [
      { ...reminderOf({ task: 'due', name: '关火', inMinutes: -5 }, now), enabled: true, runs: [waiting] },
      { ...reminderOf({ task: 'early', name: '出门', inMinutes: 3 }, now), ...told, runs: [early] },
      { ...reminderOf({ task: 'again', name: '吃药', inMinutes: 60 }, now), runs: [due] },
      { ...reminderOf({ task: 'off', name: '买菜', inMinutes: 30 }, now), ...told },
    ];
    const schedules = schedulesView(now);
    serve({ ...healthy(), schedules: { ...schedules, registry: { ...schedules.registry, tasks } } });
    instead('/api/v1/schedulesView:queryTaskText', () => json({}));
    renderApp('#/schedules/once');
    const user = userEvent.setup();
    const board = await screen.findByRole('region', { name: '一次性提醒' });
    // Two were told: the early one, and the one that comes again.
    expect(screen.getByText('最近四周提醒过').parentElement).toHaveTextContent('2 个');
    expect(within(board).queryByText('买菜')).toBeNull();
    for (const [name, words] of [
      ['关火', '9/30 00:55 的提醒：到点了，还没提醒。'],
      ['出门', '9/30 01:03 的提醒：16:01 开始，16:09 做完。'],
      ['吃药', '今天 02:00 提醒，只这一次。'],
    ] as const) {
      await user.click(within(board).getAllByRole('button', { name: new RegExp(name, 'u') })[0] as Element);
      const dialog = await screen.findByRole('dialog', { name });
      expect(within(dialog).getByText(words)).toBeVisible();
      await user.click(within(dialog).getByRole('button', { name: '关闭' }));
    }
  });

  it('counts what was due of the tasks it shows, not of a stopped one', async () => {
    freezeClock();
    const schedules = schedulesView(now);
    const missed: ScheduledRun = { ...RUN, state: 'missed', starts: 0, started_at: null, finished_at: null };
    const stopped = { ...task('weekly'), task: 'old', name: '旧的小结', enabled: false, next_at: null, upcoming: [] };
    const tasks = [
      { ...task('weekly'), runs: [RUN, { ...missed, due_at: '2026-09-22T08:00:00.000Z' }] },
      { ...stopped, runs: [missed] },
    ];
    serve({ ...healthy(), schedules: { ...schedules, registry: { ...schedules.registry, tasks } } });
    renderApp('#/schedules/weekly');
    expect((await screen.findByText('最近四周该跑')).parentElement).toHaveTextContent('2 次');
    expect(screen.getByText('最近 28 天，1 次')).toBeInTheDocument();
  });

  it.each([
    ['yearly', '没有每年跑的任务。'],
    ['once', '没有一次性的提醒。对助理说「周五下午三点提醒我……」，就会记在这里。'],
  ])('says so when a category is empty (%s)', async (rhythm, words) => {
    freezeClock();
    serve(healthy());
    renderApp(`#/schedules/${rhythm}`);
    expect(await screen.findByText(words)).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: '分类' })).toBeInTheDocument();
  });

  it('names a channel that is only an id by its tasks', async () => {
    freezeClock();
    const schedules = schedulesView(now);
    const id = 'chan_0123456789abcdefghijklmn';
    // Neither a reminder nor one that is over names it, whatever their order.
    const reminders = [60, -60].map((inMinutes) =>
      reminderOf({ task: `r${inMinutes}`, name: `提醒 ${inMinutes}`, inMinutes }, now),
    );
    const tasks = [...reminders, ...schedules.registry.tasks].map((each) =>
      each.task === 'weekly' ? { ...each, channel: 'other_0123456789abcdefghi' } : { ...each, channel: id },
    );
    serve({ ...healthy(), schedules: { ...schedules, registry: { ...schedules.registry, tasks } } });
    renderApp('#/schedules');
    await userEvent.click(await screen.findByRole('button', { name: /频道/u }));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      '全部频道',
      '早间汇总等 8 个',
      '每周小结',
    ]);
    expect(screen.queryByText(new RegExp(id, 'u'))).toBeNull();
  });

  it('shows what ran today, and opens a task and a day in one window', async () => {
    freezeClock();
    serve(healthy());
    renderApp('#/schedules');
    expect(await screen.findByText('8 个，都是助理的')).toBeInTheDocument();
    const steps = screen.getByRole('list', { name: '一次运行怎么走' });
    expect(within(steps).getAllByRole('listitem')).toHaveLength(4);
    const user = userEvent.setup();
    const since = screen.getByRole('region', { name: '离上次真正做成多久' });
    await user.click(within(since).getByRole('button', { name: /上午检查/ }));
    const window_ = await screen.findByRole('dialog', { name: '上午检查' });
    expect(within(window_).getByText('到点后 9.7 小时')).toBeInTheDocument();
    expect(within(window_).getByText('怎么登记的')).toBeInTheDocument();
    await user.click(within(window_).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const count = screen.getByRole('region', { name: '每天跑几次' });
    await user.click(within(count).getAllByRole('button').at(-1) as Element);
    expect(await screen.findByRole('dialog', { name: '9/30 这一天' })).toBeInTheDocument();
  });

  it('says plainly that nothing is known yet, that nothing is registered, or that the read failed', async () => {
    freezeClock();
    serve({ ...healthy(), schedules: silentSchedulesView(now) });
    const first = renderApp('#/schedules');
    expect(await screen.findByText('还没报到过', { exact: false })).toBeInTheDocument();
    expect(screen.getAllByText('还没有记录').length).toBeGreaterThan(0);
    first.unmount();
    serve({ ...healthy(), schedules: schedulesView(now, 28, []) });
    const second = renderApp('#/schedules');
    expect(await screen.findByText('还没有登记任何定时任务。')).toBeInTheDocument();
    second.unmount();
    serve({ ...healthy(), schedules: null });
    renderApp('#/schedules');
    expect(await screen.findByRole('alert')).toHaveTextContent('读不到定时任务的登记：读取失败');
    serve(healthy());
    await userEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('8 个，都是助理的')).toBeInTheDocument();
  });

  it('shows that it is reading, never an empty page', async () => {
    freezeClock();
    serve(healthy());
    instead(PATHS.schedules, pending);
    renderApp('#/schedules');
    await shellRead();
    expect(screen.getByText('正在加载')).toBeInTheDocument();
  });

  it('says that the registry could not be read again, and how old the one shown is, in the header too', async () => {
    freezeClock();
    const base = healthy();
    serve({ ...base, home: { ...base.home, refresh: { ...base.home.refresh, next_refresh_at: NOW.toISOString() } } });
    instead(
      PATHS.schedules,
      onlyOnce(() => schedulesView(now - 5 * HOUR)),
    );
    renderApp('#/schedules');
    expect(await screen.findByText('8 个，都是助理的')).toBeInTheDocument();
    const refresh = screen.getByRole('button', { name: '刷新' });
    expect(refresh).toHaveAccessibleDescription(/^数据 ?5小时前$/);
    expect(screen.queryByText(/自动更新失败/)).toBeNull();
    await userEvent.click(refresh);
    expect(await screen.findByText(/自动更新失败：读取失败/)).toHaveTextContent('下面显示的是 5小时前 的数据。');
    expect(screen.getByText('8 个，都是助理的')).toBeInTheDocument();
  });
});
