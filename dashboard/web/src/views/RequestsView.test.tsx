import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  askedOf,
  dayBins,
  hourBins,
  lanesOf,
  lengthShare,
  requestName,
  serviceName,
  spanName,
  telling,
  timeSpent,
  took,
  totalOf,
  works,
} from '../lib/requests';
import { parseHash, routeHash, type RequestsRoute } from '../router';
import { healthy, NOW } from '../test/fixtures';
import { apiError, freezeClock, instead, json, onlyOnce, PATHS, renderApp, serve } from '../test/harness';
import { keptRequests, MAIL_TRACE, requestCounts, requestWork } from '../test/requests-fixtures';

afterEach(() => {
  vi.useRealTimers();
});

const now = NOW.valueOf();
const { steps } = requestWork().work;

const DAY = 86_400_000;
const asked = (hash: string, at = now) => askedOf(parseHash(hash) as RequestsRoute, at);

describe('the address of 请求追踪', () => {
  it('is what the store is asked, the last 24 full hours at first', () => {
    const at = Date.parse('2026-09-29T17:03:00.000Z');
    expect(asked('#/requests', at)).toMatchObject({
      selector: { start_time: '2026-09-28T18:00:00.000Z' },
      live: true,
    });
    expect(asked('#/requests/time/all/service/todofy/doing/mail.accept/state/failed/took/under_10_s', at)).toEqual({
      selector: { service: 'todofy', operation: 'mail.accept', failed_only: true, duration: 'under_10_s' },
      span: null,
      live: true,
    });
  });

  it('ends a picked day by the browser’s clock (Shanghai in the tests), and a running one not at all', () => {
    expect(asked('#/requests/time/2026-09-20_2026-09-20').selector).toEqual({
      start_time: '2026-09-19T16:00:00.000Z',
      end_time: '2026-09-20T16:00:00.000Z',
    });
    expect(asked('#/requests/time/2026-09-29_2026-09-30').selector).toEqual({
      start_time: '2026-09-28T16:00:00.000Z',
    });
  });

  it('leaves out what it cannot read, and a name without its service', () => {
    const route = parseHash('#/requests/doing/mail.accept/time/yesterday/took/long/state/failed/service');
    expect(route).toEqual({ view: 'requests', state: 'failed' });
    expect(routeHash({ view: 'requests', took: 'under_1_s', service: 'tasks', time: undefined })).toBe(
      '#/requests/service/tasks/took/under_1_s',
    );
  });
});

describe('the counts of a store', () => {
  const start = Date.parse('2026-09-29T00:00:00.000Z');
  const { counts } = requestCounts([], new URLSearchParams(), now);
  const hours = { ...counts, hours_start_time: '2026-09-29T00:00:00.000Z', hourly_counts: [0, 4, 6] };
  const answer = { ...hours, hourly_failed_counts: [0, 0, 1] };

  it('are the browser’s days, two weeks of them at least', () => {
    const { at, to, series } = dayBins(answer, now);
    expect(at).toHaveLength(14);
    expect([to - (at.at(-1) ?? 0), at.every((each) => new Date(each).getHours() === 0)]).toEqual([DAY, true]);
    expect(series.map(({ values }) => values.reduce<number>((sum, each) => sum + (each ?? 0), 0))).toEqual([9, 1]);
  });

  it('are hours for a time as short as a week', () => {
    const span = [start, start + 4 * 3_600_000] as const;
    expect(hourBins(answer, span)?.series.map(({ values }) => values)).toEqual([
      [0, 4, 5, 0],
      [0, 0, 1, 0],
    ]);
    expect(hourBins(answer, null)).toBeNull();
    expect(hourBins(answer, [start, start + 8 * DAY])).toBeNull();
    expect(totalOf(answer, [start, start + 7_200_000])).toEqual({ requests: 4, failed: 0 });
  });
});

describe("a request in the page's words", () => {
  it('says how long it took as short as it can be read', () => {
    expect([0, 0.4, 26.4, 2440, 24_600, 180_000].map(took)).toEqual([
      '0',
      '不到 1 毫秒',
      '26 毫秒',
      '2.44 秒',
      '24.6 秒',
      '3 分钟',
    ]);
  });

  it('names a service by its app, and what it does not know by its own name', () => {
    const { registry } = healthy();
    expect(serviceName(registry, 'mail-hero')).toBe('邮件 › 收件');
    expect(serviceName(registry, 'todofy-core')).toBe('邮件 › 摘要（todofy-core）');
    expect(serviceName(registry, 'nobody')).toBe('nobody');
  });

  it('names a step, a run and a call', () => {
    expect(requestName({ name: 'mail.summarize', step: true })).toBe('写摘要');
    expect(requestName({ name: 'alarm', step: false })).toBe('到点接着做');
    expect(requestName({ name: 'toString', step: true })).toBe('toString');
    const names = telling(steps, 99).shown.map(({ span, within }) => spanName(span, within));
    expect(names).toContain('等 Claude 回答');
    expect(names).toContain('读写文件');
    expect(names).toContain('读写数据库');
    expect(names).toContain('调用别的服务');
  });
});

describe('a page of requests', () => {
  it('puts the steps of one piece of work together, from the first to the end of the last', () => {
    const [mail] = works(keptRequests(now).slice(0, 12));
    expect(mail).toMatchObject({ ms: 5550, failed: false, stumbled: false });
    expect(mail?.did).toEqual(['收信', '解析邮件', '投递邮件', '收下邮件', '写摘要']);
    expect(mail?.first.name).toBe('mail.receive');
  });

  it('draws tenfold as long one step wider, five minutes at the most', () => {
    expect([0.2, 1, 300_000, 9_000_000].map(lengthShare)).toEqual([0, 0, 1, 1]);
    expect(lengthShare(1000) - lengthShare(100)).toBeCloseTo(lengthShare(100) - lengthShare(10));
  });
});

describe('one piece of work', () => {
  it('has a lane for each service and provider, with the waits between its steps', () => {
    const lanes = lanesOf(steps);
    expect(lanes.map(({ name, outside }) => [name, outside])).toEqual([
      ['mail-hero', false],
      ['todofy', false],
      ['todofy-core', false],
      ['model-router', false],
      ['anthropic', true],
    ]);
    const waits = lanes.flatMap(({ pieces }) => pieces.filter(({ kind }) => kind === 'wait'));
    expect(waits.map(({ from, to }) => to - from)).toEqual([1000, 1003, 982]);
  });

  it('spends its time in line, outside and in our own code, which add up', () => {
    const spent = timeSpent(steps);
    expect(spent).toEqual({ wait: 2985, outside: 2310, own: 255 });
    expect(spent.wait + spent.outside + spent.own).toBe(5550);
  });

  it('keeps every step and failure when it draws only some of the calls', () => {
    const broken = requestWork({ failed: true }).work.steps;
    const { shown, hidden } = telling(broken, 6);
    expect(hidden).toBe(7);
    expect(shown.filter(({ span }) => span.depth === 0)).toHaveLength(4);
    expect(shown.some(({ span }) => span.target === 'anthropic' && span.failed)).toBe(true);
  });
});

describe('请求追踪', () => {
  const region = (name: string | RegExp) => screen.findByRole('region', { name });

  it('shows the last 24 hours: how many, which services, how long, and one line each', async () => {
    freezeClock();
    const calls = serve(healthy());
    renderApp('#/requests');
    expect(await region('一共多少次')).toHaveTextContent(/9\/29 02:00 – 9\/30 02:00，\d+ 次/);
    expect(screen.getByRole('heading', { level: 1, name: '请求追踪' })).toBeInTheDocument();
    for (const name of ['哪个服务', '用了多久', '每一次']) expect(await region(name)).toBeInTheDocument();
    const list = await region('每一次');
    const mails = await within(list).findAllByRole('button', { name: /收件.*收信、解析邮件.*5.55 秒/ });
    expect(mails.length).toBeGreaterThan(0);
    const read = calls.filter(({ path }) => /request(s|Counts)\?/.test(path)).map(({ path }) => path);
    expect(read).toHaveLength(2);
    for (const path of read) expect(path).toMatch(/selector\.start_time=2026-09-28T18/);
    expect(read.join()).not.toMatch(/end_time=/);
  });

  const operation = '#/requests/time/7d/service/todofy/doing/mail.accept';
  const chosen = '只看：邮件 › 摘要，收下邮件';

  it('narrows to a service and what it did, in both the address and list', async () => {
    freezeClock();
    const user = userEvent.setup();
    serve(healthy());
    renderApp('#/requests/time/7d');
    await user.click(within(await region('哪个服务')).getByRole('button', { name: /^另外 \d+ 个$/ }));
    await user.click(within(await region('哪个服务')).getByRole('button', { name: /摘要，/ }));
    await user.click(within(await region(/做了什么$/)).getByRole('button', { name: /收下邮件/ }));
    expect(window.location.hash).toBe(operation);
    await waitFor(async () => expect(await region('每一次')).toHaveTextContent(chosen));
  });

  it('reopens that operation, narrows by duration and failure, then clears the filters', async () => {
    freezeClock();
    const user = userEvent.setup();
    serve(healthy());
    renderApp(operation);
    await waitFor(async () => expect(await region('每一次')).toHaveTextContent(chosen));
    await user.click(within(await region('用了多久')).getByRole('button', { name: /10 到 100 毫秒/ }));
    const list = await region('每一次');
    await waitFor(() => expect(list).toHaveTextContent('只看：邮件 › 摘要，收下邮件，10 到 100 毫秒'));
    await user.click(within(list).getByRole('button', { name: '失败' }));
    expect(window.location.hash).toMatch(/state\/failed\/took\/under_100_ms$/);
    expect(await within(list).findByText('没有这样的请求。')).toBeInTheDocument();
    await user.click(within(list).getByRole('button', { name: '去掉条件' }));
    expect(window.location.hash).toBe('#/requests/time/7d');
    expect(await region('哪个服务')).toBeInTheDocument();
  });

  it('chooses the time, and goes on to older pages', async () => {
    freezeClock();
    const user = userEvent.setup();
    const calls = serve(healthy());
    renderApp('#/requests');
    await user.click(within(await region('一共多少次')).getByRole('button', { name: '全部' }));
    expect(window.location.hash).toBe('#/requests/time/all');
    const list = await region('每一次');
    const before = (await within(list).findAllByRole('button', { name: /毫秒|秒/ })).length;
    await user.click(await within(list).findByRole('button', { name: '再往前看' }));
    await waitFor(() =>
      expect(within(list).getAllByRole('button', { name: /毫秒|秒/ }).length).toBeGreaterThan(before),
    );
    expect(calls.some(({ path }) => path.includes('page_token=25') && !path.includes('start_time'))).toBe(true);
  });

  it('goes on by itself past a page that only names the next day', async () => {
    freezeClock();
    const [first] = keptRequests(now);
    if (first === undefined) throw new Error('no synthetic request');
    serve({
      ...healthy(),
      requestPage: (query) =>
        query.get('page_token') === 'next'
          ? { requests: [first], next_page_token: '' }
          : { requests: [], next_page_token: 'next' },
    });
    renderApp('#/requests/time/all');
    expect(await within(await region('每一次')).findByRole('button', { name: /收信|写摘要/ })).toBeInTheDocument();
  });

  it('asks once for a next page that fails, and leaves the next try to the reader', async () => {
    freezeClock();
    serve(healthy());
    const calls = instead(PATHS.requests, (call) =>
      call.path.includes('page_token=next')
        ? apiError(409, 'aborted', '读取失败')
        : json({ requests: [], next_page_token: 'next' }),
    );
    const failed = () => calls.filter(({ path }) => path.includes('page_token=next')).length;
    renderApp('#/requests/time/all');
    const list = await region('每一次');
    expect(await within(list).findByRole('alert')).toHaveTextContent('读不到：读取失败');
    await userEvent.click(within(list).getByRole('button', { name: '再往前看' }));
    await waitFor(() => expect(within(list).getByRole('button', { name: '再往前看' })).toBeInTheDocument());
    // Long enough for a page that asks again by itself to ask many times.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(failed()).toBe(2);
  });

  it('says that the counts could not be read again, and how old the ones shown are, in the header too', async () => {
    freezeClock();
    const base = healthy();
    const home = { ...base.home, refresh: { ...base.home.refresh, next_refresh_at: NOW.toISOString() } };
    serve({ ...base, home });
    instead(
      PATHS.requestCounts,
      onlyOnce(() => requestCounts(keptRequests(now), new URLSearchParams(), now)),
    );
    renderApp('#/requests');
    const list = await region('每一次');
    const refresh = screen.getByRole('button', { name: '刷新' });
    // Just read, whatever the age of Home's last tick.
    expect(refresh).toHaveAccessibleDescription(/^数据 ?刚刚$/);
    await userEvent.click(refresh);
    expect(await screen.findByText(/自动更新失败：读取失败/)).toHaveTextContent('下面显示的是 刚刚 的数据。');
    expect(list).toBeInTheDocument();
  });

  it('opens a line as a timeline, by service or by step', async () => {
    freezeClock();
    const user = userEvent.setup();
    const calls = serve(healthy());
    renderApp('#/requests');
    const list = await region('每一次');
    const [mail] = await within(list).findAllByRole('button', { name: /收信、解析邮件.*5.55 秒/ });
    if (mail === undefined) throw new Error('no synthetic mail');
    await user.click(mail);
    const opened = await screen.findByRole('dialog', { name: /收信/ });
    expect(await within(opened).findByText(/5.55 秒走完，5 步，经过 4 个服务/)).toBeInTheDocument();
    expect(within(opened).getByText('时间花在哪')).toBeInTheDocument();
    expect(calls.some(({ path }) => path.includes(`requestWorks/${MAIL_TRACE}`))).toBe(true);
    await user.click(within(opened).getByRole('button', { name: '每一步' }));
    expect(within(opened).getByRole('group', { name: '这件事的每一步' })).toBeInTheDocument();
  });

  it('says what failed and where', async () => {
    freezeClock();
    const user = userEvent.setup();
    serve({ ...healthy(), requestWork: requestWork({ failed: true }) });
    renderApp('#/requests/time/7d/state/failed');
    const list = await region('每一次');
    const [line] = await within(list).findAllByRole('button', { name: /毫秒|秒/ });
    if (line === undefined) throw new Error('nothing failed');
    await user.click(line);
    expect(await within(await screen.findByRole('dialog')).findByText('失败，回答 529')).toBeInTheDocument();
  });

  it('says so when the store has nothing or does not answer', async () => {
    freezeClock();
    serve({ ...healthy(), requests: [] });
    const page = renderApp('#/requests');
    expect(await screen.findByText('没有这样的请求。')).toBeInTheDocument();
    expect(screen.getByText('这段时间没有。')).toBeInTheDocument();
    page.unmount();
    serve({ ...healthy(), requests: null });
    renderApp('#/requests');
    expect(await screen.findByRole('alert')).toHaveTextContent('读不到请求记录');
  });
});
