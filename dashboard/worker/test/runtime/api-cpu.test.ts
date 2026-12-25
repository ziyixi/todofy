/**
 * CPU of the owner API requests inside workerd, measured and calibrated by the shared meter (tools/workerd-cpu/workerd-cpu.mts) like the tick in cpu.test.ts. HomeState runs in
 * the same isolate here, so a view's number includes the object's share (building and serializing the view), which
 * Cloudflare meters apart from the fetch handler (a Durable Object invocation, 30 s): an upper bound for the handler.
 *
 * The data is the largest a view sees on a bad day's scale: 16 days of canary runs (the 14 recent kept), 20 Workers
 * with requests today, every app's status and every probe. Requests go through the loopback dev bypass at DEV_NOW
 * (flows.ts), so every run reads the same pinned instant (Access's JWT check is edge-auth's, unchanged by the API).
 *
 * What the bounds guard is the cost of dashboard.ui.v1 (proto/README.md "Cost"): the shared transcoder routes and
 * decodes every request, while the views still pass through as HomeState serialized them (PreEncoded). Measured on the
 * reference machine on 2026-10-02, medians of three isolates, three runs each, before (the hand-written /api/v2
 * routes) and after: the isolate's first API request (the ops view) 4.43-4.73 → 5.12-5.19 ms; the views' first runs
 * 0.8-1.6 → 1.0-2.5 ms and warm medians 1.0-1.3 → 1.26-1.34 ms (a 304 1.0-1.13 → 1.16-1.22); the registry 0.38 warm
 * either way; an owner's write first 1.9-2.3 → 3.1-3.8 ms and warm 0.73-0.83 → 1.15-1.19 ms (the transcoder's strict
 * read of the body, the AIP-155 request log and the answer written by the profile).
 */
import { describe, expect, it } from 'vitest';
import type { AddUsageWindowResponse } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import {
  assertBelow,
  COLD_ISOLATES,
  connectCpuMeter,
  CPU_TEST_TIMEOUT_MS,
  measureInIsolates,
  type Isolate,
  type Measurement,
} from '../../../../tools/workerd-cpu/workerd-cpu.mts';
import { VIEW_BUDGET_SOURCES } from '../../src/api-types.ts';
import { viewSources } from '../../src/registry.ts';
import { usageWithScripts } from '../graphql-fixture.ts';
import { answerProbes, NOW, PATHS, startFlows, type FlowHarness } from './flows.ts';

const COLD_LABEL = "GET ops as the isolate's first API request";
/**
 * The bound of the isolate's first API request, in reference milliseconds: twice the slowest GitHub runner of
 * 2026-12-23 and 24 (4.8-7.4; tools/workerd-cpu/README.md).
 */
const COLD_BOUND_MS = 15;
/** The bound of every other request's first run, in reference milliseconds (one write's: 5.3-6.8 on those runs; the two take twice it). */
const FIRST_BOUND_MS = 14;
/**
 * The bound of a view's warm median, in reference milliseconds. The overview of all apps read 2.0-3.1 on those runs, once
 * over the former bound of 3 with unchanged code; 5 ms more still fail.
 */
const WARM_BOUND_MS = 5;
const WRITE_LABEL = 'POST addUsageWindow, then end';
const WINDOW = { starts_at: new Date(NOW).toISOString(), ends_at: new Date(NOW + 3_600_000).toISOString() };
/**
 * The two writes' warm median bound, in reference milliseconds. Besides the transcoder each re-runs the digest, whose
 * capability clocks, second copies and restore drills took a write to 2.4-3.0 on the runners and locally (2026-12-10),
 * and each source a new app adds costs about 0.1-0.3 more. Allow each 4 ms for this documented work and 0.3 ms more per
 * added source: a doubling still fails.
 */
const WRITES_WARM_BOUND_MS = 2 * (4 + 0.3 * Math.max(0, viewSources() - VIEW_BUDGET_SOURCES));
const RUNS = 11;
const MIN = 60_000;

interface HomeIsolate extends Isolate {
  readonly h: FlowHarness;
}

async function startIsolate(): Promise<HomeIsolate> {
  // Port 0: the OS picks a free port, which the meter reads back from Miniflare.
  const h = await startFlows({ usage: usageWithScripts(20), inspectorPort: 0 });
  try {
    answerProbes(h);
    const day = (offset: number): string => new Date(NOW - (16 - offset) * 86_400_000).toISOString().slice(0, 10);
    for (let i = 0; i < 16; i++) {
      await h.tick(`${day(i)}T16:00:00Z`);
      await h.tick(`${day(i)}T16:30:00Z`);
    }
    await h.tick(NOW - MIN);
    const meter = await connectCpuMeter(h.mf, 'home');
    return {
      h,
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

async function get(h: FlowHarness, path: string, etag?: string): Promise<{ status: number; etag: string | null }> {
  const response = await h.fetch(path, etag === undefined ? {} : { headers: { 'if-none-match': etag } });
  await response.arrayBuffer();
  if (response.status !== 200 && response.status !== 304) throw new Error(`GET ${path}: ${String(response.status)}`);
  return { status: response.status, etag: response.headers.get('etag') };
}

async function session({ h, meter }: HomeIsolate): Promise<Measurement[]> {
  const cold = await meter.measure(COLD_LABEL, () => get(h, PATHS.ops), 1);
  const ops = await get(h, PATHS.ops);
  expect(ops.etag).not.toBeNull();
  const requests: Measurement[] = [
    cold,
    await meter.measure('GET registry', () => get(h, PATHS.registry), RUNS),
    await meter.measure('GET home', () => get(h, PATHS.home), RUNS),
    await meter.measure('GET flows', () => get(h, PATHS.flows), RUNS),
    await meter.measure('GET cloudflare', () => get(h, PATHS.cloudflare), RUNS),
    await meter.measure('GET ops', () => get(h, PATHS.ops), RUNS),
    await meter.measure('GET ops, If-None-Match (304)', () => get(h, PATHS.ops, ops.etag ?? ''), RUNS),
    // Every backup Home can see: one stored status per app, decoded and written by the profile in the Worker.
    await meter.measure('GET backupOverview', () => get(h, PATHS.backupOverview), RUNS),
    // Every declared job with its application's record of it, up to eight runs each.
    await meter.measure('GET jobOverview', () => get(h, PATHS.jobOverview), RUNS),
    // Two weeks of half hours per entry and a month of its counts, folded from the stored days.
    await meter.measure('GET systemOverview', () => get(h, PATHS.systemOverview), RUNS),
  ];
  // An owner's write (CSRF and Origin checked, the request log, the digest judged again), and the one that takes it back.
  requests.push(
    await meter.measure(
      WRITE_LABEL,
      async () => {
        const added = await h.post('/api/v1/usageHistory:addUsageWindow', {
          ...WINDOW,
          request_id: crypto.randomUUID(),
        });
        if (added.status !== 200) throw new Error(`POST addUsageWindow: ${String(added.status)}`);
        const { name } = ((await added.json()) as AddUsageWindowResponse).window;
        const ended = await h.post(`/api/v1/${name}:end`, { request_id: crypto.randomUUID() });
        await ended.arrayBuffer();
        if (ended.status !== 200) throw new Error(`POST end: ${String(ended.status)}`);
      },
      RUNS,
    ),
  );
  return requests;
}

describe('CPU per owner API request', () => {
  it(
    'the views, a conditional view, the backup overview and two owner writes stay below their bounds',
    { timeout: CPU_TEST_TIMEOUT_MS },
    async () => {
      const { reference } = await measureInIsolates(COLD_ISOLATES, startIsolate, session);
      console.log(
        `cpu bounds (reference ms, medians of ${String(COLD_ISOLATES)} isolates): the isolate's first API request < ${COLD_BOUND_MS.toFixed(2)}, ` +
          `other first runs < ${FIRST_BOUND_MS.toFixed(2)}, warm medians < ${WARM_BOUND_MS.toFixed(2)} (the two writes' < ${WRITES_WARM_BOUND_MS.toFixed(2)})`,
      );
      for (const { label, first, median } of reference.values()) {
        if (label === COLD_LABEL) {
          assertBelow(label, first, COLD_BOUND_MS);
          continue;
        }
        assertBelow(`${label}: first run`, first, label === WRITE_LABEL ? 2 * FIRST_BOUND_MS : FIRST_BOUND_MS);
        assertBelow(`${label}: warm median`, median, label === WRITE_LABEL ? WRITES_WARM_BOUND_MS : WARM_BOUND_MS);
      }
    },
  );
});
