import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ScheduledRun, ScheduledTask } from '@ziyixi/proto/assistant/records/v1/records_service_wire';
import { dayCell, everyText, kindOf, reasonOf, sinceDone, span, whenNext } from '../lib/schedules';
import { healthy, NOW } from '../test/fixtures';
import { freezeClock, instead, json, onlyOnce, PATHS, pending, renderApp, serve, shellRead } from '../test/harness';
import { schedulesView, silentSchedulesView } from '../test/records-fixtures';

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
    await choose('全部');
    expect(await screen.findByText('3 个，都是助理的')).toBeVisible();
    await choose('未标明频道');
    expect(within(since).getByRole('button', { name: /早间汇总/u })).toBeVisible();
    expect(within(since).queryByRole('button', { name: /上午检查/u })).toBeNull();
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
