// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { create } from '@ziyixi/proto/protobuf';
import { Code } from '@ziyixi/proto/rpc-status';
import { Delivery_State, DeliveryPayloadSchema } from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import { ResendDeliveryResponseSchema } from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import { timestamp } from '../api/client';
import { installFakeServer, rpcError } from '../test/fakeServer';
import { delivery, endpoint, ENDPOINT_ID, EVENT_ID, first, message, renderAt } from '../test/fixtures';
import DeliveryPage from './DeliveryPage';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const open = () => renderAt(<DeliveryPage />, `/deliveries/${EVENT_ID}`, '/deliveries/:id');

it('warns before cancelling that an owner-resolved exception is later cleaned by the resolved retention period', async () => {
  const fake = installFakeServer({
    deliveries: [
      delivery({
        state: Delivery_State.FAILED,
        effectiveState: Delivery_State.FAILED,
        attemptCount: 2,
        lastError: 'retry_window_expired',
      }),
    ],
    messages: [message({ etag: '3' })],
  });
  open();
  fireEvent.click(await screen.findByRole('button', { name: '取消交付' }));
  const note = await screen.findByText(/已处理异常邮件保留天数/);
  // Like the Worker: only undelivered events created after the last delivered one must be owner-cancelled.
  expect(note.textContent).toContain('最后一次送达之后新建的其余未送达交付（从未送达时为全部其余交付）也都由你取消');
  expect(note.textContent).toContain('清理全部内容');
  // Mail already on a normal retention clock never switches to the resolved period.
  expect(note.textContent).toContain('若这封邮件尚未开始普通保留计时');
  expect(note.textContent).toContain('已开始普通保留计时的邮件（此前已达到安全终态）不适用此规则');
  expect(fake.callsOf('cancelDelivery')).toEqual([]);
  fireEvent.click(screen.getAllByRole('button', { name: '取消交付' }).at(-1)!);
  await waitFor(() => expect(fake.callsOf('cancelDelivery')).toHaveLength(1));
  expect(fake.callsOf('cancelDelivery')[0]).toMatchObject({ name: `deliveries/${EVENT_ID}` });
  expect(fake.firstCallOf('cancelDelivery')['requestId']).toMatch(/^[0-9a-f-]{36}$/);
});

it('shows the frozen request and its attempts, and resends as a new event with the message etag', async () => {
  const fake = installFakeServer({
    deliveries: [delivery()],
    messages: [message({ etag: '3' })],
    endpoints: [endpoint()],
  });
  fake.state.payloads.set(
    `deliveries/${EVENT_ID}/payload`,
    create(DeliveryPayloadSchema, { name: `deliveries/${EVENT_ID}/payload`, body: '{"type":"mail.received.v1"}' }),
  );
  fake.answer.resendDelivery = (request) =>
    create(ResendDeliveryResponseSchema, {
      delivery: { name: 'deliveries/new-event', endpoint: request.endpoint, sourceDelivery: request.name },
    });
  open();
  expect(await screen.findByText(/"type": "mail.received.v1"/)).toBeTruthy();
  await screen.findByText('Synthetic subject');
  fireEvent.click(screen.getByRole('button', { name: /重新发送为新事件/ }));
  fireEvent.click(await screen.findByRole('button', { name: '创建新事件' }));
  await waitFor(() => expect(fake.callsOf('resendDelivery')).toHaveLength(1));
  expect(fake.callsOf('resendDelivery')[0]).toMatchObject({
    name: `deliveries/${EVENT_ID}`,
    endpoint: `endpoints/${ENDPOINT_ID}`,
    messageEtag: '3',
  });
  // The answer's delivery is the new event: the page opens it.
  await waitFor(() =>
    expect(fake.callsOf('getDelivery').map((call) => call['name'])).toContain('deliveries/new-event'),
  );
});

it('says that a retry waits for a target that refuses the credential, and never a next time', async () => {
  const held = {
    state: Delivery_State.RETRY_WAIT,
    effectiveState: Delivery_State.PAUSED,
    lastError: 'http_401',
    nextAttemptTime: timestamp('2026-09-29T01:00:00Z'),
  };
  const fake = installFakeServer({
    deliveries: [delivery(held)],
    endpoints: [endpoint({ blockedReason: 'http_401' })],
  });
  fake.answer.retryDelivery = () => {
    fake.state.deliveries = [delivery({ ...held, state: Delivery_State.PENDING })];
    return fake.state.deliveries[0]!;
  };
  open();
  const target = await screen.findByRole('link', { name: '看 Webhook 目标' });
  expect(target.getAttribute('href')).toBe('/endpoints');
  expect(target.parentElement?.textContent).toContain('目标拒绝了凭据，投递停着');
  expect(screen.getByText('http_401')).toBeTruthy();
  const next = screen.getByText('下次尝试').parentElement;
  expect(next?.textContent).toBe('下次尝试—');
  fireEvent.click(first(screen.getAllByRole('button', { name: /重试原事件/ })));
  fireEvent.click(await screen.findByRole('button', { name: '确认重试' }));
  expect(await screen.findByText('已安排重试，等投递恢复后再送。')).toBeTruthy();
  expect(screen.queryByText('已安排一次受限重试。')).toBeNull();
});

/** Lets the reads and the timers of `ms` run (the clock is the test's). */
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

it('follows an attempt until it is over, and stays on the page when a read fails', async () => {
  vi.useFakeTimers();
  const waiting = { state: Delivery_State.PENDING, effectiveState: Delivery_State.PENDING, attemptCount: 1 };
  const fake = installFakeServer({ deliveries: [delivery(waiting)] });
  open();
  await pass(100);
  expect(screen.getByText('等待交付')).toBeTruthy();
  fake.fail.getDelivery = rpcError(Code.UNAVAILABLE, 'UNAVAILABLE');
  await pass(4000);
  expect(fake.callsOf('getDelivery').length).toBeGreaterThan(1);
  expect(screen.getByText('等待交付')).toBeTruthy();
  delete fake.fail.getDelivery;
  fake.state.deliveries = [delivery({ attemptCount: 2 })];
  await pass(4000);
  expect(screen.getByText('已交付')).toBeTruthy();
  expect(screen.getByText('次尝试').previousElementSibling?.textContent).toBe('2');
  const reads = fake.callsOf('getDelivery').length;
  await pass(60_000);
  expect(fake.callsOf('getDelivery')).toHaveLength(reads);
});

it('stops asking after a minute, and asks again after a retry', async () => {
  vi.useFakeTimers();
  const waiting = { state: Delivery_State.PENDING, effectiveState: Delivery_State.PENDING };
  const fake = installFakeServer({ deliveries: [delivery(waiting)] });
  open();
  await pass(90_000);
  const reads = fake.callsOf('getDelivery').length;
  expect(reads).toBeGreaterThan(10);
  await pass(90_000);
  expect(fake.callsOf('getDelivery')).toHaveLength(reads);
  fireEvent.click(screen.getByRole('button', { name: '取消交付' }));
  // Cancelling is one of the page's actions too: whatever it leads to is read again.
  fireEvent.click(screen.getAllByRole('button', { name: '取消交付' }).at(-1)!);
  await pass(100);
  await pass(10_000);
  expect(fake.callsOf('getDelivery').length).toBeGreaterThan(reads + 2);
});

it('marks a canary delivery as a synthetic ops event', async () => {
  installFakeServer({ deliveries: [delivery({ canary: true, message: 'messages/missing' })] });
  open();
  expect((await screen.findByText('金丝雀')).className).toBe('canary-tag');
  expect(screen.getByText(/运维合成事件/)).toBeTruthy();
  expect(await screen.findByText('邮件详情加载中或已不可用。')).toBeTruthy();
});
