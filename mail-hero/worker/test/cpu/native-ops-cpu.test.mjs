// contracts/ops-v1: CPU of Mail Hero's Ops calls inside workerd, against Workers Free's 10 ms per invocation, measured
// and calibrated by the shared meter (tools/workerd-cpu/workerd-cpu.mts): a sampled CPU profile of the Worker's isolate
// around each call, and the machine's speed from a fixed workload run in the same isolate. A second Worker plays the
// dashboard and calls Ops through a real service binding. The coordinator (a Durable Object) runs in Mail Hero's
// isolate here, so a number includes its share of /ops/status and /ops/guard, which Cloudflare meters separately: an
// upper bound for the entrypoint.
//
// What the bounds guard is the cost of ops-v1 on proto/ (the protobuf-es runtime, the wire codec and the contract's
// value rules, checked on every answer). It runs alone and serially (`npm run test:cpu`, its own CI step), never
// beside the other workerd suites of `npm test`: another isolate busy at the same moment is not in the calibration.
// The whole session runs in COLD_ISOLATES fresh isolates (measureInIsolates): each isolate calibrates after its calls,
// so that each first run is the isolate's first run of its path, every number is divided by its own isolate's speed
// (never below 1), and the bounds hold each number's median across the isolates, in milliseconds of the reference
// machine (an Apple M1 Max). A median speed above MAX_SPEED fails the test.
//
// Measured on the reference machine on 2026-10-01: an isolate's first status() took 3.5-7.7 ms of reference time (35
// isolates, median 5.8), the median of three isolates 4.9-6.9 ms; GitHub runners read single isolates 4.8-7.3 ms and
// medians of three 5.0-7.1 ms (the faster runners the higher: their cold runs are relatively slower than the warm
// calibration). Other calls' first runs at most 2.7 ms (runners 3.7); warm medians at most 2.2 ms (status() the
// heaviest: six D1 reads and the coordinator's /ops/status). Before the move onto proto/ the first status() took
// 3.1-5.2 ms. On the service framework GitHub runners read medians of three 6.4-9.2 ms (18 runs of 2026-12-22, median
// 7.5). COLD_BOUND_MS is 11 ms, a fifth above their highest: it keeps a regression out (5 ms more would fail on each of
// those runs), and no longer stands for Free's 10 ms, as the account is on Workers Paid. A warm status() on the framework
// reads 2.1-2.7 ms there (16 runs of that day) and once 3.25 ms, without a change to its code (20 runs beside each other
// with and without that run's change: 2.33 and 2.38 ms), so WARM_STATUS_BOUND_MS is 4 ms, a fifth above. runOp and getOpRun
// (ops.catalog.v1, added 2026-11-28; locally, a loaded machine, medians of six isolates): first runs 1.4 and 0.2 ms
// of reference time, warm medians about 0.3 ms. runOp of retry_failed_deliveries (added with it) is measured on its
// refusal after the coordinator's D1 read; its pass is one more statement in the coordinator, not in the entrypoint.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertBelow,
  COLD_ISOLATES,
  CPU_TEST_TIMEOUT_MS,
  FREE_CPU_MS,
  measureInIsolates,
} from '../../../../tools/workerd-cpu/workerd-cpu.mts';
import { bundle, DASHBOARD_WORKER, ENV, migrate, opsCaller, startIsolate } from './isolate.mjs';

const COLD_LABEL = "status() as the isolate's first Ops call";
/** The bound of the isolate's first status() (the median of COLD_ISOLATES isolates), in reference milliseconds. */
const COLD_BOUND_MS = 1.1 * FREE_CPU_MS;
/** The bound of every other call's first run, in reference milliseconds (today at most 2.7). */
const FIRST_BOUND_MS = 0.8 * FREE_CPU_MS;
/** The bound of a warm status() (shed or not), the heaviest call, in reference milliseconds. */
const WARM_STATUS_BOUND_MS = 0.4 * FREE_CPU_MS;
/** The bound of every other call's warm median, in reference milliseconds (today at most 1.5). */
const WARM_BOUND_MS = 0.3 * FREE_CPU_MS;
const RUNS = 11;
const UNKNOWN_EVENT = '6d3b2f0e-4c1a-4b7e-8a52-0c9e7f1d2a31';
/** An op.catalog run this app does not offer: recorded once (refused), then answered from the ledger. */
const UNKNOWN_OP = {
  run_id: 'op-2026-10-01-00000001',
  op: 'not_offered',
  target: null,
  until: null,
  reason: 'cpu_test',
  via: 'home',
};
/** retry_failed_deliveries on a fresh install (archive mode): refused after the coordinator's one D1 read, then the same run. */
const RETRY_OP = {
  run_id: 'op-2026-10-01-00000002',
  op: 'retry_failed_deliveries',
  target: null,
  until: null,
  reason: 'cpu_test',
  via: 'home',
};

/** A fresh Mail Hero isolate (its D1 migrated, its coordinator constructed) and a dashboard Worker calling its Ops. */
function start(script) {
  const workers = [
    {
      name: 'mail-hero',
      modules: true,
      script,
      compatibilityDate: '2026-12-16',
      d1Databases: { DB: 'ops-cpu' },
      r2Buckets: ['MAIL_STORE'],
      durableObjects: { COORDINATOR: { className: 'MailCoordinator', useSQLite: true } },
      bindings: ENV,
      serviceBindings: { ASSETS: () => new Response('synthetic') },
    },
    DASHBOARD_WORKER,
  ];
  return startIsolate({ workers, prefix: 'mail-hero-ops-cpu-' }, ['mail-hero'], async (mf) => {
    await migrate(mf);
    // Cloudflare meters the coordinator's invocations apart from the entrypoint's; here they share the isolate. So the
    // coordinator is constructed first, through a route that runs none of the ops code (its own /status), and the
    // first status() is the isolate's first run of the Ops code paths (the entrypoint's and /ops/status).
    const coordinators = await mf.getDurableObjectNamespace('COORDINATOR', 'mail-hero');
    const warmed = await coordinators.get(coordinators.idFromName('inbox-v1')).fetch('https://coordinator/status');
    assert.equal(warmed.status, 200);
    return { ops: await opsCaller(mf) };
  });
}

/** One isolate's session: its first status(), then every call's first run and warm runs. */
async function session({ ops, meter }) {
  const until = new Date(Date.now() + 3_600_000).toISOString();
  return [
    await meter.measure(COLD_LABEL, () => ops('status'), 1),
    await meter.measure('status()', async () => assert.equal((await ops('status')).app, 'mail-hero'), RUNS),
    await meter.measure(
      'setGuard(shed), the same input again',
      async () =>
        assert.equal((await ops('setGuard', { level: 'shed', reason: 'd1_reads_high', until })).level, 'shed'),
      RUNS,
    ),
    await meter.measure('status() while shed', () => ops('status'), RUNS),
    await meter.measure(
      'canaryDelivery(unknown)',
      async () => assert.equal((await ops('canaryDelivery', UNKNOWN_EVENT)).state, 'unknown'),
      RUNS,
    ),
    await meter.measure(
      'startCanary (archive mode: unavailable, no write)',
      async () => assert.equal((await ops('startCanary', { run_id: 'canary-2026-10-01' })).reason, 'no_endpoint'),
      RUNS,
    ),
    await meter.measure(
      'runOp(unknown op: refused, then the same run)',
      async () => assert.equal((await ops('runOp', UNKNOWN_OP)).code, 'unknown_op'),
      RUNS,
    ),
    await meter.measure(
      'getOpRun(that run)',
      async () => assert.equal((await ops('getOpRun', UNKNOWN_OP.run_id)).state, 'refused'),
      RUNS,
    ),
    await meter.measure(
      'runOp(retry_failed_deliveries in archive mode: refused after its read, then the same run)',
      async () => assert.equal((await ops('runOp', RETRY_OP)).code, 'forwarding_off'),
      RUNS,
    ),
  ];
}

test(
  "workerd Ops: every call stays well below the Free CPU limit, the isolate's first one too",
  { timeout: CPU_TEST_TIMEOUT_MS },
  async () => {
    const script = await bundle();
    const { reference } = await measureInIsolates(COLD_ISOLATES, () => start(script), session);
    console.log(
      `cpu bounds (reference ms, medians of ${COLD_ISOLATES} isolates): the isolate's first status() < ${COLD_BOUND_MS}, ` +
        `other first runs < ${FIRST_BOUND_MS}, a warm status() < ${WARM_STATUS_BOUND_MS}, other warm medians < ${WARM_BOUND_MS}`,
    );
    assert.equal(reference.size, 9);
    for (const { label, first, median } of reference.values()) {
      if (label === COLD_LABEL) {
        assertBelow(`${label}, the median of ${COLD_ISOLATES} isolates`, first, COLD_BOUND_MS);
        continue;
      }
      assertBelow(`${label}: first run`, first, FIRST_BOUND_MS);
      const warmBound = label.startsWith('status()') ? WARM_STATUS_BOUND_MS : WARM_BOUND_MS;
      assertBelow(`${label}: warm median`, median, warmBound);
    }
  },
);
