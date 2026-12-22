/** The private route's calls in one isolate (src/private-holds.ts): what each counts of the ones before it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrivateHolds } from '../src/private-holds.ts';

const NOW = Date.UTC(2027, 0, 15, 12, 0, 0);

describe('PrivateHolds', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('counts for each call only the ones that came before it, until they are released', () => {
    const holds = new PrivateHolds();
    const claim = { provider: 'openai', until: NOW + 60_000 } as const;
    const first = holds.take('private-jobs', claim);
    const second = holds.take('private-jobs', claim);
    const third = holds.take('private-jobs', claim);
    holds.take('private-app', claim);
    expect([first, second, third].map((own) => holds.running('private-jobs', own))).toEqual([0, 1, 2]);
    expect(holds.running('private-jobs')).toBe(3);
    holds.release(first);
    expect([second, third].map((own) => holds.running('private-jobs', own))).toEqual([0, 1]);
    expect(holds.running('private-app')).toBe(1);
  });

  it("counts a batch's reservation for its provider and its caller, and never as a running call", () => {
    const holds = new PrivateHolds();
    const until = NOW + 60_000;
    const batch = holds.take('private-jobs', { provider: 'anthropic', until, reservation: 700 });
    const later = holds.take('private-app', { provider: 'anthropic', until, reservation: 50 });
    expect(holds.running('private-jobs')).toBe(0);
    expect(holds.reserved({ provider: 'anthropic' }, batch)).toBe(0);
    expect(holds.reserved({ provider: 'anthropic' }, later)).toBe(700);
    expect(holds.reserved({ provider: 'anthropic' })).toBe(750);
    expect(holds.reserved({ provider: 'openai' })).toBe(0);
    expect(holds.reserved({ app: 'private-jobs' })).toBe(700);
  });

  it('lets a hold nobody released lapse when its call is over', () => {
    const holds = new PrivateHolds();
    holds.take('private-jobs', { provider: 'openai', until: NOW + 1_000 });
    holds.take('private-jobs', { provider: 'openai', until: NOW + 2_000, reservation: 700 });
    vi.setSystemTime(NOW + 999);
    expect(holds.running('private-jobs')).toBe(1);
    vi.setSystemTime(NOW + 1_000);
    expect(holds.running('private-jobs')).toBe(0);
    expect(holds.reserved({ app: 'private-jobs' })).toBe(700);
    vi.setSystemTime(NOW + 2_000);
    expect(holds.reserved({ app: 'private-jobs' })).toBe(0);
  });
});
