// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { chooseOption } from '@ziyixi/ui-kit/testing';
import { create } from '@ziyixi/proto/protobuf';
import { Delivery_State, DeliveryAttemptSchema } from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import {
  ListDeliveriesResponseSchema,
  SummarizeDeliveriesResponseSchema,
} from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import { timestamp } from '../api/client';
import { installFakeServer } from '../test/fakeServer';
import { delivery, endpoint, EVENT_ID, renderAt, settings } from '../test/fixtures';
import DeliveriesPage from './DeliveriesPage';

/** The kit's helpers drive a user's clicks; these tests click with fireEvent. */
const clicker = {
  click: (element: Element) => {
    fireEvent.click(element);
    return Promise.resolve();
  },
};

beforeAll(() => {
  vi.stubEnv('TZ', 'America/Los_Angeles');
});
afterAll(() => {
  vi.unstubAllEnvs();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('moves the day boundary at Pacific midnight without another click', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-09-29T05:00:00Z') });
  const fake = installFakeServer();
  fake.answer.listDeliveries = () => create(ListDeliveriesResponseSchema, {});
  renderAt(<DeliveriesPage />, '/deliveries?range=1d');
  const filter = () => fake.callsOf('listDeliveries').at(-1)?.['filter'];
  await waitFor(() => expect(filter()).toContain('create_time >= "2026-09-28T07:00:00.000Z"'));
  vi.setSystemTime(Date.parse('2026-09-29T16:00:00Z'));
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await waitFor(() => expect(filter()).toContain('create_time >= "2026-09-29T07:00:00.000Z"'));
});

it('advances a visible list on its next quarter hour, leaving fixed ranges in place', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: Date.parse('2026-09-29T06:55:00Z') });
  const fake = installFakeServer();
  fake.answer.listDeliveries = () => create(ListDeliveriesResponseSchema, {});
  renderAt(<DeliveriesPage />, '/deliveries?range=1d');
  const filter = () => fake.callsOf('listDeliveries').at(-1)?.['filter'];
  await waitFor(() => expect(filter()).toContain('create_time >= "2026-09-28T07:00:00.000Z"'));
  act(() => {
    vi.advanceTimersByTime(15 * 60_000);
  });
  await waitFor(() => expect(filter()).toContain('create_time >= "2026-09-29T07:00:00.000Z"'));
  cleanup();
  renderAt(<DeliveriesPage />, '/deliveries?range=2026-08-01_2026-08-04');
  await waitFor(() => expect(filter()).toContain('create_time >= "2026-08-01T07:00:00.000Z"'));
  const last = filter();
  vi.setSystemTime(Date.parse('2026-09-30T19:00:00Z'));
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(filter()).toBe(last);
});

it('keeps the selected attempt result and exact interval while paging, labelled in the browser zone', async () => {
  const fake = installFakeServer();
  const pages = [
    create(ListDeliveriesResponseSchema, {
      deliveries: [
        delivery({ name: 'deliveries/event-1', attemptCount: 3, createTime: timestamp('2026-11-01T10:00:00Z') }),
      ],
      nextPageToken: 'next-token',
    }),
    create(ListDeliveriesResponseSchema, {}),
  ];
  fake.answer.listDeliveries = () => pages.shift() ?? create(ListDeliveriesResponseSchema, {});
  renderAt(
    <DeliveriesPage />,
    '/deliveries?attempt_result=retried&from=2026-11-01T07%3A00%3A00.000Z&to=2026-11-02T08%3A00%3A00.000Z',
  );
  const row = await screen.findByRole('button', { name: /11\/1|Synthetic consumer/ });
  expect(row.textContent).toContain('3 次');
  expect(screen.getByText(/^尝试结束在/).textContent).toContain('2026/11/01 00:00 PDT 到 2026/11/02 00:00 PST');
  expect(screen.getByRole('link', { name: '看全部记录' }).getAttribute('href')).toBe('/deliveries');
  // The time and the state are the cell's: neither can be chosen, and no chart of days stands over it.
  expect(screen.queryByRole('button', { name: /^筛选投递状态/ })).toBeNull();
  expect(screen.queryByRole('group', { name: '时间范围' })).toBeNull();
  const filter =
    'attempt_result = RETRIED AND attempt_finish_time >= "2026-11-01T07:00:00.000Z" AND attempt_finish_time < "2026-11-02T08:00:00.000Z"';
  expect(fake.callsOf('listDeliveries')[0]).toMatchObject({ filter, pageToken: '', pageSize: 100 });
  fireEvent.click(screen.getByRole('button', { name: '再看 30 次' }));
  await waitFor(() => expect(fake.callsOf('listDeliveries')).toHaveLength(2));
  expect(fake.callsOf('listDeliveries')[1]).toMatchObject({ filter, pageToken: 'next-token' });
});

it('reads the last thirty days, narrows them to a state, and says what became of them', async () => {
  const fake = installFakeServer({ deliveries: [delivery({ createTime: timestamp(new Date().toISOString()) })] });
  renderAt(<DeliveriesPage />, '/deliveries');
  expect((await screen.findByText('这段时间')).textContent).toBe('这段时间 1 次');
  await chooseOption(clicker, await screen.findByRole('button', { name: /^筛选投递状态/ }), '还在等');
  // One choice for what the overview counts as one: pending, being sent, or waiting for its next attempt.
  await waitFor(() =>
    expect(fake.callsOf('listDeliveries').at(-1)?.['filter']).toMatch(
      /^waiting = true AND create_time >= "[^"]+" AND create_time < "[^"]+"$/,
    ),
  );
  expect(fake.callsOf('listDeliveries')[0]?.['filter']).toMatch(/^create_time >= /);
});

it('offers the time first when none of a state are in it, then every state', async () => {
  const fake = installFakeServer();
  const old = delivery({ name: 'deliveries/old', subject: 'Synthetic old letter', attemptCount: 48 });
  fake.answer.listDeliveries = ({ filter }) =>
    create(ListDeliveriesResponseSchema, { deliveries: filter === 'state = FAILED' ? [old] : [] });
  renderAt(<DeliveriesPage />, '/deliveries?status=failed');
  // An old failure is outside the last thirty days: the way to it is the time, not every state of those days.
  fireEvent.click(await screen.findByRole('button', { name: '看全部时间' }));
  expect(await screen.findByRole('button', { name: /Synthetic old letter/ })).toBeTruthy();
  fake.answer.listDeliveries = () => create(ListDeliveriesResponseSchema, {});
  cleanup();
  renderAt(<DeliveriesPage />, '/deliveries?status=failed&range=all');
  expect(await screen.findByText('没有这个状态的投递')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '看全部状态' }));
  expect(await screen.findByText('还没有投递')).toBeTruthy();
});

it('has the hours of a short stretch counted for it, whatever state the list is narrowed to', async () => {
  const fake = installFakeServer();
  fake.answer.summarizeDeliveries = ({ hoursStartTime }) =>
    create(SummarizeDeliveriesResponseSchema, {
      hours: hoursStartTime === undefined ? [] : [{ startTime: hoursStartTime, deliveredCount: 120, waitingCount: 3 }],
    });
  renderAt(<DeliveriesPage />, '/deliveries?status=failed&range=2026-11-01T01_2026-11-01T04');
  await waitFor(() => expect(screen.getByText('这段时间').textContent).toBe('这段时间 123 次'));
  expect(screen.getAllByText('还在等').map(({ textContent }) => textContent)).toContain('还在等 3 次');
  expect(fake.callsOf('summarizeDeliveries')).toContainEqual(
    expect.objectContaining({
      filter: '',
      hoursStartTime: timestamp('2026-11-01T08:00:00Z'),
      hoursEndTime: timestamp('2026-11-01T13:00:00Z'),
    }),
  );
});

it('names a line by its target and letter, and keeps the opaque id for the window it opens', async () => {
  const made = delivery({
    name: 'deliveries/event-9',
    subject: 'Synthetic invoice',
    createTime: timestamp('2026-11-01T10:00:00Z'),
    deliverTime: timestamp('2026-11-01T10:00:42Z'),
    attemptCount: 2,
  });
  installFakeServer({
    deliveries: [made],
    attempts: new Map([
      [
        'deliveries/event-9',
        [
          create(DeliveryAttemptSchema, { name: 'deliveries/event-9/attempts/2', httpStatus: 202, durationMs: 180 }),
          create(DeliveryAttemptSchema, { name: 'deliveries/event-9/attempts/1', httpStatus: 503, durationMs: 9000 }),
        ],
      ],
    ]),
  });
  renderAt(<DeliveriesPage />, '/deliveries?range=all');
  const row = await screen.findByRole('button', { name: /Synthetic consumer.*Synthetic invoice.*已交付.*42 秒.*2 次/ });
  expect(screen.queryByText(/event-9/)).toBeNull();
  fireEvent.click(row);
  const opened = await screen.findByRole('dialog', { name: '投到Synthetic consumer' });
  expect(await within(opened).findByText(/目标已经接手，试了 2 次，从建立到送到用了 42 秒/)).toBeTruthy();
  expect(within(opened).getByText('event-9')).toBeTruthy();
  expect(opened.textContent).toContain('HTTP 503，9.0 秒');
  expect(
    within(opened)
      .getByRole('link', { name: /重试和取消/ })
      .getAttribute('href'),
  ).toMatch(/^\/deliveries\/event-9\?/);
});

it('says why a held delivery is held and where to change it, and promises no next time', async () => {
  const held = delivery({
    state: Delivery_State.RETRY_WAIT,
    effectiveState: Delivery_State.PAUSED,
    nextAttemptTime: timestamp('2026-11-01T11:00:00Z'),
    subject: 'Synthetic held letter',
  });
  const fake = installFakeServer({
    deliveries: [held],
    settings: settings(),
    endpoints: [endpoint({ blockedReason: 'http_401' })],
  });
  renderAt(<DeliveriesPage />, `/deliveries?range=all&open=${EVENT_ID}`);
  const opened = await screen.findByRole('dialog', { name: '投到Synthetic consumer' });
  const target = await within(opened).findByRole('link', { name: '看 Webhook 目标' });
  expect(target.getAttribute('href')).toBe('/endpoints');
  expect(target.parentElement?.textContent).toContain('目标拒绝了凭据，投递停着');
  expect(opened.textContent).not.toContain('下一次在');
  // The owner's own pause is another reason, with another place.
  cleanup();
  fake.state.settings = settings({ effectiveSendPaused: true });
  renderAt(<DeliveriesPage />, `/deliveries?range=all&open=${EVENT_ID}`);
  const place = await screen.findByRole('link', { name: '看收件设置' });
  expect(place.getAttribute('href')).toBe('/settings');
});

it('labels an ops canary event so it is never mistaken for mail', async () => {
  installFakeServer({
    deliveries: [
      delivery({ name: 'deliveries/canary-1', canary: true, subject: 'Synthetic check' }),
      delivery({ name: 'deliveries/realmail', message: 'messages/message-2', subject: 'Synthetic letter' }),
    ],
  });
  renderAt(<DeliveriesPage />, '/deliveries?range=all');
  expect(await screen.findByRole('button', { name: /检查用的合成信/ })).toBeTruthy();
  expect(screen.queryByText('Synthetic check')).toBeNull();
  expect(screen.getByRole('button', { name: /Synthetic letter/ })).toBeTruthy();
});
