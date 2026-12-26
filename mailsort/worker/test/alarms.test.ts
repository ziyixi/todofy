/** Automatic alarm scheduling with a real store, a fixed test clock and no outside services. */
import { afterEach, expect, it, vi } from 'vitest';
import type { Env } from '../src/env.ts';
import { WAKE_MS } from '../src/limits.ts';
import { MailsortState } from '../src/state.ts';
import { memorySql } from './fakes/sql.ts';

vi.mock('cloudflare:workers', () => {
  class Host {
    readonly ctx: DurableObjectState;
    readonly env: Env;
    constructor(ctx: DurableObjectState, env: Env) {
      this.ctx = ctx;
      this.env = env;
    }
  }
  return { DurableObject: Host, WorkerEntrypoint: Host };
});

const NOW = Date.parse('2026-11-30T11:00:00Z');
afterEach(() => vi.useRealTimers());

it('replaces a lost alarm and schedules a later pass after a rejected pass', async () => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  const setAlarm = vi.fn().mockResolvedValue(undefined);
  let initialized: Promise<void> | undefined;
  const ctx = {
    id: { equals: () => false },
    storage: {
      sql: memorySql(),
      kv: new Map(),
      transactionSync: <T>(run: () => T) => run(),
      getAlarm: () => Promise.resolve(null),
      setAlarm,
    },
    blockConcurrencyWhile: (start: () => Promise<void>) => {
      initialized = start();
      return initialized;
    },
  } as unknown as DurableObjectState;
  const env = { MAILSORT: { idFromName: () => ctx.id } } as unknown as Env;
  const state = new MailsortState(ctx, env);
  await initialized;
  await state['ensureAlarm']();
  expect(setAlarm).toHaveBeenCalledWith(NOW + WAKE_MS);
  setAlarm.mockClear();
  await expect(state['serial'](NOW, () => Promise.reject(new Error('synthetic failure')))).rejects.toThrow(
    'synthetic failure',
  );
  const next = NOW + 60_000;
  await expect(state['serial'](NOW, () => Promise.resolve({ next }))).resolves.toEqual({ next });
  expect(setAlarm).toHaveBeenCalledWith(next);
});
