/**
 * An error-rate item's metrics (evaluate.ts errorRateMetrics): the numbers the inbox keeps as the item's evidence.
 */
import { describe, expect, it } from 'vitest';
import type { AttentionInput } from '../src/evaluate.ts';
import { attentionView } from '../src/evaluate.ts';
import { mergeScripts } from '../src/discovery.ts';
import { HOUR, NOW, failedStatus, healthyStatuses, input, scripts, status } from './v2-fixtures.ts';

const base = (patch: Partial<AttentionInput> = {}): AttentionInput => ({
  now: NOW,
  neverRan: false,
  items: [],
  canaryEnabled: true,
  desired: { level: 'normal', reason: 'quota_normal', until: null, source: 'auto' },
  statuses: { 'mail-hero': status('mail-hero'), todofy: status('todofy'), watch: status('watch') },
  ...patch,
});

describe('an error rate item', () => {
  it("keeps an error rate's requests, errors and their split by status as the item's metrics", () => {
    const row = {
      subrequests: 0,
      cpu_p50_us: 1,
      cpu_p99_us: 2,
    };
    const failing = mergeScripts(
      scripts(),
      [
        {
          ...row,
          script: 'storage',
          requests: 400,
          errors: 30,
          do_requests: 900,
          do_errors: 2,
          script_exception: 24,
          client_disconnected: 6,
          do_exceeded_resources: 2,
        },
        { ...row, script: 'links', requests: 100, errors: 30, do_requests: null, do_errors: null },
        { ...row, script: 'stray-worker', requests: 50, errors: 5, do_requests: null, do_errors: null },
      ],
      false,
      NOW,
    );
    const { attention } = attentionView(base({ evaluation: input({ scripts: failing }) }));
    const metricsOf = (source: string) =>
      attention.items.find((item) => item.source === source && item.code === 'error_rate')?.metrics;
    // A Worker row (Storage has no probe): the Worker's split, and its Durable Objects' beside it.
    expect(metricsOf('storage')).toEqual({
      requests: 400,
      errors: 30,
      script_exception: 24,
      client_disconnected: 6,
      exceeded_resources: 0,
      error_percent: 7.5,
      do_requests: 900,
      do_errors: 2,
      do_script_exception: 0,
      do_client_disconnected: 0,
      do_exceeded_resources: 2,
    });
    // A probed tile and an unregistered Worker: the same numbers, zero where Analytics gave no status, no do_* without
    // Durable Objects.
    const plain = { script_exception: 0, client_disconnected: 0, exceeded_resources: 0 };
    expect(metricsOf('links')).toEqual({ requests: 100, errors: 30, ...plain, error_percent: 30 });
    expect(metricsOf('cloudflare')).toEqual({ requests: 50, errors: 5, ...plain, error_percent: 10 });
    // Every other observed item keeps none.
    const down = failedStatus(status('todofy', {}, NOW - 2 * HOUR), 1);
    const other = attentionView(base({ evaluation: input({ statuses: { ...healthyStatuses(), todofy: down } }) }));
    expect(other.attention.items.map((item) => item.metrics)).toEqual([{}]);
  });
});
