/**
 * The projection of conditions into the inbox (src/items/project.ts) on HomeState's real schema in node:sqlite: the
 * digest's candidates() and the strip's observed reasons, what a change, a recovery and a return make of an item, the
 * verdicts that hold until something else is wrong, the errors that follow from another one, and what comes back often.
 * When an error opens its item at all is items-wait.test.ts. Synthetic statuses and cards only.
 */
import mailHeroDegraded from '../../../contracts/ops-v1/fixtures/OpsStatus/mail-hero-degraded.json';
import type { OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import { afterEach, describe, expect, it } from 'vitest';
import type { OpsApp } from '../src/api-types.ts';
import { candidates, finalizeItems, type DigestInput } from '../src/digest.ts';
import {
  evidenceOf,
  observedConditions,
  CAUSE_GAP_MS,
  RECOVERED_CLOSE_MS,
  reopenJoined,
  SEEN_STEP_MS,
  type InboxCondition,
} from '../src/items/project.ts';
import { NO_EVIDENCE, RECUR_WINDOW_MS, recurs, type Item } from '../src/items/schema.ts';
import type { ItemStore } from '../src/items/store.ts';
import { OPS_APPS } from '../src/ops-client.ts';
import { REGISTRY } from '../src/registry.ts';
import { closeStores } from './backup-fixture.ts';
import { card, DAY, NOW, report } from './items-fixture.ts';
import { condition, counts, HOUR, inbox, itemOf, opened, see, TICK, type Inbox } from './items-store-fixture.ts';

afterEach(closeStores);

const iso = (at: number): string => new Date(at).toISOString();
/** Nothing is known to have recovered. */
const UNREAD = { gone: false };

/** The digest's input for a healthy system but `apps` (the same shape HomeState builds). */
function digestInput(apps: Partial<Record<OpsApp, OpsStatus>>, now = NOW): DigestInput {
  return {
    now,
    usage: { configured: true, fresh: true, rows: [], fetched_at: now, consecutive_failures: 0, last_http_status: 200 },
    latestFinished: null,
    lastTickAt: now,
    apps: Object.fromEntries(
      OPS_APPS.map((app) => [
        app,
        { consecutive_failures: 0, status: apps[app] ?? null, status_at: apps[app] === undefined ? null : now },
      ]),
    ) as DigestInput['apps'],
  };
}

describe('the conditions', () => {
  it("open an item each with the condition's evidence, and nothing again for the same", () => {
    const { items } = inbox();
    const digest = finalizeItems(
      candidates(digestInput({ 'mail-hero': mailHeroDegraded as OpsStatus })),
      { cards: REGISTRY.signals, firstSeen: new Map() },
      NOW,
    );
    expect(digest.map((entry) => entry.code)).toEqual(['endpoint_blocked', 'capacity_70']);
    expect(see(items, NOW, digest)).toEqual(counts({ created: 2 }));
    const open = items.open();
    expect(open.map((item) => [item.id, item.app, item.code, item.object, item.state])).toEqual([
      ['M-1', 'mail-hero', 'endpoint_blocked', '', 'new'],
      ['M-2', 'mail-hero', 'capacity_70', '', 'new'],
    ]);
    expect(open.map((item) => item.evidence)).toEqual(digest.map(evidenceOf));
    expect(open[0]?.evidence).toEqual({
      codes: [],
      metrics: { waiting_deliveries: 3, current_blocked: 1, auto_recheck: 1 },
      times: { since: '2026-09-29T10:02:11.000Z' },
      ids: {},
    });
    // The same conditions later: no new item and no new etag. Changed evidence is written with its sighting; an unchanged
    // condition writes nothing until its sighting is SEEN_STEP_MS old.
    const later = digest.map((entry) =>
      entry.code === 'capacity_70' ? { ...entry, metrics: { ...entry.metrics, percent: 74 } } : entry,
    );
    expect(see(items, NOW + 1, later)).toEqual(counts({}));
    const again = items.open();
    expect(again.map((item) => item.etag)).toEqual(open.map((item) => item.etag));
    expect(again.map((item) => item.last_seen)).toEqual([NOW, NOW + 1]);
    expect(again[1]?.evidence.metrics.percent).toBe(74);
    see(items, NOW + SEEN_STEP_MS - 1, later);
    expect(items.open().map((item) => item.last_seen)).toEqual([NOW, NOW + 1]);
    see(items, NOW + SEEN_STEP_MS, later);
    expect(items.open().map((item) => item.last_seen)).toEqual([NOW + SEEN_STEP_MS, NOW + 1]);
    expect(items.open().map((item) => item.etag)).toEqual(open.map((item) => item.etag));
  });

  it('are one per source and code of the observed reasons, a critical one over the others', () => {
    const rate = (observed: 'warning' | 'critical') =>
      ({ source: 'cloudflare', code: 'error_rate', since: null, metrics: {}, observed }) as const;
    const conditions = observedConditions([
      { ...rate('warning'), loss: 'later', target: { view: 'cloudflare', script: 'a' } },
      { ...rate('critical'), loss: 'now', target: { view: 'cloudflare', script: 'b' } },
      { ...rate('warning'), loss: 'later', target: { view: 'cloudflare', script: 'c' } },
      {
        source: 'mail-hero',
        code: 'capacity_70',
        loss: 'later',
        since: null,
        metrics: {},
        target: { view: 'home' },
      },
    ]);
    expect(conditions).toEqual([rate('critical')]);
    const { items } = inbox();
    expect(see(items, NOW, conditions)).toEqual(counts({ created: 1 }));
    expect(itemOf(items, 'error_rate', 'cloudflare')).toMatchObject({ evidence: NO_EVIDENCE });
  });

  it('change an open item with a new etag and keep its state', () => {
    const { items } = inbox();
    const item = opened(items, 'delivery_failed', NOW);
    items.update(item, { state: 'in_progress', report: report() });
    see(items, NOW + 1, [condition('delivery_failed', { metrics: { count: 9 } })]);
    expect(items.get(1)).toMatchObject({ state: 'in_progress', opened_at: NOW, last_seen: NOW + 1, report: report() });
    expect(items.get(1)?.signature).not.toBe(item.signature);
    expect(items.get(1)?.etag).not.toBe(item.etag);
  });
});

describe('a recovery', () => {
  it('closes an open item once its condition stayed away, when it is closable; its return opens it again', () => {
    const { items } = inbox();
    see(items, NOW, [condition('backup_stale', { since: '2026-11-27T00:00:00.000Z' })]);
    const stale = itemOf(items, 'backup_stale');
    const lag = opened(items, 'second_copy_stale', NOW);
    const held = opened(items, 'endpoint_paused', NOW);
    items.update(lag, { state: 'fixed_pending_verify', report: report() });
    const closable = (item: Item) => item.code !== 'endpoint_paused';
    // Seen recovering only now, long after its last sighting: the recovery is recorded and nothing closes yet.
    const recovery = NOW + 10 * RECOVERED_CLOSE_MS;
    expect(see(items, recovery, [], { closable }).recovered).toBe(0);
    expect(items.get(stale.number)?.evidence.times).toEqual({
      since: '2026-11-27T00:00:00.000Z',
      recovered: iso(recovery),
    });
    expect(see(items, recovery + RECOVERED_CLOSE_MS - 1, [], { closable }).recovered).toBe(0);
    // Stayed away: the closable ones close as recovered, whoever had them; the one `closable` keeps stays open.
    expect(see(items, recovery + RECOVERED_CLOSE_MS, [], { closable }).recovered).toBe(2);
    expect(items.get(stale.number)).toMatchObject({ state: 'closed', reason: 'recovered', active: false });
    expect(items.get(lag.number)).toMatchObject({ state: 'closed', reason: 'recovered', report: report() });
    expect(items.get(held.number)).toMatchObject({ state: 'new', active: false });
    // Without `closable` nothing closes; a closed item's return opens it again with the condition's own evidence.
    const later = recovery + 2 * RECOVERED_CLOSE_MS;
    expect(see(items, later, []).recovered).toBe(0);
    expect(see(items, later, ['backup_stale']).reopened).toBe(1);
    expect(items.get(stale.number)).toMatchObject({
      state: 'new',
      active: true,
      reason: null,
      evidence: evidenceOf(condition('backup_stale')),
    });
  });

  it('is only one when the source was read: an app that cannot be read has not recovered', () => {
    const { items } = inbox();
    opened(items, 'backup_stale', NOW);
    for (let hour = 1; hour < 24; hour++) see(items, NOW + hour * HOUR, [], { ...UNREAD, closable: () => true });
    expect(items.get(1)).toMatchObject({ state: 'new', active: true });
  });

  it("counts from the last sighting without a recorded time, and never closes an owner's question", () => {
    const { items } = inbox();
    const old = opened(items, 'backup_stale', NOW);
    items.update(old, { active: false });
    const question = items.create(
      {
        app: 'dashboard',
        code: 'owner_question',
        object: '00000000-0000-4000-8000-000000000002',
        signature: 'q',
        evidence: NO_EVIDENCE,
        linked_to: null,
        linked_until: null,
      },
      NOW,
    );
    items.update(question, { active: false });
    const closing = { closable: () => true };
    expect(see(items, NOW + RECOVERED_CLOSE_MS - 1, [], closing).recovered).toBe(0);
    expect(see(items, NOW + RECOVERED_CLOSE_MS, [], closing).recovered).toBe(1);
    expect(items.get(old.number)).toMatchObject({ state: 'closed', reason: 'recovered' });
    expect(see(items, NOW + 10 * RECOVERED_CLOSE_MS, [], closing).recovered).toBe(0);
    expect(items.get(question.number)).toMatchObject({ state: 'new', active: false });
  });
});

describe('an ended item', () => {
  it('that was closed opens again when its condition changed, or came back, never while it only persists', () => {
    const { items } = inbox();
    const item = opened(items, 'endpoint_blocked', NOW);
    items.update(item, { state: 'closed', state_at: NOW, reason: 'not_worth_fixing' });
    // Still present, same signature: the owner's close holds; absent without fresh recovery evidence too.
    see(items, NOW + 1, ['endpoint_blocked'], UNREAD);
    see(items, NOW + 2, [], UNREAD);
    see(items, NOW + 3, ['endpoint_blocked'], UNREAD);
    expect(items.get(1)).toMatchObject({ state: 'closed', active: true, reason: 'not_worth_fixing' });
    // Recovered, then back: a new episode.
    see(items, NOW + 4, []);
    expect(items.get(1)?.active).toBe(false);
    see(items, NOW + 5, ['endpoint_blocked']);
    expect(items.get(1)).toMatchObject({ number: 1, state: 'new', opened_at: NOW + 5, active: true, reason: null });
    // Closed again while present, then a changed signature.
    const failed = opened(items, 'parse_failed', NOW);
    items.update(failed, { state: 'closed', state_at: NOW + 6 });
    see(items, NOW + 7, ['parse_failed']);
    expect(items.get(failed.number)?.state).toBe('closed');
    see(items, NOW + 8, [condition('parse_failed', { metrics: { count: 2 } })]);
    expect(items.get(failed.number)).toMatchObject({ state: 'new', opened_at: NOW + 8 });
  });

  it('opens again when a free allowance that was set aside while it filled is almost used up', () => {
    const { items } = inbox();
    const filling = (percent: number) =>
      condition('d1_rows_read_high', { source: 'cloudflare', metrics: { percent, used: percent, limit: 100 } });
    see(items, NOW, [filling(80)]);
    const item = itemOf(items, 'd1_rows_read_high', 'cloudflare');
    items.update(item, { state: 'harmless', state_at: NOW, harmless_until: NOW + 5 * DAY });
    expect(see(items, NOW + HOUR, [filling(94)]).reopened).toBe(0);
    expect(see(items, NOW + 2 * HOUR, [filling(95)]).reopened).toBe(1);
  });

  it('that was explained opens again when its condition changed, or its time is over', () => {
    const { items } = inbox();
    const item = opened(items, 'capacity_70', NOW);
    items.update(item, { state: 'harmless', state_at: NOW, harmless_until: NOW + 5 * DAY, reason: 'expected' });
    see(items, NOW + DAY, ['capacity_70']);
    expect(items.get(1)?.state).toBe('harmless');
    see(items, NOW + 5 * DAY, ['capacity_70']);
    expect(items.get(1)).toMatchObject({ state: 'new', harmless_until: null, reason: null });
    const second = opened(items, 'parse_failed', NOW);
    items.update(second, { state: 'harmless', state_at: NOW, harmless_until: NOW + 5 * DAY });
    see(items, NOW + DAY, [condition('parse_failed', { metrics: { count: 4 } })]);
    expect(items.get(second.number)?.state).toBe('new');
  });

  it('keeps when it opened, so what comes back three times within thirty days is seen to', () => {
    const { items } = inbox();
    opened(items, 'delivery_failed', NOW);
    const closing = { closable: () => true };
    const episode = (at: number) => {
      see(items, at - RECOVERED_CLOSE_MS, [], closing);
      see(items, at, [], closing);
      expect(items.get(1)?.state).toBe('closed');
      see(items, at + TICK, ['delivery_failed']);
      return itemOf(items, 'delivery_failed');
    };
    const second = episode(NOW + 5 * DAY);
    expect(second.openings).toEqual([NOW, NOW + 5 * DAY + TICK]);
    expect(recurs(second, NOW + 5 * DAY + TICK)).toBe(false);
    const third = episode(NOW + 20 * DAY);
    expect(third.openings).toHaveLength(3);
    expect(recurs(third, NOW + 20 * DAY + TICK)).toBe(true);
    // Its first opening leaves the window; the next one drops it.
    expect(recurs(third, NOW + RECUR_WINDOW_MS)).toBe(false);
    expect(episode(NOW + RECUR_WINDOW_MS).openings).toEqual([
      NOW + 5 * DAY + TICK,
      NOW + 20 * DAY + TICK,
      NOW + RECUR_WINDOW_MS + TICK,
    ]);
  });
});

describe('a shelved item', () => {
  const shelve = (items: ItemStore, code: string, until: number) =>
    items.update(itemOf(items, code), { state: 'shelved', state_at: NOW, shelved_until: until });

  it('is new again when its time is over, with a new etag', () => {
    const { items } = inbox();
    const item = opened(items, 'backup_stale', NOW);
    shelve(items, 'backup_stale', NOW + DAY);
    see(items, NOW + DAY - 1, [], UNREAD);
    expect(items.get(1)?.state).toBe('shelved');
    see(items, NOW + DAY, [], UNREAD);
    expect(items.get(1)).toMatchObject({ state: 'new', state_at: NOW + DAY, shelved_until: null, openings: [NOW] });
    expect(items.get(1)?.etag).not.toBe(item.etag);
  });

  it('is back before its time when its allowance is almost used up, not for any other change', () => {
    const { items } = inbox();
    const used = 'd1_rows_read_high';
    const seen = (percent: number, at: number) =>
      see(items, at, [condition(used, { source: 'cloudflare', metrics: { percent, used: percent, limit: 100 } })]);
    seen(80, NOW);
    const aside = { state: 'shelved', state_at: NOW, shelved_until: NOW + 5 * DAY } as const;
    items.update(itemOf(items, used, 'cloudflare'), aside);
    seen(90, NOW + 1);
    expect(items.get(1)?.state).toBe('shelved');
    seen(95, NOW + DAY);
    expect(items.get(1)).toMatchObject({ state: 'new', state_at: NOW + DAY, shelved_until: null });
    // One the owner set aside while it was almost used up stays aside until its time.
    items.update(itemOf(items, used, 'cloudflare'), aside);
    seen(97, NOW + 2 * DAY);
    expect(items.get(1)?.state).toBe('shelved');
  });

  it('is back before its time when a view it is about goes down', () => {
    const { items } = inbox();
    const seen = (observed: 'warning' | 'critical', at: number) =>
      see(items, at, [condition('error_rate', { source: 'cloudflare', observed })]);
    seen('warning', NOW);
    items.update(itemOf(items, 'error_rate', 'cloudflare'), {
      state: 'shelved',
      state_at: NOW,
      shelved_until: NOW + 5 * DAY,
    });
    seen('critical', NOW + 1);
    expect(items.get(1)?.state).toBe('new');
  });
});

describe('the failed jobs of an app, one item for all', () => {
  /** Fleet's failed CronJobs, each named by its `job_<alias>` metric with or without the reason. */
  const failed = (...jobs: string[]): InboxCondition =>
    condition('workload_job_failed', {
      source: 'fleet',
      metrics: { count: jobs.length, ...Object.fromEntries(jobs.map((job) => [`job_${job}`, 1])) },
    });
  const only = (items: ItemStore) => itemOf(items, 'workload_job_failed', 'fleet');

  it.each(['harmless', 'closed'] as const)(
    'open a %s item again when another fails, not when one recovers',
    (state) => {
      const { items } = inbox();
      see(items, NOW, [failed('sample_drill_error')]);
      const aside = () =>
        items.update(only(items), { state, state_at: NOW, harmless_until: NOW + 30 * DAY, report: report() });
      const { etag } = aside();
      // The same job, whatever its last run says of why it ended.
      for (const name of ['sample_drill', 'sample_drill_oom_killed', 'sample_drill_deadline_exceeded'])
        expect(see(items, NOW + TICK, [failed(name)]), name).toMatchObject({ reopened: 0 });
      expect(only(items)).toMatchObject({ state, etag });
      const both = failed('sample_drill_error', 'sample_ingest_error');
      expect(see(items, NOW + 2 * TICK, [both])).toMatchObject({ reopened: 1 });
      // Open again, without the report on the first job, and its evidence says which jobs fail and since when.
      expect(only(items)).toMatchObject({
        state: 'new',
        opened_at: NOW + 2 * TICK,
        harmless_until: null,
        report: null,
        evidence: {
          metrics: { count: 2, job_sample_drill_error: 1, job_sample_ingest_error: 1 },
          times: { joined: iso(NOW + 2 * TICK) },
        },
      });
      expect(see(items, NOW + 3 * TICK, [both])).toMatchObject({ reopened: 0 });
      aside();
      // One of the two recovers: nothing new to judge. Another job in its place is new.
      expect(see(items, NOW + 4 * TICK, [failed('sample_ingest_error')])).toMatchObject({ reopened: 0 });
      expect(see(items, NOW + 5 * TICK, [failed('sample_backup_evicted')])).toMatchObject({ reopened: 1 });
    },
  );

  it('open a verdict of before Home recorded when jobs joined once: what it covered is unknown', () => {
    const { items } = inbox();
    const ingest = failed('sample_ingest_error');
    see(items, NOW, [ingest]);
    const harmless = { state: 'harmless', state_at: NOW, harmless_until: NOW + 30 * DAY } as const;
    // The verdict was on another job, and the evidence was refreshed after it.
    items.update(only(items), { ...harmless, evidence: { ...only(items).evidence, times: {} } });
    expect(see(items, NOW + TICK, [ingest])).toMatchObject({ reopened: 1 });
    expect(only(items)).toMatchObject({ state: 'new', evidence: { times: { joined: iso(NOW + TICK) } } });
    items.update(only(items), harmless);
    expect(see(items, NOW + 2 * TICK, [ingest])).toMatchObject({ reopened: 0 });
  });

  it('end the shelving when another fails, and give an open item a new etag: what was said of it is about less', () => {
    const { items } = inbox();
    see(items, NOW, [failed('sample_drill_error')]);
    const read = items.update(only(items), { state: 'shelved', state_at: NOW, shelved_until: NOW + 5 * DAY });
    see(items, NOW + TICK, [failed('sample_drill')]);
    expect(only(items)).toMatchObject({ state: 'shelved', etag: read.etag });
    see(items, NOW + 2 * TICK, [failed('sample_drill', 'sample_ingest_error')]);
    const back = only(items);
    expect(back).toMatchObject({ state: 'new', state_at: NOW + 2 * TICK, shelved_until: null });
    see(items, NOW + 3 * TICK, [failed('sample_drill', 'sample_ingest', 'sample_backup')]);
    expect(only(items)).toMatchObject({ state: 'new', opened_at: NOW, signature: back.signature });
    expect(only(items).etag).not.toBe(back.etag);
    // The metrics of any other error name no jobs.
    see(items, NOW, [condition('backup_stale', { metrics: { job_sample_drill: 1 } })]);
    const other = itemOf(items, 'backup_stale');
    see(items, NOW + TICK, [condition('backup_stale', { metrics: { job_sample_ingest: 1 } })]);
    expect(itemOf(items, 'backup_stale').etag).toBe(other.etag);
  });

  it('open an explained item at once when one failed after the repair run was handed it', () => {
    const { items } = inbox();
    see(items, NOW, [failed('sample_drill')]);
    see(items, NOW + 2 * TICK, [failed('sample_drill', 'sample_ingest')]);
    const explained = items.update(only(items), { state: 'harmless', harmless_until: NOW + DAY });
    // Handed out before the second one failed, and after it.
    expect(reopenJoined(items, explained, NOW + TICK, NOW + 3 * TICK)).toMatchObject({ state: 'new', number: 1 });
    items.update(only(items), { state: 'harmless', harmless_until: NOW + DAY });
    expect(reopenJoined(items, only(items), NOW + 2 * TICK, NOW + 3 * TICK)).toMatchObject({ state: 'harmless' });
    expect(only(items)).toMatchObject({ state: 'harmless' });
  });
});

describe('a repaired error whose repair may take long to show', () => {
  const cards = [card({ code: 'synthetic_batches', wait_minutes: 0, proof_hours: 170 })];
  const batches = (count: number, last: number) =>
    condition('synthetic_batches', { metrics: { count, last_failure_ms: last } });
  const only = (items: ItemStore) => itemOf(items, 'synthetic_batches');
  const repaired = (store: Inbox) => {
    see(store.items, NOW - HOUR, [batches(2, NOW - 2 * HOUR)], { cards });
    store.items.update(only(store.items), { state: 'fixed_pending_verify', state_at: NOW, report: report() });
    return store.items;
  };

  it('keeps when something failed last as a time, and no number that is none', () => {
    expect(evidenceOf(batches(2, NOW))).toEqual({
      ...NO_EVIDENCE,
      metrics: { count: 2 },
      times: { last_failure: iso(NOW) },
    });
    for (const last of [Number.NaN, 1e20]) expect(evidenceOf(batches(2, last)).times).toEqual({});
  });

  it('stays repaired whatever is counted, until something fails that began after the repair', () => {
    const store = inbox();
    const items = repaired(store);
    // Sent before the repair and settled after it, then the oldest leaves the count, then the app could not be read.
    for (const [step, present] of [[batches(3, NOW - 1)], [batches(1, NOW - 1)], [], [batches(3, NOW - 1)]].entries())
      expect(see(items, NOW + (step + 1) * TICK, present, { cards })).toMatchObject({ reopened: 0, created: 0 });
    expect(only(items)).toMatchObject({ state: 'fixed_pending_verify', active: true });
    // As many as before: one left as this one came.
    const at = NOW + 5 * TICK;
    expect(see(items, at, [batches(3, NOW + TICK)], { cards })).toEqual(counts({ reopened: 1 }));
    // The report stays: whoever takes it sees what was tried.
    expect(only(items)).toMatchObject({
      state: 'new',
      state_at: at,
      opened_at: NOW - HOUR,
      report: report(),
      evidence: { metrics: { count: 3 }, times: { last_failure: iso(NOW + TICK) } },
    });
    expect(store.readRows('SELECT via, op, result, verify FROM ops_audit')).toEqual([
      { via: 'home', op: 'verify_failed', result: 'ok', verify: 'failed' },
    ]);
    expect(see(items, at + TICK, [batches(4, at)], { cards })).toEqual(counts({}));
  });
});

describe('an error that follows from another one', () => {
  const HOST = { source: 'fleet', code: 'host_missing' };
  const cards = [
    card({ code: 'backup_failed', wait_minutes: 0, caused_by: [HOST, { source: '*', code: 'maintenance_mode' }] }),
    card({ ...HOST, wait_minutes: 60 }),
  ];
  const host = condition('host_missing', { source: 'fleet' });
  const causeAt = (items: ItemStore, at: number, present: (InboxCondition | string)[], options = {}) => {
    see(items, at, present, { cards, ...options });
    return itemOf(items, 'backup_failed').cause;
  };

  it('belongs to that one while it is present, before its item opens too, and stands alone after', () => {
    const { items } = inbox();
    expect(causeAt(items, NOW, ['backup_failed'])).toBeNull();
    // The host is reported, its own item still waits.
    const { etag } = itemOf(items, 'backup_failed');
    expect(causeAt(items, NOW + TICK, ['backup_failed', host])).toBe('fleet/host_missing');
    expect(items.find('fleet', 'host_missing')).toBeNull();
    expect(itemOf(items, 'backup_failed')).toMatchObject({ state: 'new', etag });
    expect(causeAt(items, NOW + 3 * TICK, ['backup_failed', host])).toBe('fleet/host_missing');
    expect(itemOf(items, 'host_missing', 'fleet').cause).toBeNull();
    // Gone for a moment, also one that was explained: a daily job that looks again every hour is no failure meanwhile.
    items.update(itemOf(items, 'host_missing', 'fleet'), { state: 'harmless', harmless_until: NOW + DAY });
    const gone = NOW + 4 * TICK;
    expect(causeAt(items, gone, ['backup_failed'])).toBe('fleet/host_missing');
    expect(causeAt(items, gone + TICK, ['backup_failed', host])).toBe('fleet/host_missing');
    expect(causeAt(items, gone + 2 * TICK, ['backup_failed'])).toBe('fleet/host_missing');
    expect(causeAt(items, gone + 2 * TICK + CAUSE_GAP_MS, ['backup_failed'])).toBeNull();
  });

  it('belongs to one that is gone for a moment while it waits for its item, an explained one and a new one', () => {
    for (const explained of [true, false]) {
      const { items } = inbox();
      const back = NOW + 5 * TICK;
      if (explained) {
        see(items, NOW, [host], { cards: [card({ ...HOST, wait_minutes: 0 })] });
        items.update(itemOf(items, 'host_missing', 'fleet'), { state: 'harmless', harmless_until: back + TICK });
        see(items, NOW + TICK, [], { cards });
      }
      expect([explained, causeAt(items, back, ['backup_failed', host])]).toEqual([explained, 'fleet/host_missing']);
      expect(items.find('fleet', 'host_missing')?.active ?? false).toBe(false);
      expect([explained, causeAt(items, back + TICK, ['backup_failed'])]).toEqual([explained, 'fleet/host_missing']);
      expect(causeAt(items, back + CAUSE_GAP_MS, ['backup_failed'])).toBeNull();
    }
  });

  it("takes the same app's error for `*`, never another app's", () => {
    const { items } = inbox();
    const elsewhere = condition('maintenance_mode', { source: 'watch' });
    expect(causeAt(items, NOW, ['backup_failed', elsewhere])).toBeNull();
    expect(causeAt(items, NOW + TICK, ['backup_failed', 'maintenance_mode'])).toBe('mail-hero/maintenance_mode');
  });

  it('is no error of a thing that was never set up: nobody repairs that, so nobody would repair this', () => {
    const { items } = inbox();
    const notYet = new Set(['mail-hero/maintenance_mode']);
    expect(causeAt(items, NOW, ['backup_failed', 'maintenance_mode'], { notYet })).toBeNull();
    expect(causeAt(items, NOW + TICK, ['backup_failed', 'maintenance_mode'])).toBe('mail-hero/maintenance_mode');
  });

  it('follows from a pause the owner chose too, which opens no item of its own', () => {
    const { items } = inbox();
    const quiet = new Set(['mail-hero/maintenance_mode']);
    expect(causeAt(items, NOW, ['backup_failed'], { quiet })).toBe('mail-hero/maintenance_mode');
    expect(items.find('mail-hero', 'maintenance_mode')).toBeNull();
    expect(causeAt(items, NOW + TICK, ['backup_failed'], { quiet, notYet: quiet })).toBeNull();
    expect(causeAt(items, NOW + 2 * TICK, ['backup_failed'])).toBeNull();
  });

  it("names no cause of an owner's question, nor of an item that ended", () => {
    const { items } = inbox();
    see(items, NOW, ['backup_failed'], { cards });
    items.update(itemOf(items, 'backup_failed'), { state: 'closed', state_at: NOW });
    const question = items.create(
      { ...itemOf(items, 'backup_failed'), object: '00000000-0000-4000-8000-000000000003', signature: 'q' },
      NOW,
    );
    expect(causeAt(items, NOW + TICK, ['backup_failed', host])).toBeNull();
    expect(items.get(question.number)?.cause).toBeNull();
  });
});
