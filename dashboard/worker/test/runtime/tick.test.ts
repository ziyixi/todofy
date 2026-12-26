/** One refresh, tick and retry against an isolated Home object and synthetic service answers. */
import { afterEach, beforeEach, expect, it } from 'vitest';
import { answerProbes, PROBES, startFlows, type FlowHarness } from './flows.ts';
import type { QueueProbe } from './harness.ts';

const AT = Date.parse('2030-10-01T12:00:00Z');
const MINUTE = 60_000;
let h: FlowHarness;
let home: QueueProbe;

beforeEach(async () => {
  h = await startFlows({ queueProbe: true, bindings: { DEV_NOW: new Date(AT).toISOString(), CANARY_UTC_HOUR: '23' } });
  answerProbes(h);
  home = await h.queue();
  await home.probeKv('restore_checked', { done: true });
});
afterEach(async () => {
  await h.dispose();
});

it('uses fresh answers once, rejects a stale status and recovers after the clock moves back', async () => {
  expect(await home.probeRefresh(AT)).toBe(true);
  await h.called();
  h.outboundLog.splice(0);
  expect(await home.probeRefresh(AT + MINUTE)).toBe(false);
  expect(await home.probeTick(AT + 2 * MINUTE)).toEqual({ ran: true, status: 'mail-hero' });
  expect(await h.callsOf('mail-hero', 'status')).toHaveLength(0);
  for (const url of Object.values(PROBES)) expect(h.outboundLog).not.toContain(url);

  await h.answer('mail-hero', 'status', { throw: 'unavailable' });
  expect(await home.probeTick(AT + 12 * MINUTE)).toEqual({ ran: true, status: null });
  expect(await home.probeDoc('status:mail-hero')).toMatchObject({ ok: false, consecutive_failures: 1, status_at: AT });
  await h.answer('mail-hero', 'status', undefined);
  expect(await home.probeRefresh(AT - MINUTE)).toBe(true);
  expect(await home.probeDoc('status:mail-hero')).toMatchObject({
    ok: true,
    checked_at: AT - MINUTE,
    consecutive_failures: 0,
  });
});

it('retries a tick interrupted before its completion stamp', async () => {
  await expect(home.probeTick(AT, true)).rejects.toThrow('synthetic interruption');
  expect(await home.probeTick(AT)).toMatchObject({ ran: true });
  expect(await home.probeTick(AT)).toMatchObject({ ran: false });
});

it('leaves an interrupted drift check to the next tick and disarms a retired object', async () => {
  await home.probeInterruptedDrift(AT);
  expect(await home.probeDoc('drift')).toMatchObject({ continue_at: null });
  const retired = await h.queue('retired-home');
  expect(await retired.probeRetiredAlarm(AT)).toBeNull();
});
