// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { chooseDay } from '@ziyixi/ui-kit/testing';
import { create } from '@ziyixi/proto/protobuf';
import { Code } from '@ziyixi/proto/rpc-status';
import {
  SummarizeDeliveryAttemptsRequest_Granularity,
  SummarizeDeliveryAttemptsResponseSchema,
  type SummarizeDeliveryAttemptsResponse,
} from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import { timeOf, timestamp } from '../api/client';
import { installFakeServer, rpcError, type FakeServer } from '../test/fakeServer';
import { endpoint, ENDPOINT_ID, overview, renderAt, settings } from '../test/fixtures';
import DashboardPage from './DashboardPage';

/** The kit's helpers drive a user's clicks; these tests click with fireEvent. */
const clicker = {
  click: (element: Element) => {
    fireEvent.click(element);
    return Promise.resolve();
  },
};

// The browser zone drives the windows and labels: pin it and the clock.
beforeAll(() => {
  vi.stubEnv('TZ', 'America/Los_Angeles');
});
afterAll(() => {
  vi.unstubAllEnvs();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.stubEnv('TZ', 'America/Los_Angeles');
});

const zone = 'America/Los_Angeles';
// 2026-11-03 12:00 PST: the last seven local days include the 25-hour 1 November.
const now = new Date('2026-11-03T20:00:00.000Z');

/** A summary as the test writes it: ISO instants and the four counts. */
interface Counts {
  succeeded: number;
  retried: number;
  failed: number;
  unknown: number;
}
interface Stats {
  from: string;
  to: string;
  bucket: 'hour' | 'day';
  time_zone: string;
  totals: Counts;
  buckets: Array<Counts & { start: string; end: string }>;
}
const sample: Stats = {
  from: '2026-10-31T07:00:00.000Z',
  to: '2026-11-03T08:00:00.000Z',
  bucket: 'day',
  time_zone: zone,
  totals: { succeeded: 3, retried: 1, failed: 1, unknown: 1 },
  buckets: [
    {
      start: '2026-10-31T07:00:00.000Z',
      end: '2026-11-01T07:00:00.000Z',
      succeeded: 1,
      retried: 0,
      failed: 0,
      unknown: 0,
    },
    {
      start: '2026-11-01T07:00:00.000Z',
      end: '2026-11-02T08:00:00.000Z',
      succeeded: 2,
      retried: 1,
      failed: 1,
      unknown: 1,
    },
    {
      start: '2026-11-02T08:00:00.000Z',
      end: '2026-11-03T08:00:00.000Z',
      succeeded: 0,
      retried: 0,
      failed: 0,
      unknown: 0,
    },
  ],
};
const countsOf = (value: Counts) => ({
  succeededCount: value.succeeded,
  retriedCount: value.retried,
  failedCount: value.failed,
  unknownCount: value.unknown,
});
/** `stats` as the Worker answers it. */
function answerOf(stats: Stats): SummarizeDeliveryAttemptsResponse {
  return create(SummarizeDeliveryAttemptsResponseSchema, {
    startTime: timestamp(stats.from),
    endTime: timestamp(stats.to),
    timeZone: stats.time_zone,
    granularity:
      stats.bucket === 'hour'
        ? SummarizeDeliveryAttemptsRequest_Granularity.HOUR
        : SummarizeDeliveryAttemptsRequest_Granularity.DAY,
    totals: countsOf(stats.totals),
    buckets: stats.buckets.map((item) => ({
      startTime: timestamp(item.start),
      endTime: timestamp(item.end),
      counts: countsOf(item),
    })),
  });
}
/** A SummarizeDeliveryAttempts request as the window it asks for. */
interface Window {
  from: string;
  to: string;
  bucket: string;
  tz: string;
}
function windowOf(request: Record<string, unknown>): Window {
  return {
    from: timeOf(request['startTime'] as never) ?? '',
    to: timeOf(request['endTime'] as never) ?? '',
    bucket: request['granularity'] === SummarizeDeliveryAttemptsRequest_Granularity.HOUR ? 'hour' : 'day',
    tz: request['timeZone'] as string,
  };
}

let fake: FakeServer;
function open(stats: Stats | ((window: Window) => Stats | Promise<Stats>) = sample, route = '/dashboard') {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  fake = installFakeServer({
    overview: overview({ messageCount: 2310, failedDeliveryCount: 2, parseFailedCount: 1 }),
    settings: settings({ currentEndpoint: `endpoints/${ENDPOINT_ID}` }),
    endpoints: [endpoint()],
  });
  fake.answer.summarizeDeliveryAttempts = async (request) =>
    answerOf(typeof stats === 'function' ? await stats(windowOf(request)) : stats);
  return renderAt(<DashboardPage />, route);
}
const linkRange = (scope: HTMLElement, name: RegExp) => {
  const link = within(scope).getByRole('link', { name });
  const search = new URLSearchParams(link.getAttribute('href')!.split('?')[1]);
  return [search.get('attempt_result'), search.get('from'), search.get('to')];
};
const windows = () => fake.callsOf('summarizeDeliveryAttempts').map(windowOf);
/** The newest window of the big chart: the week by hour below it asks for its own. */
const mainWindow = (bucket = 'day') =>
  windows()
    .filter((window) => window.bucket === bucket)
    .at(-1);
const mainPanel = () => screen.getByRole('region', { name: /^每(天|小时)的投递$/ });
const mark = (scope: HTMLElement, name: RegExp) => within(scope).getByRole('button', { name });
const shown = () => within(mainPanel()).findByRole('button', { name: /11\/1/ });

it('shows the facts, the steps and the state of the target, each step linking to what is stuck', async () => {
  open();
  await shown();
  expect(screen.getByText('最近 7 天').textContent).toBe('最近 7 天 6 次');
  expect(screen.getByText(/^成功/, { selector: '.pc-facts span' }).textContent).toBe('成功 50%');
  const steps = screen.getByRole('list', { name: '一封信送到目标的步骤' });
  expect(
    within(steps)
      .getByRole('link', { name: /解析.*1 封没解析成/ })
      .getAttribute('href'),
  ).toBe('/inbox?parse_state=failed&range=all');
  expect(
    within(steps)
      .getByRole('link', { name: /投递.*2 封停着/ })
      .getAttribute('href'),
  ).toBe('/deliveries?status=failed&range=all');
  const target = await screen.findByText('新信投到这里，每分钟最多 2 次');
  expect(target.parentElement?.textContent).toContain('Synthetic consumer');
});

it('turns the sending step red when the target refuses the credential, and names that at the target too', async () => {
  open();
  fake.state.endpoints = [endpoint({ blockedReason: 'http_401' })];
  await shown();
  const steps = screen.getByRole('list', { name: '一封信送到目标的步骤' });
  const step = await within(steps).findByRole('link', { name: /投递.*目标拒绝了凭据/ });
  expect(step.getAttribute('href')).toBe('/endpoints');
  expect(await screen.findByText('新信投到这里，目标拒绝了凭据')).toBeTruthy();
});

it('does not call sending well while mail waits and the last attempts came to nothing', async () => {
  const none = { succeeded: 0, retried: 0, failed: 0, unknown: 0 };
  open((window) => ({
    ...sample,
    ...window,
    bucket: window.bucket === 'hour' ? 'hour' : 'day',
    time_zone: zone,
    buckets: [
      { ...none, start: '2026-11-03T18:00:00.000Z', end: '2026-11-03T19:00:00.000Z', retried: 1 },
      { ...none, start: '2026-11-03T19:00:00.000Z', end: '2026-11-03T20:00:00.000Z' },
    ],
  }));
  fake.state.overview = overview({ messageCount: 1, pendingDeliveryCount: 1 });
  const steps = await screen.findByRole('list', { name: '一封信送到目标的步骤' });
  const step = await within(steps).findByRole('link', { name: /投递.*最近几次都没送到/ });
  expect(step.getAttribute('href')).toBe('/deliveries?status=waiting&range=all');
  expect(
    within(steps)
      .getByRole('link', { name: /排队.*1 封在等/ })
      .getAttribute('href'),
  ).toBe('/deliveries?status=waiting&range=all');
});

it('opens a day by hour, and drills down to exactly what the API counted', async () => {
  const hours = (window: Window): Stats => ({
    ...sample,
    ...window,
    bucket: 'hour',
    time_zone: zone,
    totals: { succeeded: 3, retried: 1, failed: 0, unknown: 0 },
    buckets: [
      {
        start: '2026-11-01T08:00:00.000Z',
        end: '2026-11-01T09:00:00.000Z',
        succeeded: 2,
        retried: 0,
        failed: 0,
        unknown: 0,
      },
      {
        start: '2026-11-01T09:00:00.000Z',
        end: '2026-11-01T10:00:00.000Z',
        succeeded: 1,
        retried: 1,
        failed: 0,
        unknown: 0,
      },
    ],
  });
  open((window) => (window.bucket === 'hour' ? hours(window) : sample));
  await shown();
  fireEvent.click(mark(mainPanel(), /11\/1/));
  const detail = await screen.findByRole('dialog', { name: '11 月 1 日的投递' });
  // 1 November lasts 25 hours: the day ends at the next midnight, not after 24 hours.
  expect(windows().at(-1)).toEqual({
    from: '2026-11-01T07:00:00.000Z',
    to: '2026-11-02T08:00:00.000Z',
    bucket: 'hour',
    tz: zone,
  });
  await within(detail).findByText('这一整天');
  expect(linkRange(detail, /^成功 3 次/)).toEqual([
    'succeeded',
    '2026-11-01T07:00:00.000Z',
    '2026-11-02T08:00:00.000Z',
  ]);
  // The hour the clock goes back through is two columns: the heading tells them apart.
  const [first, second] = within(detail).getAllByRole('button', { name: /^01/ });
  fireEvent.click(first!);
  await within(detail).findByText('2026/11/1 01时 PDT');
  expect(linkRange(detail, /^成功 2 次/)).toEqual([
    'succeeded',
    '2026-11-01T08:00:00.000Z',
    '2026-11-01T09:00:00.000Z',
  ]);
  fireEvent.click(second!);
  await within(detail).findByText('2026/11/1 01时 PST');
  expect(linkRange(detail, /^进入重试 1 次/)).toEqual([
    'retried',
    '2026-11-01T09:00:00.000Z',
    '2026-11-01T10:00:00.000Z',
  ]);
  fireEvent.click(within(detail).getByRole('button', { name: '看一整天' }));
  await within(detail).findByText('这一整天');
});

it('builds the preset windows from local midnights and sends the browser zone', async () => {
  open();
  await shown();
  expect(mainWindow()).toEqual({
    from: '2026-10-28T07:00:00.000Z',
    to: '2026-11-03T20:00:00.000Z',
    bucket: 'day',
    tz: zone,
  });
  fireEvent.click(screen.getByRole('button', { name: '30 天' }));
  await waitFor(() =>
    expect(mainWindow()).toEqual({
      from: '2026-10-05T07:00:00.000Z',
      to: '2026-11-03T20:00:00.000Z',
      bucket: 'day',
      tz: zone,
    }),
  );
  fireEvent.click(screen.getByRole('button', { name: '24 小时' }));
  await waitFor(() =>
    expect(windows()).toContainEqual({
      from: '2026-11-02T20:00:00.000Z',
      to: '2026-11-03T20:00:00.000Z',
      bucket: 'hour',
      tz: zone,
    }),
  );
});

it('turns inclusive local dates into local midnights with an exact exclusive end, at most 90 days', async () => {
  const { container } = open();
  await shown();
  fireEvent.click(screen.getByRole('button', { name: '自选' }));
  expect(screen.getByLabelText('开始日期').textContent).toContain('10月28日');
  expect(screen.getByLabelText('结束日期（含）').textContent).toContain('11月3日');
  const apply = async (from: string, last: string, expected: Record<string, string>) => {
    await chooseDay(clicker, screen.getByLabelText('开始日期'), from);
    await chooseDay(clicker, screen.getByLabelText('结束日期（含）'), last);
    fireEvent.click(screen.getByRole('button', { name: '应用日期' }));
    await waitFor(() => expect(mainWindow()).toEqual({ ...expected, bucket: 'day', tz: zone }));
  };
  await apply('2026-10-31', '2026-11-02', { from: '2026-10-31T07:00:00.000Z', to: '2026-11-03T08:00:00.000Z' });
  expect(screen.getByText('2026/10/31 00:00 PDT 到 2026/11/03 00:00 PST')).toBeTruthy();
  await apply('2026-03-07', '2026-03-08', { from: '2026-03-07T08:00:00.000Z', to: '2026-03-09T07:00:00.000Z' });
  await apply('2026-09-01', '2026-11-29', { from: '2026-09-01T07:00:00.000Z', to: '2026-11-30T08:00:00.000Z' });
  await chooseDay(clicker, screen.getByLabelText('结束日期（含）'), '2026-11-30');
  expect(screen.getByRole('alert').textContent).toContain('一次最多查看 90 天');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '应用日期' }).disabled).toBe(true);
  expect(container.innerHTML).not.toContain('UTC');
});

it('reads the browser zone again for each window and labels rows in the zone the API bucketed in', async () => {
  const newYork: Stats = {
    ...sample,
    from: '2026-10-05T04:00:00.000Z',
    to: now.toISOString(),
    time_zone: 'America/New_York',
    buckets: [
      {
        start: '2026-11-01T04:00:00.000Z',
        end: '2026-11-02T05:00:00.000Z',
        succeeded: 3,
        retried: 1,
        failed: 1,
        unknown: 1,
      },
    ],
  };
  const view = open((params) => (params.tz === 'America/New_York' ? newYork : sample));
  await shown();
  // The OS zone changes under an open tab (travel, automatic time zone).
  vi.stubEnv('TZ', 'America/New_York');
  fireEvent.click(screen.getByRole('button', { name: '30 天' }));
  await waitFor(() =>
    expect(mainWindow()).toEqual({
      from: '2026-10-05T04:00:00.000Z',
      to: now.toISOString(),
      bucket: 'day',
      tz: 'America/New_York',
    }),
  );
  await shown();
  expect(screen.getByText('2026/10/05 00:00 EDT 到 2026/11/03 15:00 EST')).toBeTruthy();
  // Back in Los Angeles without a new window: labels still follow the response's zone.
  vi.stubEnv('TZ', 'America/Los_Angeles');
  view.renderAgain();
  expect(mark(mainPanel(), /11\/1/)).toBeTruthy();
  expect(screen.getByText('2026/10/05 00:00 EDT 到 2026/11/03 15:00 EST')).toBeTruthy();
});

it('uses UTC windows and says so when the browser reports a zone the Worker would refuse', async () => {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- the real method is kept to be called on each formatter.
  const resolved = Intl.DateTimeFormat.prototype.resolvedOptions;
  for (const reported of ['Etc/Unknown', '+03:00', '']) {
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function (this: Intl.DateTimeFormat) {
      return { ...resolved.call(this), timeZone: reported };
    });
    const { container } = open((params) => ({
      ...sample,
      from: params.from,
      to: params.to,
      time_zone: params.tz,
    }));
    await shown();
    expect(mainWindow()).toEqual({ from: '2026-10-28T00:00:00.000Z', to: now.toISOString(), bucket: 'day', tz: 'UTC' });
    expect(screen.getByText('2026/10/28 00:00 UTC 到 2026/11/03 20:00 UTC。浏览器时区用不了，按 UTC 算')).toBeTruthy();
    expect(container.innerHTML).not.toContain(reported || 'America/Los_Angeles');
    cleanup();
    vi.restoreAllMocks();
  }
});

it('switches to UTC windows, without an error screen, when the Worker refuses the browser zone', async () => {
  let refusals = 0;
  open((params) => {
    if (params.tz !== 'UTC') {
      refusals++;
      throw rpcError(Code.INVALID_ARGUMENT, 'INVALID_TIME_ZONE');
    }
    return { ...sample, from: params.from, to: params.to, time_zone: 'UTC' };
  });
  await shown();
  expect(refusals).toBe(1);
  expect(windows().slice(0, 2)).toEqual([
    { from: '2026-10-28T07:00:00.000Z', to: now.toISOString(), bucket: 'day', tz: zone },
    { from: '2026-10-28T00:00:00.000Z', to: now.toISOString(), bucket: 'day', tz: 'UTC' },
  ]);
  expect(screen.queryByText('无法加载内容')).toBeNull();
  expect(screen.getByText(/浏览器时区用不了，按 UTC 算$/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '30 天' }));
  await waitFor(() =>
    expect(mainWindow()).toEqual({ from: '2026-10-05T00:00:00.000Z', to: now.toISOString(), bucket: 'day', tz: 'UTC' }),
  );
  expect(refusals).toBe(1);
});
