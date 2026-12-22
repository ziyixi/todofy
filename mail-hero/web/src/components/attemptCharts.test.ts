// @vitest-environment jsdom
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { create, type MessageInitShape } from '@ziyixi/proto/protobuf';
import { EndpointSchema } from '@ziyixi/proto/mailhero/ui/v2/endpoint_pb';
import { SummarizeDeliveryAttemptsResponseSchema } from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import { OverviewSchema } from '@ziyixi/proto/mailhero/ui/v2/settings_pb';
import { timestamp } from '../api/client';
import { deliveryFacts, deliverySteps, endpointState, lastAttemptsFailed, lastDates } from './attemptCharts';
import { dayByHour, weekByHour } from './attemptWindow';

const zone = 'America/Los_Angeles';
beforeAll(() => {
  vi.stubEnv('TZ', zone);
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const now = Date.parse('2026-11-03T20:00:00Z');
const overview = (fields: MessageInitShape<typeof OverviewSchema>) => create(OverviewSchema, fields);
const totals = (succeededCount: number, retriedCount: number) =>
  create(SummarizeDeliveryAttemptsResponseSchema, { totals: { succeededCount, retriedCount } }).totals;

it('counts a week by hour within the seven days the API allows, a 25-hour day included', () => {
  expect(weekByHour(now, zone)).toMatchObject({ from: '2026-10-28T07:00:00.000Z', bucket: 'hour' });
  // Late on 7 November the first of the seven dates, 1 November, began 7 days and 23 hours and a half before.
  const late = Date.parse('2026-11-08T07:30:00Z');
  expect(weekByHour(late, zone).from).toBe('2026-11-01T07:30:00.000Z');
});

it('ends an open day now, and refuses a date that has not begun or is none', () => {
  expect(dayByHour('2026-11-03', now, zone)).toMatchObject({
    from: '2026-11-03T08:00:00.000Z',
    to: '2026-11-03T20:00:00.000Z',
  });
  for (const date of ['2026-11-04', '2026-02-30', 'yesterday']) expect(dayByHour(date, now, zone)).toBeNull();
});

it('names the last seven dates of the zone, the newest last', () => {
  const dates = lastDates(Date.parse('2026-11-03T03:00:00Z'), zone);
  expect(dates.map(({ date }) => date).slice(-2)).toEqual(['2026-11-01', '2026-11-02']);
  expect(dates.at(-1)?.name).toBe('周一');
  expect(lastDates(Date.parse('2026-11-03T03:00:00Z'), 'UTC').at(-1)?.date).toBe('2026-11-03');
});

it('says how much succeeded, never rounding a failure away', () => {
  const values = (facts: ReturnType<typeof deliveryFacts>) => facts.map(({ name, value }) => `${name} ${value}`);
  expect(values(deliveryFacts('最近 7 天', totals(9999, 1), overview({ failedDeliveryCount: 3 })))).toEqual([
    '最近 7 天 10,000 次',
    '成功 99.9%',
    '停着 3 封',
  ]);
  expect(values(deliveryFacts('最近 7 天', totals(0, 0), undefined))).toEqual(['最近 7 天 0 次']);
});

it('marks the step a letter is stuck in, and none before the overview is known', () => {
  const at = (fields: MessageInitShape<typeof OverviewSchema>) =>
    Object.fromEntries(deliverySteps(overview(fields), now).map(({ name, text, state }) => [name, [text, state]]));
  expect(at({ lastBackupTime: timestamp('2026-11-03T11:20:00Z') })).toEqual({
    收取: ['0 封', undefined],
    解析: ['都解析了', undefined],
    排队: ['没有在等', undefined],
    投递: ['没有失败', undefined],
    备份: ['03:20', 'ok'],
  });
  expect(at({ sendPaused: true, pendingDeliveryCount: 4, failedDeliveryCount: 1 })).toMatchObject({
    排队: ['已暂停，4 封在等', 'warn'],
    投递: ['1 封停着', 'danger'],
    备份: ['还没有', 'idle'],
  });
  // The strip above turns red 36 hours after the last backup (alerts.ts backup_stale): the step is not green then.
  const backedUp = (hours: number) =>
    at({ lastBackupTime: timestamp(new Date(now - hours * 3_600_000).toISOString()) })['备份']?.[1];
  expect([backedUp(35), backedUp(36)]).toEqual(['ok', 'warn']);
  expect(new Set(deliverySteps(undefined, now).map(({ state }) => state))).toEqual(new Set(['unknown']));
});

it('says the sending step stands still while the target takes nothing or the last attempts failed', () => {
  const sending = (target: MessageInitShape<typeof EndpointSchema> | undefined, missed: boolean, waiting = 1) => {
    const steps = deliverySteps(overview({ pendingDeliveryCount: waiting }), now, {
      target: target === undefined ? undefined : create(EndpointSchema, target),
      missed,
    });
    const { text, state, href } = steps.find(({ name }) => name === '投递')!;
    return [text, state, href];
  };
  const blocked = (blockedReason: string) => sending({ blockedReason }, true);
  expect(blocked('http_401')).toEqual(['目标拒绝了凭据', 'danger', '/endpoints']);
  expect(blocked('http_404')).toEqual(['目标地址不对', 'danger', '/endpoints']);
  expect(sending({ paused: true }, false)).toEqual(['目标已暂停', 'warn', '/endpoints']);
  // A target that answers 500 is never blocked: the mail waits for its next attempt.
  expect(sending({}, true)).toEqual(['最近几次都没送到', 'warn', '/deliveries?status=waiting&range=all']);
  expect(sending({}, true, 0)).toEqual(['没有失败', undefined, undefined]);
  expect(sending(undefined, false)).toEqual(['没有失败', undefined, undefined]);
});

it('takes the last hour with attempts for how sending goes now', () => {
  const missed = (...hours: { succeededCount?: number; retriedCount?: number }[]) =>
    lastAttemptsFailed(
      create(SummarizeDeliveryAttemptsResponseSchema, { buckets: hours.map((counts) => ({ counts })) }),
    );
  expect(missed({ succeededCount: 4 }, { retriedCount: 1 }, {})).toBe(true);
  expect(missed({ retriedCount: 1 }, { succeededCount: 1, retriedCount: 1 }, {})).toBe(false);
  expect(missed({}, {})).toBe(false);
  expect(lastAttemptsFailed(undefined)).toBe(false);
});

it('says why a target takes nothing', () => {
  const at = (fields: MessageInitShape<typeof EndpointSchema>) =>
    endpointState(create(EndpointSchema, { ratePerMinute: 2, ...fields }), now);
  expect(at({})).toEqual({ state: 'ok', text: '每分钟最多 2 次' });
  expect(at({ paused: true })).toEqual({ state: 'warn', text: '已暂停' });
  expect(at({ blockedReason: 'http_404', blockExpireTime: timestamp('2026-11-03T22:15:00Z') })).toEqual({
    state: 'danger',
    text: '目标地址不对，14:15 再试',
  });
  // The target was reached: it refused the credential, and only the owner can change that.
  expect(at({ blockedReason: 'http_401' })).toEqual({ state: 'danger', text: '目标拒绝了凭据' });
});
