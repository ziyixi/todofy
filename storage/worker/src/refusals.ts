/**
 * Refused application keys (README "HTTP protocol"): a well-formed `sto_` key that matches no key in force, refused by
 * the Worker's machine gate (machine-gate.ts, which hands its count to StorageState with its next read of the key
 * digests) or by StorageState itself (a key revoked since the gate read them). They are counted per UTC day in the
 * object's KV under REFUSED_KEY; the newest day and the one before are kept. ops-v1 reports the counter
 * `machine_refused_today` and, from REFUSED_WARN refusals in either day, the warning `machine_auth_refused` (metric
 * `refused`, the larger day). Counts only: never a key, a digest or a path. A malformed key is not counted: it never
 * looked like one. Kept free of `cloudflare:workers` so Node tests import it.
 */
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';

export const REFUSED_KEY = 'machine_refused';
/** machine_auth_refused from this many refusals in one UTC day. */
export const REFUSED_WARN = 100;
/** One call adds at most this many, whatever it says. */
const MAX_ADD = 1_000_000;
const DAY_MS = 86_400_000;

export interface RefusedState {
  /** The newest UTC day counted (`YYYY-MM-DD`), its count, and the day before's. */
  readonly day: string;
  readonly count: number;
  readonly previous: number;
}

type Kv = Pick<DurableObjectStorage['kv'], 'get' | 'put'>;

const dayOf = (now: number): string => new Date(now).toISOString().slice(0, 10);

export function refusedState(kv: Pick<Kv, 'get'>): RefusedState | null {
  return kv.get<RefusedState>(REFUSED_KEY) ?? null;
}

/** Today's and yesterday's counts at `now`. */
function days(state: RefusedState | null, now: number): { today: number; yesterday: number } {
  if (state === null) return { today: 0, yesterday: 0 };
  if (state.day === dayOf(now)) return { today: state.count, yesterday: state.previous };
  return { today: 0, yesterday: state.day === dayOf(now - DAY_MS) ? state.count : 0 };
}

/** Adds `count` refusals at `now`; anything but a positive safe integer adds none. */
export function noteRefused(kv: Kv, count: unknown, now: number): void {
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0) return;
  const { today, yesterday } = days(refusedState(kv), now);
  kv.put(REFUSED_KEY, {
    day: dayOf(now),
    count: Math.min(today + Math.min(count, MAX_ADD), Number.MAX_SAFE_INTEGER),
    previous: yesterday,
  } satisfies RefusedState);
}

/** ops-v1: the counter `machine_refused_today` and the warning `machine_auth_refused` (metric `refused`). */
export function refusedOps(state: RefusedState | null, now: number) {
  const { today, yesterday } = days(state, now);
  const counters: Record<string, number> = { machine_refused_today: today };
  const signals: { code: string; severity: Severity; metrics: Record<string, number> }[] = [];
  const refused = Math.max(today, yesterday);
  if (refused >= REFUSED_WARN)
    signals.push({ code: 'machine_auth_refused', severity: Severity.WARNING, metrics: { refused } });
  return { counters, signals };
}
