import { expect, it } from 'vitest';
import { withLimits } from '../src/dependencies.ts';
import type { Env } from '../src/types.ts';

it('gives every request of an isolate the same limited database, by which settings.ts keeps the budget', () => {
  const env = { DB: {}, REQUEST_BODIES: {} } as unknown as Env;
  const limited = withLimits(env);
  expect(limited.DB).not.toBe(env.DB);
  expect(withLimits({ ...env }).DB).toBe(limited.DB);
});
