import { describe, expect, it, vi } from 'vitest';
import reviewedQuery from './fixtures/usage-query-reviewed.graphql?raw';
import { type QuotaRow } from '../src/api-types.ts';
import { ALLOWANCES, FREE_QUOTA_RESOURCES, PAID_ALLOWANCES, PAID_QUOTA_RESOURCES } from '../src/limits.ts';
import { billingPeriod } from '../src/time.ts';
import limitsDoc from '../../docs/limits.md?raw';
import {
  DATASET_LIMITS,
  GRAPHQL_URL,
  R2_ASSUMED_CLASS_A,
  R2_CLASS_A,
  R2_CLASS_B,
  R2_FREE,
  USAGE_QUERY,
  fetchUsage,
  parseUsage,
  projection,
  usageVariables,
  type FetchLike,
} from '../src/usage.ts';
import {
  REALISTIC_USAGE,
  SYNTHETIC_D1,
  SYNTHETIC_NS,
  aiNeurons,
  graphqlBody,
  graphqlBodyWithAiError,
  usageWithScripts,
} from './graphql-fixture.ts';

const NOW = Date.parse('2026-09-29T12:00:00Z');
const TOKEN = 'synthetic-analytics-token-000000000000';
const ACCOUNT = '0'.repeat(32);

function row(rows: readonly QuotaRow[], id: QuotaRow['id']): QuotaRow {
  const found = rows.find((r) => r.id === id);
  if (found === undefined) throw new Error(`missing ${id}`);
  return found;
}

const normalise = (text: string): string => text.replace(/\s+/g, ' ').trim();

describe('the usage query', () => {
  it('matches the frozen reviewed query verbatim', () => {
    expect(reviewedQuery.trim()).not.toBe('');
    expect(normalise(USAGE_QUERY)).toBe(normalise(reviewedQuery));
  });

  it('marks a dataset truncated at the same row limit the query asks for', () => {
    const asked = Object.fromEntries(
      [...USAGE_QUERY.matchAll(/(\w+): \w+\(limit: (\d+),/g)].map(([, name = '', limit]) => [name, Number(limit)]),
    );
    expect(asked).toEqual(DATASET_LIMITS);
  });

  it('asks for the UTC day so far, calendar month, and Paid billing period', () => {
    expect(usageVariables(ACCOUNT, Date.parse('2026-09-29T12:34:56.789Z'))).toEqual({
      a: ACCOUNT,
      day: '2026-09-29',
      sizesFrom: '2026-09-28',
      start: '2026-09-29T00:00:00Z',
      end: '2026-09-29T12:34:56Z',
      month: '2026-09-01',
      billingDay: '2026-09-24',
      billingStart: '2026-09-24T00:00:00Z',
    });
  });

  it('tracks subscription billing periods across calendar months without resetting on the 1st', () => {
    expect(billingPeriod(Date.parse('2026-11-24T10:00:00Z'))).toMatchObject({
      startDay: '2026-11-24',
      endDay: '2026-12-23',
    });
    // Across Dec 1 UTC: still stays in the 11-24 .. 12-23 billing cycle (no early reset).
    expect(billingPeriod(Date.parse('2026-12-01T12:00:00Z'))).toMatchObject({
      startDay: '2026-11-24',
      endDay: '2026-12-23',
    });
    // Next cycle starts on Dec 24 00:00 UTC.
    expect(billingPeriod(Date.parse('2026-12-24T00:00:00Z'))).toMatchObject({
      startDay: '2026-12-24',
      endDay: '2027-01-23',
    });
    // Even with a higher anchor day (e.g. 28), the initial Nov-24 upgrade period never includes pre-upgrade days.
    expect(billingPeriod(Date.parse('2026-11-25T12:00:00Z'), 28)).toMatchObject({
      startDay: '2026-11-24',
      endDay: '2026-11-27',
    });
  });

  it('has one allowance per resource, with a Cloudflare docs source', () => {
    for (const id of FREE_QUOTA_RESOURCES) {
      expect(ALLOWANCES[id].source).toMatch(/^https:\/\/developers\.cloudflare\.com\//);
      // Workers AI is the one daily row that never sheds under Free (limits.md §1).
      expect(ALLOWANCES[id].guardTrigger).toBe(ALLOWANCES[id].period !== 'storage' && id !== 'ai_neurons');
    }
    for (const id of PAID_QUOTA_RESOURCES) {
      expect(PAID_ALLOWANCES[id].source).toMatch(/^https:\/\/developers\.cloudflare\.com\//);
      // Paid monthly quotas alert instead of shedding daily apps.
      expect(PAID_ALLOWANCES[id].guardTrigger).toBe(false);
    }
  });
});

describe('parseUsage', () => {
  it('maps every dataset with its unit (design.md §7.3)', () => {
    const data = parseUsage(
      graphqlBody({
        workersRequests: 81_000,
        d1RowsRead: 4_100_000,
        d1RowsWritten: 5_000,
        d1Sizes: [300_000_000, 100_000_000],
        doRequests: 900,
        doActiveTimeUs: 3_600_000_000,
        doRowsRead: 10,
        doRowsWritten: 20,
        r2Ops: [
          { actionType: 'PutObject', bucketName: 'b1', requests: 100 },
          { actionType: 'ListObjects', bucketName: 'b2', requests: 50 },
          { actionType: 'GetObject', bucketName: 'b1', requests: 400 },
          { actionType: 'HeadObject', bucketName: 'b2', requests: 100 },
          { actionType: 'DeleteObject', bucketName: 'b1', requests: 999 },
          { actionType: 'SomeFutureOperation', bucketName: 'b2', requests: 7 },
        ],
        r2Storage: [
          { bucketName: 'b1', payloadSize: 2_000_000_000, metadataSize: 5_000_000 },
          { bucketName: 'b2', payloadSize: 1_000_000_000, metadataSize: 0 },
        ],
      }),
      NOW,
    );
    expect(data).not.toBeNull();
    const rows = data?.rows ?? [];
    expect(rows.map((r) => r.id)).toEqual(FREE_QUOTA_RESOURCES);
    expect(row(rows, 'workers_requests')).toMatchObject({
      used: 81_000,
      limit: 100_000,
      percent: 81,
      period: 'daily',
      guard_trigger: true,
    });
    expect(row(rows, 'workers_requests').breakdown).toEqual([
      { name: 'mail-hero', value: 60_750 },
      { name: 'todofy', value: 20_250 },
    ]);
    expect(row(rows, 'd1_rows_read')).toMatchObject({ used: 4_100_000, percent: 82 });
    expect(row(rows, 'd1_storage')).toMatchObject({
      used: 400_000_000,
      percent: 8,
      guard_trigger: false,
      projected: null,
    });
    expect(row(rows, 'd1_database_max')).toMatchObject({ used: 300_000_000, percent: 60 });
    // 3600 s active x 0.128 GB = 460.8 GB-s.
    expect(row(rows, 'do_duration')).toMatchObject({ used: 460.8, unit: 'gb_seconds' });
    expect(row(rows, 'do_storage')).toMatchObject({ used: null, percent: null, projected: null });
    // Class A: PutObject + ListObjects + the unclassified operation (cautious); DeleteObject is free.
    expect(row(rows, 'r2_class_a')).toMatchObject({ used: 157, period: 'monthly' });
    expect(row(rows, 'r2_class_b')).toMatchObject({ used: 500 });
    expect(data?.unclassified_r2_operations).toBe(7);
    expect(row(rows, 'r2_storage')).toMatchObject({ used: 3_005_000_000 });
    expect(rows.every((r) => !r.truncated)).toBe(true);
  });

  it('counts the bulk DeleteObjects as Class A without calling it unclassified (seen live 2026-09-30)', () => {
    // Every actionType the live account returned in the verified sample: none is unclassified.
    const data = parseUsage(
      graphqlBody({
        r2Ops: [
          { actionType: 'PutObject', bucketName: 'b1', requests: 10 },
          { actionType: 'CompleteMultipartUpload', bucketName: 'b1', requests: 2 },
          { actionType: 'DeleteObjects', bucketName: 'b1', requests: 3 },
          { actionType: 'GetBucketLifecycleConfiguration', bucketName: 'b2', requests: 4 },
          { actionType: 'PutBucket', bucketName: 'b2', requests: 1 },
        ],
      }),
      NOW,
    );
    expect(row(data?.rows ?? [], 'r2_class_a')).toMatchObject({ used: 16 });
    expect(row(data?.rows ?? [], 'r2_class_b')).toMatchObject({ used: 4 });
    expect(data?.unclassified_r2_operations).toBe(0);
  });

  it('documents every R2 operation it classifies (limits.md)', () => {
    for (const action of [...R2_CLASS_A, ...R2_CLASS_B, ...R2_FREE, ...R2_ASSUMED_CLASS_A]) {
      expect(limitsDoc).toContain(`\`${action}\``);
    }
  });

  it('projects daily use over the UTC day and monthly use over the month', () => {
    const rows = parseUsage(graphqlBody({ workersRequests: 30_000 }), NOW)?.rows ?? [];
    // Half the day gone: twice the use.
    expect(row(rows, 'workers_requests')).toMatchObject({ projected: 60_000, projected_percent: 60 });
    // Not in the first 3 hours: a burst just after midnight would read as ~20x the day.
    expect(projection('daily', 100, Date.parse('2026-09-29T01:05:00Z'))).toBeNull();
    expect(projection('daily', 100, Date.parse('2026-09-29T02:59:00Z'))).toBeNull();
    expect(projection('daily', 100, Date.parse('2026-09-29T03:00:00Z'))).toBe(800);
    expect(projection('monthly', 100, Date.parse('2026-09-01T23:00:00Z'))).toBeNull();
    expect(projection('monthly', 100, Date.parse('2026-09-03T23:00:00Z'), undefined, 1000)).toBeNull();
    // Genuine early runaway (>= 20% of monthly cap within the first 3 days) still projects immediately.
    expect(projection('monthly', 200, Date.parse('2026-09-02T00:00:00Z'), undefined, 1000)).toBe(6000);
    expect(projection('monthly', 100, Date.parse('2026-09-04T00:00:00Z'), undefined, 1000)).toBe(1000);
    expect(projection('monthly', 100, Date.parse('2026-09-16T00:00:00Z'))).toBe(200);
    expect(projection('storage', 100, NOW)).toBeNull();
    expect(projection('daily', null, NOW)).toBeNull();
  });

  it('marks a dataset that returned as many rows as its limit as truncated', () => {
    const r2Ops = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ actionType: 'GetObject', bucketName: `b${String(i)}`, requests: 1 }));
    const rows = parseUsage(graphqlBody({ r2Ops: r2Ops(250) }), NOW)?.rows ?? [];
    expect(row(rows, 'r2_class_b')).toMatchObject({ used: 250, truncated: true });
    expect(row(rows, 'r2_class_b').breakdown).toHaveLength(5);
    expect(row(parseUsage(graphqlBody({ r2Ops: r2Ops(249) }), NOW)?.rows ?? [], 'r2_class_b').truncated).toBe(false);
  });

  it("reads the account's current Durable Object classes and buckets untruncated", () => {
    // The 2026-11-02 account: 13 Durable Object classes and 14 buckets, each bucket with four billed actions this month.
    const doScripts = Array.from({ length: 13 }, (_, i) => ({
      script: `do-${String(i)}`,
      requests: 100 + i,
      errors: 0,
    }));
    const doNamespaces = Array.from({ length: 13 }, (_, i) => ({
      id: `ns-${String(i)}`,
      activeTimeUs: 1_000_000,
      rowsRead: 1,
      rowsWritten: 1,
    }));
    const r2Ops = Array.from({ length: 14 }, (_, i) =>
      ['PutObject', 'ListObjects', 'GetObject', 'HeadObject'].map((actionType) => ({
        actionType,
        bucketName: `b${String(i)}`,
        requests: 1,
      })),
    ).flat();
    const r2Storage = Array.from({ length: 14 }, (_, i) => ({
      bucketName: `b${String(i)}`,
      payloadSize: 1000,
      metadataSize: 0,
    }));
    const rows = parseUsage(graphqlBody({ doScripts, doNamespaces, r2Ops, r2Storage }), NOW)?.rows ?? [];
    expect(row(rows, 'do_requests')).toMatchObject({ used: 13 * 100 + 78, truncated: false });
    expect(row(rows, 'do_requests').breakdown[0]).toEqual({ name: 'do-12', value: 112 });
    expect(row(rows, 'do_duration')).toMatchObject({ truncated: false });
    expect(row(rows, 'r2_class_a')).toMatchObject({ used: 28, truncated: false });
    expect(row(rows, 'r2_class_b')).toMatchObject({ used: 28, truncated: false });
    expect(row(rows, 'r2_storage')).toMatchObject({ used: 14_000, truncated: false });
    // A full page of the new cap is still a lower bound.
    const full =
      parseUsage(
        graphqlBody({
          doScripts: Array.from({ length: 250 }, (_, i) => ({ script: `do-${String(i)}`, requests: 1, errors: 0 })),
        }),
        NOW,
      )?.rows ?? [];
    expect(row(full, 'do_requests')).toMatchObject({ used: 250, truncated: true });
  });

  it('reads empty storage datasets as no data, never 0', () => {
    const rows = parseUsage(graphqlBody({ d1Sizes: [], r2Storage: [] }), NOW)?.rows ?? [];
    expect(row(rows, 'd1_storage').used).toBeNull();
    expect(row(rows, 'd1_database_max').used).toBeNull();
    expect(row(rows, 'r2_storage').used).toBeNull();
  });

  it('refuses a body without the account or a dataset', () => {
    expect(parseUsage({ data: { viewer: { accounts: [] } } }, NOW)).toBeNull();
    expect(parseUsage(null, NOW)).toBeNull();
    const body = graphqlBody() as { data: { viewer: { accounts: Record<string, unknown>[] } } };
    delete body.data.viewer.accounts[0]?.r2ops;
    expect(parseUsage(body, NOW)).toBeNull();
  });
});

describe('parseUsage: Workers AI neurons', () => {
  it('is part of the one query, over the same UTC day window as the Worker requests', () => {
    expect(USAGE_QUERY).toContain(
      'ai: aiInferenceAdaptiveGroups(limit: 20, filter: {datetime_geq: $start, datetime_leq: $end}) { sum { totalNeurons } dimensions { modelId } }',
    );
    expect(ALLOWANCES.ai_neurons).toMatchObject({
      period: 'daily',
      unit: 'neurons',
      limit: 10_000,
      guardTrigger: false,
      source: 'https://developers.cloudflare.com/workers-ai/platform/pricing/',
    });
  });

  it('reads an answered [] as 0 used, not as no data', () => {
    const ai = row(parseUsage(graphqlBody({ aiModels: [] }), NOW)?.rows ?? [], 'ai_neurons');
    expect(ai).toMatchObject({
      used: 0,
      limit: 10_000,
      percent: 0,
      projected: 0,
      projected_percent: 0,
      guard_trigger: false,
      truncated: false,
      breakdown: [],
    });
  });

  it('sums neurons over models, lists the top models as the breakdown and projects the day', () => {
    const rows = parseUsage(graphqlBody(aiNeurons(30)), NOW)?.rows ?? [];
    // 12:00 UTC: half the day gone, so 3,000 neurons project to 6,000 (60 %).
    expect(row(rows, 'ai_neurons')).toMatchObject({
      period: 'daily',
      unit: 'neurons',
      used: 3000,
      percent: 30,
      projected: 6000,
      projected_percent: 60,
    });
    expect(row(rows, 'ai_neurons').breakdown).toEqual([
      { name: '@cf/meta/llama-3.1-8b-instruct', value: 2250 },
      { name: '@cf/baai/bge-m3', value: 750 },
    ]);
  });

  it('keeps fractional neurons to one decimal, sums a repeated model and caps the breakdown at 5', () => {
    const aiModels = [
      { model: 'm-a', neurons: 10.04 },
      { model: 'm-a', neurons: 5.02 },
      ...Array.from({ length: 6 }, (_, i) => ({ model: `m-${String(i)}`, neurons: i + 1 })),
    ];
    const ai = row(parseUsage(graphqlBody({ aiModels }), NOW)?.rows ?? [], 'ai_neurons');
    expect(ai.used).toBe(36.1);
    expect(ai.breakdown).toHaveLength(5);
    expect(ai.breakdown[0]).toEqual({ name: 'm-a', value: 15.1 });
  });

  it('marks a full page of 20 models as truncated', () => {
    const aiModels = Array.from({ length: 20 }, (_, i) => ({ model: `m-${String(i)}`, neurons: 1 }));
    expect(row(parseUsage(graphqlBody({ aiModels }), NOW)?.rows ?? [], 'ai_neurons')).toMatchObject({
      used: 20,
      truncated: true,
    });
  });

  it('shows no data for a missing `ai` dataset without refusing the other rows', () => {
    const data = parseUsage(graphqlBody({ omitAi: true, workersRequests: 500 }), NOW);
    expect(data).not.toBeNull();
    expect(row(data?.rows ?? [], 'ai_neurons')).toMatchObject({ used: null, percent: null, projected: null });
    expect(row(data?.rows ?? [], 'workers_requests').used).toBe(500);
  });
});

describe('parseUsage per script and per resource (design-v2.md §4)', () => {
  it("keeps each script's requests, errors, subrequests, CPU quantiles and DO invocations", () => {
    const data = parseUsage(graphqlBody(REALISTIC_USAGE), NOW);
    expect(data?.workers_truncated).toBe(false);
    expect(data?.scripts).toEqual([
      {
        script: 'mail-hero',
        requests: 268,
        errors: 0,
        subrequests: 41,
        cpu_p50_us: 1123,
        cpu_p99_us: 4811,
        do_requests: 612,
        do_errors: 0,
      },
      {
        script: 'todofy',
        requests: 214,
        errors: 2,
        subrequests: 58,
        cpu_p50_us: 902,
        cpu_p99_us: 3599,
        do_requests: null,
        do_errors: null,
      },
      {
        script: 'home',
        requests: 118,
        errors: 0,
        subrequests: 29,
        cpu_p50_us: 811,
        cpu_p99_us: 2904,
        do_requests: 136,
        do_errors: 0,
      },
      {
        script: 'todofy-core',
        requests: 96,
        errors: 0,
        subrequests: 37,
        cpu_p50_us: 1403,
        cpu_p99_us: 6207,
        do_requests: 632,
        do_errors: 0,
      },
      {
        script: 'ziyixi-notion-publish',
        requests: 16,
        errors: 1,
        subrequests: 48,
        cpu_p50_us: 2312,
        cpu_p99_us: 7402,
        do_requests: null,
        do_errors: null,
      },
    ]);
    // The quota rows are unchanged by the per-script parse.
    expect(row(data?.rows ?? [], 'workers_requests')).toMatchObject({ used: 712 });
    expect(row(data?.rows ?? [], 'do_requests')).toMatchObject({ used: 1380 });
  });

  it('keeps a script seen only in doInv, sums a repeated name and reads a missing quantile as null', () => {
    const body = graphqlBody({
      scripts: [
        { script: 'a', requests: 5, errors: 1, subrequests: 2, cpuP50: 100, cpuP99: 900 },
        { script: 'a', requests: 7, errors: 0, subrequests: 1, cpuP50: 300, cpuP99: 200 },
      ],
      doScripts: [{ script: 'do-only', requests: 30, errors: 2 }],
    }) as { data: { viewer: { accounts: { workers: { quantiles?: unknown }[] }[] } } };
    delete body.data.viewer.accounts[0]?.workers[1]?.quantiles;
    const data = parseUsage(body, NOW);
    expect(data?.scripts).toEqual([
      {
        script: 'a',
        requests: 12,
        errors: 1,
        subrequests: 3,
        cpu_p50_us: 100,
        cpu_p99_us: 900,
        do_requests: null,
        do_errors: null,
      },
      {
        script: 'do-only',
        requests: 0,
        errors: 0,
        subrequests: 0,
        cpu_p50_us: null,
        cpu_p99_us: null,
        do_requests: 30,
        do_errors: 2,
      },
    ]);
  });

  it.each([0, 5, 20, 200])('parses %i scripts, and a full page of 200 as truncated', (count) => {
    const data = parseUsage(graphqlBody(usageWithScripts(count)), NOW);
    expect(data?.scripts.filter((s) => s.requests > 0)).toHaveLength(count);
    expect(data?.workers_truncated).toBe(count >= 200);
    expect(row(data?.rows ?? [], 'workers_requests').truncated).toBe(count >= 200);
    expect(new Set(data?.scripts.map((s) => s.script)).size).toBe(data?.scripts.length);
  });

  it('splits invocation statuses cleanly and weights cpu_p50_us by requests across status slices', () => {
    const body = graphqlBody({
      scripts: [],
      doScripts: [],
    }) as {
      data: {
        viewer: {
          accounts: {
            workers: unknown[];
            doInv: unknown[];
          }[];
        };
      };
    };
    const account = body.data.viewer.accounts[0];
    if (account === undefined) throw new Error('missing account');
    account.workers = [
      {
        sum: { requests: 1000, errors: 0, subrequests: 20 },
        dimensions: { scriptName: 'router', status: 'success' },
        quantiles: { cpuTimeP50: 800, cpuTimeP99: 3000 },
      },
      {
        sum: { requests: 2, errors: 2, subrequests: 0 },
        dimensions: { scriptName: 'router', status: 'exceededResources' },
        quantiles: { cpuTimeP50: 50000, cpuTimeP99: 50000 },
      },
      {
        sum: { requests: 5, errors: 0, subrequests: 0 },
        dimensions: { scriptName: 'router', status: 'clientDisconnected' },
        quantiles: { cpuTimeP50: 1200, cpuTimeP99: 2000 },
      },
      {
        sum: { requests: 3, errors: 3, subrequests: 1 },
        dimensions: { scriptName: 'router', status: 'scriptThrewException' },
        quantiles: { cpuTimeP50: 2500, cpuTimeP99: 4000 },
      },
    ];
    account.doInv = [
      {
        sum: { requests: 90, errors: 0 },
        dimensions: { scriptName: 'router', namespaceId: 'ns-1', status: 'success' },
      },
      {
        sum: { requests: 1, errors: 1 },
        dimensions: { scriptName: 'router', namespaceId: 'ns-1', status: 'exceededResources' },
      },
      {
        sum: { requests: 4, errors: 0 },
        dimensions: { scriptName: 'router', namespaceId: 'ns-1', status: 'clientDisconnected' },
      },
      {
        sum: { requests: 2, errors: 2 },
        dimensions: { scriptName: 'router', namespaceId: 'ns-1', status: 'scriptThrewException' },
      },
    ];
    const data = parseUsage(body, NOW);
    // Request-weighted p50: (1000*800 + 2*50000 + 5*1200 + 3*2500) / 1010 = 913500 / 1010 = 904 (not 50,000!).
    expect(data?.scripts).toEqual([
      {
        script: 'router',
        requests: 1010,
        errors: 5,
        subrequests: 21,
        cpu_p50_us: 904,
        cpu_p99_us: 50000,
        do_requests: 97,
        do_errors: 3,
        exceeded_resources: 2,
        client_disconnected: 5,
        script_exception: 3,
        do_exceeded_resources: 1,
        do_client_disconnected: 4,
        do_script_exception: 2,
      },
    ]);
    expect(row(data?.rows ?? [], 'do_requests').truncated).toBe(false);

    // 250 doInv rows hits the raised limit.
    account.doInv = Array.from({ length: 250 }, (_, i) => ({
      sum: { requests: 1, errors: 0 },
      dimensions: { scriptName: 'router', namespaceId: `ns-${String(i)}`, status: 'ok' },
    }));
    expect(row(parseUsage(body, NOW)?.rows ?? [], 'do_requests').truncated).toBe(true);
  });

  it('lists D1, DO and R2 resources by their GraphQL identifier, R2 by class', () => {
    const resources = parseUsage(graphqlBody(REALISTIC_USAGE), NOW)?.resources;
    expect(resources?.d1).toEqual([
      { id: SYNTHETIC_D1[0], size_bytes: 38_900_000, rows_read: 5210, rows_written: 318 },
      { id: SYNTHETIC_D1[1], size_bytes: 7_300_000, rows_read: 1932, rows_written: 168 },
    ]);
    expect(resources?.do.map((ns) => ns.id)).toEqual([...SYNTHETIC_NS]);
    expect(resources?.do[0]).toEqual({ id: SYNTHETIC_NS[0], rows_read: 12_100, rows_written: 1040 });
    // DeleteObject is free: it adds nothing to either class.
    expect(resources?.r2).toEqual([
      { id: 'mail-hero-store', size_bytes: 781_000_000, class_a: 15_900, class_b: 52_800 },
      { id: 'backup-synthetic', size_bytes: 56_000_000, class_a: 1_210, class_b: 3_100 },
    ]);
  });

  it('puts R2 operations without a bucket under unclassified, and a bucket without storage as null size', () => {
    const body = graphqlBody({
      r2Ops: [
        { actionType: 'ListBuckets', bucketName: '', requests: 4 },
        { actionType: 'HeadObject', bucketName: 'b9', requests: 2 },
      ],
      r2Storage: [],
    });
    expect(parseUsage(body, NOW)?.resources.r2).toEqual([
      { id: 'b9', size_bytes: null, class_a: 0, class_b: 2 },
      { id: 'unclassified', size_bytes: null, class_a: 4, class_b: 0 },
    ]);
  });
});

describe('fetchUsage', () => {
  function fetcher(response: () => Response | Promise<Response>) {
    const calls: { url: string; init: RequestInit }[] = [];
    const fn: FetchLike = async (url, init) => {
      calls.push({ url, init });
      return response();
    };
    return { fn, calls };
  }

  it('sends the token only as the bearer of one POST to the GraphQL URL', async () => {
    const { fn, calls } = fetcher(() => Response.json(graphqlBody()));
    const log = vi.spyOn(console, 'log');
    const result = await fetchUsage(TOKEN, ACCOUNT, NOW, fn);
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.url).toBe(GRAPHQL_URL);
    expect(call?.init.method).toBe('POST');
    expect(call?.init.redirect).toBe('manual');
    const headers = new Headers(call?.init.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    const body = JSON.parse(call?.init.body as string) as { query: string; variables: Record<string, string> };
    expect(body.query).toBe(USAGE_QUERY);
    expect(JSON.stringify(body)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(log).not.toHaveBeenCalled();
  });

  it('makes no request without a token', async () => {
    const { fn, calls } = fetcher(() => Response.json(graphqlBody()));
    expect(await fetchUsage(undefined, ACCOUNT, NOW, fn)).toEqual({
      ok: false,
      code: 'not_configured',
      http_status: null,
    });
    expect(await fetchUsage('  ', ACCOUNT, NOW, fn)).toEqual({ ok: false, code: 'not_configured', http_status: null });
    expect(calls).toHaveLength(0);
  });

  it('keeps every other row when only the `ai` dataset answers a GraphQL error', async () => {
    const result = await fetchUsage(
      TOKEN,
      ACCOUNT,
      NOW,
      fetcher(() => Response.json(graphqlBodyWithAiError({ workersRequests: 500, d1RowsRead: 4_500_000 }))).fn,
    );
    expect(result.ok).toBe(true);
    const rows = result.ok ? result.data.rows : [];
    expect(row(rows, 'ai_neurons')).toMatchObject({ used: null, percent: null, projected: null, breakdown: [] });
    expect(row(rows, 'workers_requests').used).toBe(500);
    expect(row(rows, 'd1_rows_read')).toMatchObject({ used: 4_500_000, percent: 90 });
    expect(row(rows, 'r2_class_a').used).toBe(3000);
    expect(JSON.stringify(result)).not.toContain('secret-text');
  });

  it('drops a failed `ai` dataset even when its error path points inside it', async () => {
    const body = graphqlBody(aiNeurons(40)) as { data: unknown };
    const answer = { data: body.data, errors: [{ message: 'x', path: ['viewer', 'accounts', 0, 'ai', 1, 'sum'] }] };
    const result = await fetchUsage(TOKEN, ACCOUNT, NOW, fetcher(() => Response.json(answer)).fn);
    expect(result.ok && row(result.data.rows, 'ai_neurons').used).toBeNull();
  });

  it('still refuses the answer when any error is not about an optional dataset', async () => {
    const aiError = graphqlBodyWithAiError() as { data: unknown; errors: unknown[] };
    const refused: unknown[] = [
      // An error without a path, next to the `ai` one.
      { data: aiError.data, errors: [...aiError.errors, { message: 'x' }] },
      // A required dataset failed.
      { data: aiError.data, errors: [{ message: 'x', path: ['viewer', 'accounts', 0, 'd1'] }] },
      // The whole account failed.
      { data: aiError.data, errors: [{ message: 'x', path: ['viewer', 'accounts', 0] }] },
      // Another account index, or a path that is not a list.
      { data: aiError.data, errors: [{ message: 'x', path: ['viewer', 'accounts', 1, 'ai'] }] },
      { data: aiError.data, errors: [{ message: 'x', path: 'viewer.accounts.0.ai' }] },
      // The `ai` path, but no account data to keep.
      { data: null, errors: [{ message: 'x', path: ['viewer', 'accounts', 0, 'ai'] }] },
      { data: { viewer: { accounts: [] } }, errors: [{ message: 'x', path: ['viewer', 'accounts', 0, 'ai'] }] },
    ];
    for (const answer of refused) {
      expect(await fetchUsage(TOKEN, ACCOUNT, NOW, fetcher(() => Response.json(answer)).fn)).toEqual({
        ok: false,
        code: 'graphql_error',
        http_status: 200,
      });
    }
  });

  it('turns every failure into a code without remote text', async () => {
    const cases: [() => Response | Promise<Response>, string, number | null][] = [
      [() => new Response('token secret-text', { status: 401 }), 'http_401', 401],
      [() => new Response('oops', { status: 500 }), 'http_500', 500],
      [() => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } }), 'http_302', 302],
      [
        () => Response.json({ data: null, errors: [{ message: 'not authorized for account secret-text' }] }),
        'graphql_error',
        200,
      ],
      [() => new Response('not json', { status: 200 }), 'invalid_response', 200],
      [() => Response.json({ data: { viewer: { accounts: [] } } }), 'invalid_response', 200],
      [() => new Response('x'.repeat(1_000_001), { status: 200 }), 'invalid_response', 200],
      [() => Promise.reject(new TypeError('network down secret-text')), 'network_error', null],
      [() => Promise.reject(new DOMException('timed out', 'TimeoutError')), 'timeout', null],
    ];
    for (const [response, code, status] of cases) {
      const result = await fetchUsage(TOKEN, ACCOUNT, NOW, fetcher(response).fn);
      expect(result).toEqual({ ok: false, code, http_status: status });
      expect(JSON.stringify(result)).not.toContain('secret-text');
    }
  });

  it('builds paid_rows with monthly allowances, workers_cpu_ms, billing window, and cross-Worker DO RPC filtering', () => {
    const ownedDoNamespaces = new Map<string, string>([['ns-caller-do', 'todofy-core']]);
    const now = Date.parse('2026-12-01T12:00:00Z');
    const data = parseUsage(
      graphqlBody({
        ...REALISTIC_USAGE,
        monthFactor: 10,
        workersCpuUs: 1_500_000_000,
        doScripts: [
          { script: 'mail-hero', requests: 612, errors: 0, namespaceId: 'ns-other' },
          { script: 'todofy-core', requests: 632, errors: 0, namespaceId: 'ns-caller-do' },
          // Cross-Worker stateless WorkerEntrypoint call attributed to todofy-core's DO namespace: must be excluded.
          { script: 'model-router', requests: 1_500, errors: 0, namespaceId: 'ns-caller-do' },
        ],
      }),
      now,
      { ownedDoNamespaces },
    );
    expect(data).not.toBeNull();
    if (data === null) return;
    expect(data.billing_period_start).toBe('2026-11-24');
    expect(data.billing_period_end).toBe('2026-12-23');
    expect(data.paid_rows.map((r) => r.id)).toEqual(PAID_QUOTA_RESOURCES);
    expect(row(data.rows, 'do_requests')).toMatchObject({
      used: 1244,
      breakdown: [
        { name: 'todofy-core', value: 632 },
        { name: 'mail-hero', value: 612 },
      ],
    });
    expect(row(data.paid_rows, 'workers_requests')).toMatchObject({
      period: 'monthly',
      used: 7120,
      limit: 10_000_000,
      guard_trigger: false,
    });
    expect(row(data.paid_rows, 'workers_cpu_ms')).toMatchObject({
      period: 'monthly',
      unit: 'milliseconds',
      used: 1_500_000,
      limit: 30_000_000,
      percent: 5,
      guard_trigger: false,
    });
    expect(row(data.paid_rows, 'd1_rows_read')).toMatchObject({
      period: 'monthly',
      used: 71_420,
      limit: 25_000_000_000,
      guard_trigger: false,
    });
    expect(row(data.paid_rows, 'd1_rows_written')).toMatchObject({
      period: 'monthly',
      used: 4860,
      limit: 50_000_000,
      guard_trigger: false,
    });
    expect(row(data.paid_rows, 'do_requests')).toMatchObject({
      period: 'monthly',
      used: 12_440,
      limit: 1_000_000,
      guard_trigger: false,
    });
    expect(row(data.paid_rows, 'do_duration')).toMatchObject({
      period: 'monthly',
      limit: 400_000,
      guard_trigger: false,
    });
    expect(row(data.paid_rows, 'do_rows_read')).toMatchObject({
      period: 'monthly',
      used: 214_000,
      limit: 25_000_000_000,
      guard_trigger: false,
    });
    expect(row(data.paid_rows, 'do_rows_written')).toMatchObject({
      period: 'monthly',
      used: 19_200,
      limit: 50_000_000,
      guard_trigger: false,
    });
    expect(row(data.paid_rows, 'd1_database_max')).toMatchObject({
      period: 'storage',
      limit: 10_000_000_000,
      guard_trigger: false,
    });
    expect(row(data.paid_rows, 'ai_neurons')).toMatchObject({ period: 'daily', limit: 10_000, guard_trigger: false });
    // Linear projection over the 30-day billing period (11-24 00:00Z -> 12-01 12:00Z = 7.5 days = 1/4 of 30 days).
    expect(row(data.paid_rows, 'workers_cpu_ms')).toMatchObject({ projected: 6_000_000, projected_percent: 20 });

    // Early in the billing cycle (Day 2, < 3 days elapsed), a low-share burst (< 20% used) does not project.
    const day2 = parseUsage(
      graphqlBody({
        ...REALISTIC_USAGE,
        monthFactor: 10,
        workersCpuUs: 1_500_000_000, // 5% of 30,000,000 ms
      }),
      Date.parse('2026-11-25T05:30:00Z'),
      { ownedDoNamespaces },
    );
    expect(row(day2?.paid_rows ?? [], 'workers_cpu_ms')).toMatchObject({
      used: 1_500_000,
      percent: 5,
      projected: null,
      projected_percent: null,
    });

    // Early runaway (>= 20% used within the first 3 days) still projects immediately.
    const day2High = parseUsage(
      graphqlBody({
        ...REALISTIC_USAGE,
        monthFactor: 10,
        workersCpuUs: 6_000_000_000, // 20% of 30,000,000 ms
      }),
      Date.parse('2026-11-25T12:00:00Z'),
      { ownedDoNamespaces },
    );
    expect(row(day2High?.paid_rows ?? [], 'workers_cpu_ms').projected_percent).toBeGreaterThanOrEqual(100);
  });

  it('treats absent monthly datasets as null used values without failing Free rows', () => {
    const body = graphqlBody(REALISTIC_USAGE) as { data: { viewer: { accounts: Record<string, unknown>[] } } };
    const account = body.data.viewer.accounts[0];
    expect(account).toBeDefined();
    if (account === undefined) return;
    delete account.workersMonth;
    delete account.d1Month;
    delete account.doInvMonth;
    delete account.doPerMonth;
    delete account.r2opsPaid;
    const data = parseUsage(body, NOW);
    expect(data).not.toBeNull();
    if (data === null) return;
    expect(row(data.rows, 'workers_requests').used).toBe(712);
    expect(row(data.rows, 'r2_class_a').used).toBe(17_110);
    expect(row(data.paid_rows, 'workers_requests').used).toBeNull();
    expect(row(data.paid_rows, 'workers_cpu_ms').used).toBeNull();
    expect(row(data.paid_rows, 'do_duration').used).toBeNull();
    expect(row(data.paid_rows, 'r2_class_a').used).toBeNull();
  });
});
