/**
 * The only code that calls the apps (docs/design.md §5.1): one wrapper per method of the generated ops-v1 services
 * (proto/ops/v1/ops.proto: OpsService on every app, CanaryProducerService on Mail Hero, CanaryConsumerService on
 * Todofy), each with a timeout, the contract's error codes and the wire codec on both sides: what the dashboard sends
 * is checked with the contract's rules first, every answer is read with them. Results are values, never exceptions.
 */
import { isRecord } from '@ziyixi/backup-copy';
import type { DescMessage, DescMethod } from '@ziyixi/proto/protobuf';
import {
  CanaryConsumerService,
  CanaryDeliverySchema,
  CanaryProducerService,
  CanaryResultSchema,
  ErrorCode,
  ErrorCodeSchema,
  file_ops_v1_ops,
  GuardStateSchema,
  OpsReportItemSchema,
  OpsService,
  OpsStatusSchema,
  StartCanaryResultSchema,
} from '@ziyixi/proto/ops/v1/ops_pb';
import type * as ops from '@ziyixi/proto/ops/v1/ops_wire';
import {
  fieldRules,
  formatMatches,
  fromWireArguments,
  conformWire,
  toWireArguments,
  wireEnum,
  WireJsonError,
  type WireOf,
} from '@ziyixi/proto/wire-json';
import type { AppErrorCode, OpsApp } from './api-types.ts';
import type { Env } from './env.ts';
import { REGISTRY } from './registry.ts';
import type { StatusSource } from './registry-types.ts';
import { severityOf, type SignalCard } from './signal-cards.ts';

export const OPS_TIMEOUT_MS = 10_000;
/** An answer larger than this (as JSON) is `invalid_output`; the contract's bounds keep real ones far smaller. */
export const OPS_MAX_JSON_CHARS = 32_768;

// ---- the contract's values, read from the IDL ------------------------------------------------------

/** An ops_v1 entry's status source: its binding and whether it takes setGuard. */
type OpsSource = Extract<StatusSource, { type: 'ops_v1' }>;
/** The registry's ops_v1 entries by app: the one map of what Home calls, and through which binding. */
const OPS_SOURCES: ReadonlyMap<string, OpsSource> = new Map(
  REGISTRY.entries.flatMap((entry) => (entry.status.type === 'ops_v1' ? [[entry.id, entry.status] as const] : [])),
);
/** Every ops-v1 app Home binds, in registry order (OpsStatus.app is open: any app may answer ops-v1). */
export const OPS_APPS = [...OPS_SOURCES.keys()] as readonly OpsApp[];
/** The codes an Ops method rejects with (`new Error(code)`). */
export const OPS_ERROR_CODES: readonly ops.ErrorCode[] = wireEnum(ErrorCodeSchema, ErrorCode).names;
/** At most this many metrics per digest item. */
export const METRICS_MAX_KEYS = fieldRules(OpsReportItemSchema.field.metrics).maxItems;
/** Whether a name is an ops-v1 `Code` (a signal code, a counter or metric name): the IDL's format, the one definition. */
export function isOpsCode(value: string): boolean {
  return formatMatches(file_ops_v1_ops, 'Code', value);
}
/** Whether a report item's source is an ops-v1 `Source`. */
export function isOpsSource(value: string): boolean {
  return formatMatches(file_ops_v1_ops, 'Source', value);
}

/** A call's value, or its closed error code: the contract's and Home's own, plus `E` where a method rejects with more. */
export type OpsCall<T, E extends string = never> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: AppErrorCode | E };

const TIMEOUT = Symbol('timeout');

/** The binding is absent from this deployment (a local config without it). */
class MissingBinding extends Error {}

/**
 * Runs one RPC call with a timeout and maps every outcome to a value (§5.1). `codes`: the rejections the method has
 * beyond the contract's ErrorCode (ops.catalog.v1's getOpRun: `not_found`), kept as they are; any other is unavailable.
 * `maxChars`: the most the answer's JSON may hold (default: the contract's bound).
 */
export async function callOps<T, E extends string = never>(
  invoke: () => PromiseLike<unknown>,
  guard: Conformer<T>,
  timeoutMs: number = OPS_TIMEOUT_MS,
  codes: readonly E[] = [],
  maxChars: number = OPS_MAX_JSON_CHARS,
): Promise<OpsCall<T, E>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<typeof TIMEOUT>((resolve) => {
      timer = setTimeout(() => {
        resolve(TIMEOUT);
      }, timeoutMs);
    });
    const value = await Promise.race([Promise.resolve().then(invoke), timeout]);
    if (value === TIMEOUT) return { ok: false, code: 'timeout' };
    let size: number;
    try {
      size = JSON.stringify(value).length;
    } catch {
      return { ok: false, code: 'invalid_output' };
    }
    const conformed = size > maxChars ? null : guard(value);
    return conformed === null ? { ok: false, code: 'invalid_output' } : { ok: true, value: conformed };
  } catch (error) {
    if (error instanceof MissingBinding) return { ok: false, code: 'not_configured' };
    const message = error instanceof Error ? error.message : '';
    if ((codes as readonly string[]).includes(message)) return { ok: false, code: message as E };
    return {
      ok: false,
      code: (OPS_ERROR_CODES as readonly string[]).includes(message) ? (message as ops.ErrorCode) : 'unavailable',
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// ---- reading answers ---------------------------------------------------------------------------------
//
// Every answer is read with the contract's rules (the wire codec, a lenient read: the dashboard is a consumer), so a
// buggy release cannot put free text, an address or an extra field into this object's storage or onto the page. The
// consumer rules of the contract (README "Versioning") hold because an app may ship an additive change before this
// Worker is redeployed:
//   - unknown fields are ignored: the reader skips them and the kept value (`conformWire`) has none;
//   - new codes of an open list (`reason`, `waiting_code`) and any `error_code` are kept as they are, if they are
//     codes; the UI shows unknown codes generically;
//   - a new value of an ops-v1 enum (a state, a severity, a health, a level) is refused as invalid_output: the
//     dashboard's flows branch on those, so it does not guess. The IDL says so ((common.wire.v1.closed) on each), and
//     the codec refuses it, as it refuses null for a REQUIRED enum or message ((common.wire.v1.field).non_null).

/** The answer as the contract allows this consumer to keep it (wire JSON, in field order), or null. */
export function conform<D extends DescMessage>(schema: D, value: unknown): WireOf<D> | null {
  try {
    return conformWire(schema, value);
  } catch (error) {
    if (error instanceof WireJsonError) return null;
    throw error;
  }
}

/** A guard for callOps: the conformed value, or null. */
export type Conformer<T> = (value: unknown) => T | null;

const conformer =
  <D extends DescMessage>(schema: D): Conformer<WireOf<D>> =>
  (value) =>
    conform(schema, value);

export const asGuardState: Conformer<ops.GuardState> = conformer(GuardStateSchema);
export const asStartCanaryResult: Conformer<ops.StartCanaryResult> = conformer(StartCanaryResultSchema);
export const asCanaryDelivery: Conformer<ops.CanaryDelivery> = conformer(CanaryDeliverySchema);
export const asCanaryResult: Conformer<ops.CanaryResult> = conformer(CanaryResultSchema);

/**
 * An OpsStatus of entry `source`: a probe's body (probe.ts), whose app Home does not bind. An app says which error it
 * has; how bad each one is stands on its card in `cards`, so whatever the app says of that is not read.
 */
export function asEntryStatus(source: string, cards: readonly SignalCard[]): Conformer<ops.OpsStatus> {
  return (value) => {
    if (!isRecord(value) || !Array.isArray(value.signals)) return conform(OpsStatusSchema, value);
    const signals = value.signals.map((signal: unknown) =>
      isRecord(signal) && typeof signal.code === 'string'
        ? { ...signal, severity: severityOf(cards, source, signal.code) }
        : signal,
    );
    return conform(OpsStatusSchema, { ...value, signals });
  };
}

/** An OpsStatus of `app`, which Home binds (the contract allows every app). */
export function asStatus(app: OpsApp, cards: readonly SignalCard[]): Conformer<ops.OpsStatus> {
  const read = asEntryStatus(app, cards);
  return (value) => {
    const status = read(value);
    return status !== null && status.app === app ? status : null;
  };
}

// ---- sending inputs ------------------------------------------------------------------------------------

/**
 * The arguments for `method` from what the dashboard built, after a strict read with the contract's rules (the
 * dashboard is the producer of an input: what it sends is checked as the app will check it), or null when the
 * contract refuses them. A request is sent in its canonical wire form (field order; a positional method's fields).
 */
export function encode(method: DescMethod, args: readonly unknown[]): unknown[] | null {
  try {
    return toWireArguments(method, fromWireArguments(method, args));
  } catch (error) {
    if (error instanceof WireJsonError) return null;
    throw error;
  }
}

/** The input the contract refuses is never sent: the call answers invalid_input, as the app would. */
const refused: OpsCall<never> = { ok: false, code: 'invalid_input' };

// ---- one wrapper per declared method ---------------------------------------------------------------

/**
 * The methods each app's entrypoints have (the generated services they implement; the website relay's are split over
 * its Ops and WebsiteSync entrypoints); a test compares them with the IDL. An app not listed implements ops-v1's
 * OpsService alone (calledMethods), as the one tools/new_app.py makes does.
 */
export const CALLED_METHODS: { readonly [App in OpsApp]?: readonly string[] } = {
  'mail-hero': ['status', 'setGuard', 'startCanary', 'canaryDelivery', 'runOp', 'getOpRun'],
  todofy: ['status', 'setGuard', 'canaryResult', 'runOp', 'getOpRun'],
  watch: ['status', 'setGuard', 'runOp', 'getOpRun'],
  fleet: ['status', 'setGuard'],
  newsletter: ['status', 'setGuard'],
  'codex-gateway': ['status', 'setGuard'],
  'notion-publish': ['status', 'setGuard', 'getSyncStatus', 'requestSync', 'getSyncRequest'],
  mailsort: ['status', 'setGuard', 'runOp', 'getOpRun'],
  recall: ['status', 'setGuard', 'runOp', 'getOpRun'],
  tasks: ['status', 'setGuard', 'runOp', 'getOpRun'],
  'personal-mcp': ['status', 'setGuard', 'runOp', 'getOpRun'],
  'model-router': ['status', 'setGuard', 'runOp', 'getOpRun', 'listSettings'],
  links: ['status', 'setGuard', 'runOp', 'getOpRun'],
  storage: ['status', 'setGuard', 'runOp', 'getOpRun'],
  'newsletter-console': ['status', 'setGuard'],
};

/** `app`'s methods: its row of CALLED_METHODS, or OpsService's. */
export function calledMethods(app: OpsApp): readonly string[] {
  return CALLED_METHODS[app] ?? ['status', 'setGuard'];
}

export type Bindings = Pick<Env, OpsSource['binding']>;

/** A call on a binding this deployment lacks: callOps answers not_configured. */
export function missing(): Promise<never> {
  return Promise.reject(new MissingBinding('not_configured'));
}

/** The app's `Ops` entrypoint, through the binding its registry entry names; undefined when this deployment lacks it. */
export function opsBinding(env: Bindings, app: OpsApp): ops.OpsService | undefined {
  const source = OPS_SOURCES.get(app);
  return source === undefined ? undefined : env[source.binding];
}

export function opsStatus(env: Bindings, app: OpsApp, cards: readonly SignalCard[]): Promise<OpsCall<ops.OpsStatus>> {
  return callOps(() => opsBinding(env, app)?.status() ?? missing(), asStatus(app, cards));
}

/** setGuard only on an entry the registry guards (`status.guard`); any other is refused before a call. */
export async function opsSetGuard(
  env: Bindings,
  app: OpsApp,
  input: ops.SetGuardInput,
): Promise<OpsCall<ops.GuardState>> {
  if (OPS_SOURCES.get(app)?.guard !== true) return refused;
  const args = encode(OpsService.method.setGuard, [input]);
  if (args === null) return refused;
  const sent = args[0] as ops.SetGuardInput;
  return callOps(() => opsBinding(env, app)?.setGuard(sent) ?? missing(), asGuardState);
}

export async function opsStartCanary(
  env: Bindings,
  input: ops.StartCanaryInput,
): Promise<OpsCall<ops.StartCanaryResult>> {
  const args = encode(CanaryProducerService.method.startCanary, [input]);
  if (args === null) return refused;
  const sent = args[0] as ops.StartCanaryInput;
  return callOps(
    () => (env.MAIL_HERO as Bindings['MAIL_HERO'] | undefined)?.startCanary(sent) ?? missing(),
    asStartCanaryResult,
  );
}

export async function opsCanaryDelivery(env: Bindings, eventId: string): Promise<OpsCall<ops.CanaryDelivery>> {
  const args = encode(CanaryProducerService.method.canaryDelivery, [eventId]);
  if (args === null) return refused;
  const sent = args[0] as string;
  return callOps(
    () => (env.MAIL_HERO as Bindings['MAIL_HERO'] | undefined)?.canaryDelivery(sent) ?? missing(),
    asCanaryDelivery,
  );
}

export async function opsCanaryResult(env: Bindings, eventId: string): Promise<OpsCall<ops.CanaryResult>> {
  const args = encode(CanaryConsumerService.method.canaryResult, [eventId]);
  if (args === null) return refused;
  const sent = args[0] as string;
  return callOps(() => (env.TODOFY as Bindings['TODOFY'] | undefined)?.canaryResult(sent) ?? missing(), asCanaryResult);
}
