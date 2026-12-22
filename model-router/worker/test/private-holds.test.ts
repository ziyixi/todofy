/** The private route's calls in one isolate (src/private-holds.ts): what each counts of the ones before it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { RequestRecordSchema } from '@ziyixi/proto/modelrouter/inference/v1/console_pb';
import { PrivateHolds, type Claim } from '../src/private-holds.ts';

const NOW = Date.UTC(2027, 0, 15, 12, 0, 0);
const claim = (provider: Claim['provider'], lasts: number, most: number, batch = false): Claim => ({
  provider,
  until: NOW + lasts,
  most,
  trace: create(RequestRecordSchema, { batch }),
});

describe('PrivateHolds', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('counts for each call only the ones that came before it, until they are released', () => {
    const holds = new PrivateHolds();
    const call = claim('openai', 60_000, 900);
    const first = holds.take('private-jobs', call);
    const second = holds.take('private-jobs', call);
    const third = holds.take('private-jobs', call);
    holds.take('private-app', call);
    expect([first, second, third].map((own) => holds.running('private-jobs', own))).toEqual([0, 1, 2]);
    expect(holds.running('private-jobs')).toBe(3);
    holds.release(first);
    expect([second, third].map((own) => holds.running('private-jobs', own))).toEqual([0, 1]);
    expect(holds.running('private-app')).toBe(1);
    expect(holds.reserved({ provider: 'openai' })).toBe(0);
  });

  it("counts a batch's reservation for its provider and its caller, and never as a running call", () => {
    const holds = new PrivateHolds();
    const batch = holds.take('private-jobs', claim('anthropic', 60_000, 700, true));
    const later = holds.take('private-app', claim('anthropic', 60_000, 50, true));
    expect(holds.running('private-jobs')).toBe(0);
    expect(holds.reserved({ provider: 'anthropic' }, batch)).toBe(0);
    expect(holds.reserved({ provider: 'anthropic' }, later)).toBe(700);
    expect(holds.reserved({ provider: 'anthropic' })).toBe(750);
    expect(holds.reserved({ provider: 'openai' })).toBe(0);
    expect(holds.reserved({ app: 'private-jobs' })).toBe(700);
  });

  it('lets a hold nobody released lapse when its call is over', () => {
    const holds = new PrivateHolds();
    holds.take('private-jobs', claim('openai', 1_000, 900));
    holds.take('private-jobs', claim('openai', 2_000, 700, true));
    vi.setSystemTime(NOW + 999);
    expect(holds.running('private-jobs')).toBe(1);
    vi.setSystemTime(NOW + 1_000);
    expect(holds.running('private-jobs')).toBe(0);
    expect(holds.reserved({ app: 'private-jobs' })).toBe(700);
    vi.setSystemTime(NOW + 2_000);
    expect(holds.reserved({ app: 'private-jobs' })).toBe(0);
  });

  it('hands out once, a minute after it was over, each call that recorded no cost, and lets no call record after', () => {
    const holds = new PrivateHolds();
    const cut = holds.take('private-jobs', claim('openai', 1_000, 900));
    const batch = holds.take('private-jobs', claim('anthropic', 2_000, 700, true));
    const recording = holds.take('private-app', claim('openai', 1_000, 800));
    const released = holds.take('private-app', claim('openai', 1_000, 600));
    expect(holds.book(recording)).toBe(true);
    holds.release(released);
    vi.setSystemTime(NOW + 60_999);
    expect(holds.abandoned()).toBeUndefined();
    vi.setSystemTime(NOW + 62_000);
    expect([holds.abandoned(), holds.abandoned(), holds.abandoned()]).toEqual([cut, batch, undefined]);
    expect([cut, batch, released].map((hold) => holds.book(hold))).toEqual([false, false, false]);
  });
});
