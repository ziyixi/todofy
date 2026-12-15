/**
 * ops-v1's guard for Personal MCP (contracts/ops-v1 README "setGuard"; IMPLEMENTATION.md 3h): Home's `shed`, which
 * personal-mcp/app.toml declares as the operation `shed` (method set_guard). While a shed is in force the store's Alarm
 * (store.ts) checks each subscribed event source and the Work Watch feed only once its last check is
 * SHED_CHECK_SPACING_MS old, instead of a minute: each check reads another app through its binding, so these checks are
 * the app's own background load. Nothing is lost: every source reads on from its cursor, so a deferred change arrives
 * with a later check. Once due, a source that works in pages keeps its normal cadence until it has caught up (ops-v1
 * setGuard): a business source that may have more to read (events.ts `more`) is checked again a minute later (store.ts),
 * and a full page of the Watch feed a second later (watch-events.ts), as without a shed.
 *
 * Never deferred: tool calls (a Work tool's refresh reads Watch at the minute's spacing), subscriptions and their
 * baselines, callback deliveries and their retries, the daily backup, its verification and second copy, and a restore.
 * The bound is the spacing: a shed renewed forever still checks every source that often.
 *
 * The guard is one KV key of the store, GUARD_KEY, one of backup.ts's STATE_KEYS: no backup holds it, no restore writes
 * it, and losing it reads as normal (the safe default). It ends by itself: the effective level is `shed` only while
 * the app's clock is before its `until`, and the Alarm wakes at that `until` to take up the normal spacing again.
 * Inputs are read strictly with the contract's rules (`fromWireArguments`) and answers are written by the wire codec
 * (`toWire`): a reason code, timestamps and the deferred jobs' codes only. Kept free of `cloudflare:workers` so Node
 * tests import it directly.
 */
import { create } from '@ziyixi/proto/protobuf';
import { GuardLevel, GuardStateSchema, OpsService, Severity, type GuardState } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { fromWireArguments, toWire, WireJsonError } from '@ziyixi/proto/wire-json';
import { OPS_LIMITS } from '../../../contracts/ops-v1/ops-v1.ts';
import { GUARD_KEY } from './backup.ts';

/** The jobs a shed defers (GuardState.deferred): the event sources' checks and the Work Watch feed's. */
export const DEFERRED_JOBS = ['source_checks', 'work_watch_checks'] as const;
/** While shed, a source or the Watch feed is checked once its last check is this old (a minute without a shed). */
export const SHED_CHECK_SPACING_MS = 15 * 60_000;

/** A shed as the store keeps it (epoch ms). */
export interface Shed {
  readonly reason: string;
  readonly until: number;
  readonly set_at: number;
}
/** What setGuard asks for, read strictly in the Worker (ops.ts) before the store is reached. */
export type GuardRequest =
  { readonly level: 'shed'; readonly reason: string; readonly until: number } | { readonly level: 'normal' };
/** The store's KV, as SubscriptionStore holds it. */
export type GuardKv = Pick<SyncKvStorage, 'get' | 'put' | 'delete'>;

/** setGuard's input under the contract's rules, or `invalid_input`; the until's bound is the store's (applyGuard). */
export function readGuardInput(input: unknown): GuardRequest {
  let value;
  try {
    value = fromWireArguments(OpsService.method.setGuard, [input]);
  } catch (error) {
    // eslint-disable-next-line preserve-caught-error -- the Ops answer is the code alone, never the input's wire error
    if (error instanceof WireJsonError) throw new Error('invalid_input');
    throw error;
  }
  if (value.level !== GuardLevel.SHED) return { level: 'normal' };
  return { level: 'shed', reason: value.reason, until: Date.parse(value.until ?? '') };
}

/** The shed in force at `now`, or null: none stored, an unreadable one, or one whose `until` has come. */
export function activeShed(kv: GuardKv, now: number): Shed | null {
  const stored = kv.get<Shed>(GUARD_KEY);
  if (
    stored === undefined ||
    typeof stored.reason !== 'string' ||
    !Number.isFinite(stored.until) ||
    !Number.isFinite(stored.set_at) ||
    stored.until <= now
  )
    return null;
  return stored;
}

/** How old a check's last run must be for the Alarm to run it again at `now`: `normal`, or the shed's spacing. */
export function checkSpacing(kv: GuardKv, now: number, normal: number): number {
  return activeShed(kv, now) === null ? normal : Math.max(normal, SHED_CHECK_SPACING_MS);
}

/** An ops-v1 timestamp: RFC 3339 UTC, without a fraction when it has none. */
function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.000Z$/, 'Z');
}

/** The guard: normal with no fields, or the shed with the jobs it defers. */
export function guardMessage(shed: Shed | null): GuardState {
  return shed === null
    ? create(GuardStateSchema, { level: GuardLevel.NORMAL })
    : create(GuardStateSchema, {
        level: GuardLevel.SHED,
        reason: shed.reason,
        until: iso(shed.until),
        setAt: iso(Math.floor(shed.set_at / 1000) * 1000),
        deferred: [...DEFERRED_JOBS],
      });
}

/** The guard as ops-v1 writes it (setGuard's answer). */
export function guardWire(shed: Shed | null): wire.GuardState {
  return toWire(GuardStateSchema, guardMessage(shed));
}

/**
 * setGuard at `now`: a shed whose `until` is after `now` and at most the contract's 36 hours ahead
 * (OPS_LIMITS.guardMaxAheadSeconds) replaces the stored one, and the same reason and until as stored keep it (its
 * set_at too); normal deletes it. Any other until is `invalid_input`. Answers the guard now in force.
 */
export function applyGuard(kv: GuardKv, request: GuardRequest, now: number): wire.GuardState {
  if (request.level === 'normal') {
    kv.delete(GUARD_KEY);
    return guardWire(null);
  }
  const { reason, until } = request;
  if (!Number.isFinite(until) || until <= now || until - now > OPS_LIMITS.guardMaxAheadSeconds * 1000)
    throw new Error('invalid_input');
  const stored = activeShed(kv, now);
  if (stored !== null && stored.reason === reason && stored.until === until) return guardWire(stored);
  const shed: Shed = { reason, until, set_at: now };
  kv.put(GUARD_KEY, shed);
  return guardWire(shed);
}

/** The status's part of the guard: its state, and the info signal `guard_shed` (`seconds_left`, rounded up) while shed. */
export function guardOps(shed: Shed | null, now: number) {
  const signals: { code: string; severity: Severity; metrics: Record<string, number> }[] =
    shed === null
      ? []
      : [
          {
            code: 'guard_shed',
            severity: Severity.INFO,
            metrics: { seconds_left: Math.max(0, Math.ceil((shed.until - now) / 1000)) },
          },
        ];
  return { guard: guardMessage(shed), signals };
}
