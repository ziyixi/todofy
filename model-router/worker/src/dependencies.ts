/**
 * How long the Router waits for its database and the bucket of its texts (docs/service-kit.md). One that never answers
 * would withhold an answer already paid for, and hold every later call of the caller behind it, or the object's Alarm.
 * The limits of other services are app.toml's `[[dependencies]]`, and the backup bucket's are the plugin's.
 */
import { limitedD1 } from '@ziyixi/worker-kit/d1';
import { limited } from '@ziyixi/worker-kit/dependency';
import type { Env } from './types.ts';

/** One statement or batch, or one object. Its write may still be stored. */
const WAIT_MS = 15_000;

/** Each database with its limit, made once: settings.ts keeps the budget by database, a new one would read it again. */
const databases = new WeakMap<D1Database, D1Database>();

function database(db: D1Database): D1Database {
  const known = databases.get(db);
  if (known) return known;
  const made = limitedD1(db, WAIT_MS);
  databases.set(db, made);
  return made;
}

/** The bindings with their limits; the engine object and the private route start from these. */
export function withLimits(env: Env): Env {
  return { ...env, DB: database(env.DB), REQUEST_BODIES: limited('R2', env.REQUEST_BODIES, WAIT_MS) };
}
