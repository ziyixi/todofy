/**
 * ops-v1's status() as every app writes it (contracts/ops-v1 "status()"): the timestamps, the signals in the contract's
 * order, the owner UI's URL, the health, and the down status when the store cannot answer. A signal is a code with its
 * numbers; what it costs the owner is on its card (app.toml `[[signals]]`), never said here. The app keeps its signals,
 * counters and modes.
 */
import { create } from '@ziyixi/proto/protobuf';
import { file_ops_v1_ops, GuardLevel, Health, OpsStatusSchema, SignalSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import { JobSchema } from '@ziyixi/proto/common/jobs/v1/jobs_pb';
import type { Job } from '@ziyixi/proto/common/jobs/v1/jobs_wire';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { fieldRules, formatMatches, fromWire, toWire } from '@ziyixi/proto/wire-json';

/** An ops-v1 timestamp: RFC 3339 UTC without milliseconds, e.g. 2026-10-01T14:00:00Z. */
export function statusTime(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

/** What an error costs the owner, as its card says (`loss`): something `now`, something `later`, or `nothing`. */
export type Loss = 'now' | 'later' | 'nothing';
/** The cards of an app's status: every code it may carry (`src/signals.ts`, which the service catalog writes). */
export type Cards = Readonly<Record<string, Loss>>;

/** One of a status's signals, as any part of the app gives it. */
export interface SignalFacts<Code extends string = string> {
  readonly code: Code;
  readonly metrics?: Readonly<Record<string, number>>;
  /** An ops-v1 timestamp: since when it holds. */
  readonly since?: string | undefined;
}

/** One of a status's signals: a code, its metrics and, when known, since when it holds (ms). */
export function statusSignal<const Code extends string>(
  code: Code,
  metrics: Readonly<Record<string, number>> = {},
  since?: number,
): SignalFacts<Code> {
  return { code, metrics, ...(since === undefined ? {} : { since: statusTime(since) }) };
}

/** Names as a signal's metrics, each 1: what is wrong of several things that can be. */
export const flagMetrics = (names: readonly string[]): Record<string, number> =>
  Object.fromEntries(names.map((name) => [name, 1]));

/** How many of a signal's numbers may say why: the contract allows 12 in all. */
const CAUSES_SHOWN = 8;
/**
 * Why, as a signal's metrics: `cause_<code>` with how many of the things that failed it holds for, the most frequent
 * first. A code is one of the app's own, never text from outside. Whoever repairs the error reads the status and not
 * the app's data, so the code is what tells them where to look.
 */
export function causeMetrics(
  failed: Iterable<readonly [code: string | null | undefined, count: number]>,
): Record<string, number> {
  const causes = new Map<string, number>();
  for (const [code, count] of failed) {
    if (code === null || code === undefined || code === '') continue;
    const name = `cause_${code.toLowerCase().replace(/[^a-z0-9]+/gu, '_')}`.slice(0, 64);
    causes.set(name, (causes.get(name) ?? 0) + count);
  }
  return Object.fromEntries([...causes].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).slice(0, CAUSES_SHOWN));
}

/**
 * The signals of the owner's login: `access_not_configured` while `problems` names a setting that keeps every owner
 * request from being verified (@ziyixi/worker-kit owner-service `accessProblems`), each a metric of 1, so the report
 * says which to set.
 */
export const accessSignals = (problems: readonly string[]): SignalFacts<'access_not_configured'>[] =>
  problems.length === 0 ? [] : [statusSignal('access_not_configured', flagMetrics(problems))];

const LOSSES: readonly Loss[] = ['now', 'later', 'nothing'];
/** A code without a card still goes out, so that Home sees it and has the card written. */
const lossOf = (cards: Cards, code: string): Loss => (Object.hasOwn(cards, code) ? cards[code] : undefined) ?? 'later';

/** The contract's order of signals: what costs the owner most first, then by code. */
const inOrder =
  (cards: Cards) =>
  (a: SignalFacts, b: SignalFacts): number =>
    LOSSES.indexOf(lossOf(cards, a.code)) - LOSSES.indexOf(lossOf(cards, b.code)) ||
    (a.code < b.code ? -1 : a.code > b.code ? 1 : 0);

/** The owner UI's URL, `https://<host>/` or its `path` there, when it keeps the contract's `HttpsUrl` format; else none. */
export function uiUrl(host: string | null, path = '/'): string | undefined {
  if (host === null) return undefined;
  const url = `https://${host}${path}`;
  return formatMatches(file_ops_v1_ops, 'HttpsUrl', url) ? url : undefined;
}

/** What a status names whether its store answers or not. */
export interface StatusFrame<C extends Cards = Cards> {
  /** OpsStatus.app. */
  readonly app: string;
  /** The app's cards: its status carries no other code. */
  readonly cards: C;
  /** The app's clock (ms): the status's generated_at. */
  readonly now: number;
  /** The owner UI's host, or null. */
  readonly host: string | null;
  /** Where the owner UI lies on that host; `/` without one. */
  readonly uiPath?: string;
  /** Writes generated_at with its milliseconds, for an app whose answers always had them; ops-v1 allows both. */
  readonly milliseconds?: boolean;
  /** What this release supports: facts of the version, so a status the store could not answer names them too. */
  readonly capabilities: readonly string[];
  /**
   * The modes known without the store (the deployment's variables, contracts/ops-v1 deployment-modes.json): the
   * whole of a down status's modes.
   */
  readonly knownModes: Readonly<Record<string, boolean>>;
}

/** What the app's store says, read by `writeStatus`. */
export interface StatusRead<Code extends string = string> {
  /** Its modes. `maintenance` is the one that says it refuses every request: its health is then down. */
  readonly modes: Readonly<Record<string, boolean>>;
  /** Its signals in any order: the status writes them in the contract's order, at most as many as it allows. */
  readonly signals: readonly SignalFacts<Code>[];
  /** Which of the signals that cost something say the app itself is not well; every one of them without this. */
  readonly degrades?: (signal: SignalFacts<Code>) => boolean;
  /** Down for a reason that is no mode: it cannot read what it works on. */
  readonly down?: boolean;
  readonly counters: Readonly<Record<string, number>>;
  /** When the last complete backup finished, an ops-v1 timestamp; none or null before one. */
  readonly lastBackupAt?: string | null | undefined;
  /** Its scheduled jobs as their record tells them (@ziyixi/worker-jobs `report`). */
  readonly jobs?: readonly Job[];
}

/** What one part of the app says of itself (its backup, the second copy, its own work): all of it may be empty. */
export type StatusPart<Code extends string = string> = Partial<JoinedParts<Code>>;
type JoinedParts<Code extends string> = Pick<StatusRead<Code>, 'signals' | 'counters' | 'lastBackupAt' | 'jobs'>;

/** One read from the app's parts, their counters in the parts' order; the last part that names a backup says when. */
export function joinParts<Code extends string = never>(...parts: readonly StatusPart<Code>[]): JoinedParts<Code> {
  return {
    signals: parts.flatMap(({ signals }) => signals ?? []),
    counters: Object.assign({}, ...parts.map(({ counters }) => counters ?? {})) as Record<string, number>,
    lastBackupAt: parts.findLast(({ lastBackupAt }) => lastBackupAt != null)?.lastBackupAt,
    jobs: parts.flatMap(({ jobs }) => jobs ?? []),
  };
}

/** The scheduled jobs' records as a status holds them, for an app that writes its status itself. */
export const jobRecords = (jobs: readonly Job[] = []) => jobs.map((job) => fromWire(JobSchema, job).message);

function healthOf<Code extends string>(cards: Cards, { modes, down, degrades, signals }: StatusRead<Code>): Health {
  if (modes['maintenance'] === true || down === true) return Health.DOWN;
  const unwell = signals.some((signal) => lossOf(cards, signal.code) !== 'nothing' && (degrades?.(signal) ?? true));
  return unwell ? Health.DEGRADED : Health.OK;
}

/**
 * status() in wire JSON: what `read` reads from the store, its health degraded when a signal's card says it costs the
 * owner something, down in maintenance or when the app says so. When `read` throws, or its answer breaks the contract,
 * the status is down with `status_unavailable` and the known modes.
 */
export function writeStatus<const C extends Cards>(
  frame: StatusFrame<C>,
  read: () => StatusRead<NoInfer<keyof C & string>>,
): wire.OpsStatus {
  const url = uiUrl(frame.host, frame.uiPath);
  const base = {
    version: 'ops-v1',
    app: frame.app,
    generatedAt: frame.milliseconds === true ? new Date(frame.now).toISOString() : statusTime(frame.now),
    ...(url === undefined ? {} : { uiUrl: url }),
    // Always normal (ops.proto OpsStatus.guard); it goes in the next release.
    guard: { level: GuardLevel.NORMAL },
    capabilities: [...frame.capabilities],
  };
  try {
    const found = read();
    const signals = [...found.signals].sort(inOrder(frame.cards));
    return toWire(
      OpsStatusSchema,
      create(OpsStatusSchema, {
        ...base,
        health: healthOf(frame.cards, found),
        modes: { ...found.modes },
        signals: signals.slice(0, fieldRules(OpsStatusSchema.field.signals).maxItems).map(({ code, metrics, since }) =>
          create(SignalSchema, {
            code,
            metrics: { ...metrics },
            ...(since === undefined ? {} : { since }),
          }),
        ),
        counters: { ...found.counters },
        ...(found.lastBackupAt == null ? {} : { lastBackupAt: found.lastBackupAt }),
        jobs: jobRecords(found.jobs),
      }),
    );
  } catch {
    return toWire(
      OpsStatusSchema,
      create(OpsStatusSchema, {
        ...base,
        health: Health.DOWN,
        modes: { ...frame.knownModes },
        signals: [{ code: 'status_unavailable' }],
      }),
    );
  }
}
