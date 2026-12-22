import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  distinct,
  lanesOf,
  requestName,
  serviceName,
  spanName,
  stretchOf,
  telling,
  timeSpent,
  took,
  works,
} from '../lib/requests';
import { healthy, NOW } from '../test/fixtures';
import { freezeClock, renderApp, serve } from '../test/harness';
import { MAIL_TRACE, requestsView, requestTrace } from '../test/requests-fixtures';

afterEach(() => {
  vi.useRealTimers();
});

const now = NOW.valueOf();
const { steps } = requestTrace().work;

describe('a stretch of time', () => {
  it('is the last 24 full hours, or a day by the browser’s clock (Shanghai in the tests)', () => {
    expect(stretchOf('', Date.parse('2026-09-29T17:03:00.000Z'))).toEqual({ start: '2026-09-28T18:00:00.000Z' });
    expect(stretchOf('2026-09-20', now)).toEqual({
      start: '2026-09-19T16:00:00.000Z',
      end: '2026-09-20T16:00:00.000Z',
    });
  });

  it('has no end while the day is not over', () => {
    expect(stretchOf('2026-09-30', Date.parse('2026-09-29T17:03:00.000Z'))).toEqual({
      start: '2026-09-29T16:00:00.000Z',
    });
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

describe('the requests of a stretch', () => {
  it('counts a run and the step inside it once', () => {
    const [step] = requestsView(now).steps.requests;
    if (step === undefined) throw new Error('no synthetic step');
    const run = { ...step, name: 'fetch', step: false };
    expect(distinct([run, step])).toEqual([step]);
    expect(distinct([step, run])).toEqual([step]);
    expect(distinct([run, { ...run, service: 'tasks' }])).toHaveLength(2);
  });

  it('puts the steps of one piece of work together, from the first to the end of the last', () => {
    const [mail] = works(requestsView(now).steps.requests);
    expect(mail).toMatchObject({ steps: 5, ms: 5550, failed: false });
    expect(mail?.first.name).toBe('mail.receive');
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
    const broken = requestTrace({ failed: true }).work.steps;
    const { shown, hidden } = telling(broken, 6);
    expect(hidden).toBe(7);
    expect(shown.filter(({ span }) => span.depth === 0)).toHaveLength(4);
    expect(shown.some(({ span }) => span.target === 'anthropic' && span.failed)).toBe(true);
  });
});

describe('请求', () => {
  it('shows the last 24 hours: counts, services, lists and days', async () => {
    freezeClock();
    const calls = serve(healthy());
    renderApp('#/requests');
    expect(await screen.findByRole('region', { name: '每个服务每小时跑了多少次' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: '请求追踪' })).toBeInTheDocument();
    for (const name of ['一个个看', '每天多少次', '每个服务通常多久'])
      expect(screen.getByRole('region', { name })).toBeInTheDocument();
    const asked = calls.filter(({ path }) => path.includes('requestsView'));
    expect(asked).toHaveLength(1);
    expect(asked[0]?.path).toMatch(/start_time=/);
    expect(asked[0]?.path).not.toMatch(/end_time=/);
  });

  it('opens a request as a timeline, by service or by step', async () => {
    freezeClock();
    const user = userEvent.setup();
    const calls = serve(healthy());
    renderApp('#/requests');
    const list = await screen.findByRole('region', { name: '一个个看' });
    await user.click(within(list).getByRole('button', { name: '最近' }));
    await user.click(within(list).getByRole('button', { name: /收信/ }));
    const window = await screen.findByRole('dialog', { name: /收信/ });
    expect(await within(window).findByText(/5.55 秒走完，5 步，经过 4 个服务/)).toBeInTheDocument();
    expect(within(window).getByText('时间花在哪')).toBeInTheDocument();
    expect(calls.some(({ path }) => path.includes(`requestTraces/${MAIL_TRACE}`))).toBe(true);
    await user.click(within(window).getByRole('button', { name: '每一步' }));
    expect(within(window).getByRole('group', { name: '这件事的每一步' })).toBeInTheDocument();
  });

  it('says what failed and where', async () => {
    freezeClock();
    const user = userEvent.setup();
    serve({ ...healthy(), requestTrace: requestTrace({ failed: true }) });
    renderApp('#/requests');
    const list = await screen.findByRole('region', { name: '一个个看' });
    await user.click(within(list).getByRole('button', { name: '失败' }));
    await user.click(within(list).getByRole('button', { name: /网页监视/ }));
    const window = await screen.findByRole('dialog', { name: /网页监视/ });
    expect(await within(window).findByText('失败，回答 529')).toBeInTheDocument();
  });

  it('opens a service, then one of its hours in the same window', async () => {
    freezeClock();
    const user = userEvent.setup();
    const calls = serve(healthy());
    renderApp('#/requests');
    const usual = await screen.findByRole('region', { name: '每个服务通常多久' });
    await user.click(within(usual).getByRole('button', { name: /模型路由/ }));
    const window = await screen.findByRole('dialog', { name: '模型路由' });
    expect(within(window).getByText('失败的和最慢的')).toBeInTheDocument();
    const hours = within(window).getByRole('group', { name: '每小时多少次' });
    const [hour] = within(hours).getAllByRole('button');
    if (hour === undefined) throw new Error('no hour to pick');
    await user.click(hour);
    expect(await within(window).findByText(/起一小时，失败的和最慢的/)).toBeInTheDocument();
    expect(calls.some(({ path }) => path.includes('requestsView') && path.includes('end_time='))).toBe(true);
  });

  it('says so when the store has nothing or does not answer', async () => {
    freezeClock();
    const empty = requestsView(now);
    serve({
      ...healthy(),
      requests: {
        ...empty,
        days: { days: [] },
        summary: { ...empty.summary, services: [] },
        steps: { requests: [] },
        slowest: { requests: [] },
        failed: { requests: [] },
      },
    });
    const page = renderApp('#/requests');
    expect(await screen.findByText('这段时间没有记录。')).toBeInTheDocument();
    page.unmount();
    serve({ ...healthy(), requests: null });
    renderApp('#/requests');
    expect(await screen.findByRole('alert')).toHaveTextContent('读不到请求记录');
  });
});
