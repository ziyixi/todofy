/**
 * CPU of an Alarm with a full operation queue (src/op-queue.ts) inside workerd, measured and calibrated by the shared
 * meter (tools/workerd-cpu/workerd-cpu.mts) like the tick in cpu.test.ts. HomeState's probe (test/stubs/home-queue-probe.js)
 * runs one Alarm at a pinned instant: a Durable Object invocation, which Workers Free limits to 30 s of CPU. The queue
 * holds far more due runs than an Alarm takes (Mail Hero's runs and Home's refreshes), so every measured Alarm reads
 * QUEUE_ROWS_PER_ALARM rows, makes its QUEUE_CALLS_PER_ALARM calls and starts one of Home's operations; the isolate's
 * first one also runs a refresh's status reads and the digest for the first time. The bounds are the tick's
 * (cpu.test.ts): an Alarm's step is bounded the same way, whatever the queue's length.
 */
import { describe, expect, it } from 'vitest';
import {
  assertBelow,
  COLD_ISOLATES,
  connectCpuMeter,
  CPU_TEST_TIMEOUT_MS,
  FREE_CPU_MS,
  measureInIsolates,
  type Isolate,
  type Measurement,
} from '../../../../tools/workerd-cpu/workerd-cpu.mts';
import {
  agentPolicyBindings,
  fixture,
  startHarness,
  storeAgentMode,
  type Harness,
  type QueueProbe,
} from './harness.ts';

/** The isolate's first Alarm, in reference milliseconds: as the tick's first (cpu.test.ts). */
const COLD_BOUND_MS = 2 * FREE_CPU_MS;
/** A warm Alarm's median, in reference milliseconds: as a warm tick's. */
const WARM_BOUND_MS = 0.6 * FREE_CPU_MS;
const RUNS = 11;
const MIN = 60_000;
/** After any wall clock the suite runs on; the canary's hour is 16 UTC, hours away. */
const T0 = Date.parse('2030-01-01T09:00:00Z');
const COLD_LABEL = "the isolate's first Alarm with a full queue";
const WARM_LABEL = "Alarm with a full queue (reads, calls, one of Home's operations)";

interface QueueIsolate extends Isolate {
  readonly h: Harness;
  readonly home: QueueProbe;
}

let ids = 0;
const runId = (): string => `op-00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`;
const row = (fields: Record<string, unknown>): Record<string, unknown> => ({
  run_id: runId(),
  at: T0 + 10 * MIN,
  via: 'ops',
  lease_id: 'l-synthetic',
  request_id: null,
  item: null,
  rule_id: 'R-mail-hero-41',
  kind: 'run',
  app: 'mail-hero',
  op: 'backup_now',
  tier: 'T1',
  undo: 'idempotent',
  target: null,
  until: null,
  params: {},
  undo_of: null,
  state: 'queued',
  ...fields,
});

async function startIsolate(): Promise<QueueIsolate> {
  // A policy the agent may act under, its mode raised below, so that its runs are sent (src/op-queue.ts).
  const h = await startHarness({ inspectorPort: 0, queueProbe: true, bindings: await agentPolicyBindings() });
  try {
    const status = {
      ...((await fixture('OpsStatus/mail-hero-ok.json')) as Record<string, unknown>),
      capabilities: ['canary_producer', 'guard', 'op_catalog'],
    };
    await h.scenarios({ 'mail-hero': { status: { value: status } } });
    await h.scheduled(new Date(T0));
    const home = await h.queue();
    await storeAgentMode(home, 'allow_t1', T0);
    // Far more than the measured Alarms take: Home's refreshes and Mail Hero's runs, interleaved.
    await home.probeRecord(
      Array.from({ length: 240 }, (_, n) =>
        n % 6 === 0
          ? row({ app: 'home', op: 'refresh', rule_id: 'R-home-41', at: T0 + 10 * MIN + n })
          : row({ at: T0 + 10 * MIN + n }),
      ),
    );
    const meter = await connectCpuMeter(h.mf, 'home');
    return {
      h,
      home,
      meter,
      async dispose() {
        meter.close();
        await h.dispose();
      },
    };
  } catch (error) {
    await h.dispose();
    throw error;
  }
}

/** One isolate's session: its first Alarm, then RUNS Alarms twenty seconds apart. */
async function session({ h, home, meter }: QueueIsolate): Promise<Measurement[]> {
  let at = T0 + 11 * MIN;
  const cold = await meter.measure(COLD_LABEL, () => home.probeAlarm(at), 1);
  const warm = await meter.measure(
    WARM_LABEL,
    () => {
      at += 20_000;
      return home.probeAlarm(at);
    },
    RUNS,
  );
  // The Alarms reached Mail Hero's runOp, at most their calls each.
  const calls = (await h.calls('mail-hero')).filter((call) => call.method === 'runOp' || call.method === 'getOpRun');
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.length).toBeLessThanOrEqual(4 * (RUNS + 1));
  return [cold, warm];
}

describe('workerd CPU of an Alarm with a full operation queue', () => {
  it("stays within the tick's bounds, the isolate's first Alarm too", { timeout: CPU_TEST_TIMEOUT_MS }, async () => {
    const { reference } = await measureInIsolates(COLD_ISOLATES, startIsolate, session);
    console.log(
      `cpu bounds (reference ms, medians of ${String(COLD_ISOLATES)} isolates): first < ${COLD_BOUND_MS.toFixed(2)}, warm median < ${WARM_BOUND_MS.toFixed(2)}`,
    );
    assertBelow(COLD_LABEL, reference.get(COLD_LABEL)?.first, COLD_BOUND_MS);
    assertBelow('a warm Alarm', reference.get(WARM_LABEL)?.median, WARM_BOUND_MS);
  });
});
