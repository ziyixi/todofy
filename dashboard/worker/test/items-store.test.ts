/**
 * The inbox's storage (src/items/store.ts, audit.ts) and projection (project.ts) on HomeState's real schema in
 * node:sqlite (test/backup-fixture.ts): transitions with their audit rows, the attempts' window across a close and a
 * reopen, the projection from the digest's candidates() and the strip's observed reasons, its capacity and the expected
 * signals of an operation, the retention, the brief's read time, what a missing policy leaves undone, and HomeState
 * running the projection in its ticks (a failed one changing nothing else, its own items of the policy and of the
 * guardrails among them) and the retention in its Alarm. Synthetic statuses and synthetic policy bounds only
 * (items-fixture.ts, the policy fixture).
 */
import mailHeroDegraded from '../../../contracts/ops-v1/fixtures/OpsStatus/mail-hero-degraded.json';
import newsletterOk from '../../../contracts/ops-v1/fixtures/OpsStatus/newsletter-ok.json';
import guardNormal from '../../../contracts/ops-v1/fixtures/GuardState/normal.json';
import type { OpsReportItem, OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OpsApp } from '../src/api-types.ts';
import { candidates, finalizeItems, type DigestInput } from '../src/digest.ts';
import type { Env } from '../src/env.ts';
import { auditCounts, auditWindow, type AuditRef, type ReadRows } from '../src/items/audit.ts';
import type { ItemEvent } from '../src/items/machine.ts';
import {
  evidenceOf,
  observedConditions,
  projectItems,
  RECOVERED_CLOSE_MS,
  SEEN_STEP_MS,
  type Projection,
} from '../src/items/project.ts';
import { BRIEF_READS_KEY } from '../src/items/store.ts';
import { ITEMS_MAX, NO_EVIDENCE, type InboxPolicy, type Item } from '../src/items/schema.ts';
import { attemptsWithin, ItemStore } from '../src/items/store.ts';
import { OPS_APPS } from '../src/ops-client.ts';
import { OUT_OF_WINDOW_CODE } from '../src/guardrails/conditions.ts';
import { INCIDENTS_KEY } from '../src/guardrails/switches.ts';
import { parseOpsPolicy, POLICY_INVALID_CODE, splitOpsPolicy } from '../src/ops-policy.ts';
import { REGISTRY } from '../src/registry.ts';
import { HomeState, recoveredClosable } from '../src/state.ts';
import { closeStores, homeStore, MemoryBucket, type SqliteStore } from './backup-fixture.ts';
import { bounds, DAY, HARMLESS_DAYS, HARMLESS_RULE, item, NOW, plan } from './items-fixture.ts';
import { POLICY_RAW } from './ops-policy-fixture.ts';

afterEach(() => {
  closeStores();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const AGENT: AuditRef = { via: 'ops', lease_id: 'lease-1', rule_id: HARMLESS_RULE };
const OWNER: AuditRef = { via: 'ops_owner', request_id: '00000000-0000-4000-8000-000000000001' };

/** An inbox on `store` (a new HomeState store by default) under `policy` (synthetic bounds by default), and its row reader. */
function inbox(
  store = homeStore(),
  policy: InboxPolicy | null = bounds(),
): { store: SqliteStore; items: ItemStore; readRows: ReadRows } {
  const readRows: ReadRows = <T extends Record<string, SqlStorageValue>>(
    query: string,
    ...values: SqlStorageValue[]
  ): T[] => store.storage.sql.exec<T>(query, ...values).toArray();
  return { store, items: new ItemStore(store.storage, readRows, () => policy), readRows };
}

/** A digest condition as finalizeItems writes it. */
function condition(code: string, overrides: Partial<OpsReportItem> = {}): OpsReportItem {
  return {
    source: 'mail-hero',
    code,
    severity: 'warning',
    since: '2026-11-27T00:00:00.000Z',
    metrics: {},
    ...overrides,
  };
}

/** A projection's counts: `some` and zero for the rest. */
const counts = (some: Partial<Projection>): Projection => ({
  created: 0,
  reopened: 0,
  unavailable: 0,
  recovered: 0,
  held: 0,
  ...some,
});

function created(items: ItemStore, code: string, at = NOW): Item {
  const result = projectItems(items, [condition(code)], at, () => false);
  expect(result.created).toBe(1);
  const item = items.find('mail-hero', code);
  if (item === null) throw new Error('missing synthetic item');
  return item;
}

function audit(store: SqliteStore): unknown[] {
  return store.database
    .prepare(
      'SELECT at, via, lease_id, request_id, item, rule_id, op, params, result, verify FROM ops_audit ORDER BY rowid',
    )
    .all();
}

/** The digest's input for a healthy system but `apps` (the same shape HomeState builds). */
function digestInput(apps: Partial<Record<OpsApp, OpsStatus>>, now = NOW): DigestInput {
  return {
    now,
    usage: { configured: true, fresh: true, rows: [], fetched_at: now, consecutive_failures: 0, last_http_status: 200 },
    desired: { level: 'normal', reason: 'quota_normal', until: null, source: 'auto' },
    guardFailures: Object.fromEntries(OPS_APPS.map((app) => [app, 0])) as Record<OpsApp, number>,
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

describe('transitions and their audit', () => {
  it('writes each change with a new etag and its audit row; a refusal changes nothing and is audited', () => {
    const { store, items } = inbox();
    const first = created(items, 'backup_stale');
    expect(first).toMatchObject({
      number: 1,
      id: 'M-1',
      state: 'new',
      active: true,
      first_seen: NOW,
      opened_at: NOW,
      attempts: [],
    });
    const started = items.transition(1, first.etag, { kind: 'start' }, AGENT, NOW + 1);
    if (!started.ok) throw new Error(started.code);
    expect(started.item).toMatchObject({ state: 'in_progress', state_at: NOW + 1 });
    expect(started.item.etag).not.toBe(first.etag);
    expect(items.get(1)).toEqual(started.item);
    // An older etag, an unknown item, the owner doing the agent's step, and needs_owner without a plan.
    expect(items.transition(1, first.etag, { kind: 'fixed' }, AGENT, NOW + 2)).toEqual({
      ok: false,
      code: 'item_changed',
    });
    expect(items.transition(9, first.etag, { kind: 'fixed' }, AGENT, NOW + 2)).toEqual({
      ok: false,
      code: 'item_not_found',
    });
    expect(items.transition(1, started.item.etag, { kind: 'fixed' }, OWNER, NOW + 2)).toEqual({
      ok: false,
      code: 'actor_not_allowed',
    });
    expect(items.transition(1, started.item.etag, { kind: 'escalate', plan: {} }, AGENT, NOW + 2)).toEqual({
      ok: false,
      code: 'plan_incomplete',
    });
    expect(items.get(1)).toEqual(started.item);
    const escalated = items.transition(1, started.item.etag, { kind: 'escalate', plan: plan() }, AGENT, NOW + 3);
    if (!escalated.ok) throw new Error(escalated.code);
    const approved = items.transition(
      1,
      escalated.item.etag,
      { kind: 'approve', plan_id: 'p-1', fingerprint: '0000000000000001' },
      OWNER,
      NOW + 4,
    );
    if (!approved.ok) throw new Error(approved.code);
    const fixed = items.transition(1, approved.item.etag, { kind: 'fixed' }, AGENT, NOW + 5);
    if (!fixed.ok) throw new Error(fixed.code);
    // Verified only once Home saw the condition recover; the recovery keeps the etag.
    expect(items.transition(1, fixed.item.etag, { kind: 'verified' }, AGENT, NOW + 5)).toEqual({
      ok: false,
      code: 'condition_present',
    });
    projectItems(items, [], NOW + 5, () => true);
    expect(items.transition(1, fixed.item.etag, { kind: 'verified' }, AGENT, NOW + 6)).toMatchObject({
      ok: true,
      item: {
        state: 'closed',
        active: false,
        plan: plan(),
        approved: { plan_id: 'p-1', type: 'runtime_op', at: NOW + 4 },
      },
    });
    const lease = { via: 'ops', lease_id: 'lease-1', request_id: null, rule_id: HARMLESS_RULE };
    const request = { via: 'ops_owner', lease_id: null, request_id: OWNER.request_id, rule_id: null };
    expect(audit(store)).toEqual([
      { at: NOW + 1, ...lease, item: 1, op: 'start', params: '{}', result: 'ok', verify: null },
      { at: NOW + 2, ...lease, item: 1, op: 'fixed', params: '{}', result: 'item_changed', verify: null },
      { at: NOW + 2, ...lease, item: 9, op: 'fixed', params: '{}', result: 'item_not_found', verify: null },
      { at: NOW + 2, ...request, item: 1, op: 'fixed', params: '{}', result: 'actor_not_allowed', verify: null },
      { at: NOW + 2, ...lease, item: 1, op: 'escalate', params: '{}', result: 'plan_incomplete', verify: null },
      {
        at: NOW + 3,
        ...lease,
        item: 1,
        op: 'escalate',
        params: '{"plan_id":"p-1","options":3}',
        result: 'ok',
        verify: null,
      },
      { at: NOW + 4, ...request, item: 1, op: 'approve', params: '{"plan_id":"p-1"}', result: 'ok', verify: null },
      { at: NOW + 5, ...lease, item: 1, op: 'fixed', params: '{}', result: 'ok', verify: null },
      { at: NOW + 5, ...lease, item: 1, op: 'verified', params: '{}', result: 'condition_present', verify: null },
      { at: NOW + 6, ...lease, item: 1, op: 'verified', params: '{}', result: 'ok', verify: 'passed' },
    ]);
  });

  it('writes nothing for a reference or an event kind outside the audit schema', () => {
    const { store, items } = inbox();
    const item = created(items, 'backup_stale');
    for (const ref of [
      { via: 'ops' },
      { via: 'cli', lease_id: 'lease-1' },
      { via: 'ops', lease_id: 'has spaces' },
      { via: 'ops', lease_id: 'l', rule_id: 'r 1' },
    ]) {
      expect(items.transition(1, item.etag, { kind: 'start' }, ref as AuditRef, NOW), JSON.stringify(ref)).toEqual({
        ok: false,
        code: 'invalid_input',
      });
    }
    for (const kind of ['Explode now', 'explode']) {
      expect(items.transition(1, item.etag, { kind } as unknown as ItemEvent, AGENT, NOW), kind).toEqual({
        ok: false,
        code: 'invalid_input',
      });
    }
    expect(audit(store)).toEqual([]);
    expect(items.get(1)).toEqual(item);
  });

  it('reads a window of the audit with its items, and counts the successful rows by event', () => {
    const { items, readRows } = inbox();
    const item = created(items, 'backup_stale');
    items.transition(1, 'stale', { kind: 'start' }, AGENT, NOW);
    items.transition(1, item.etag, { kind: 'start' }, AGENT, NOW + 1);
    const rows = auditWindow(readRows, NOW, 10);
    expect(rows).toEqual([
      {
        at: NOW + 1,
        via: 'ops',
        item: 1,
        app: 'mail-hero',
        code: 'backup_stale',
        op: 'start',
        result: 'ok',
        verify: null,
      },
      {
        at: NOW,
        via: 'ops',
        item: 1,
        app: 'mail-hero',
        code: 'backup_stale',
        op: 'start',
        result: 'item_changed',
        verify: null,
      },
    ]);
    expect(auditWindow(readRows, NOW, 1)).toHaveLength(1);
    expect(auditCounts(readRows, NOW)).toEqual({ start: 1 });
    expect(auditCounts(readRows, NOW + 2)).toEqual({});
  });
});

describe('attempts', () => {
  it("counts attempts in the policy's rolling window, which survives a close and a reopen", () => {
    const { items } = inbox();
    const window = bounds().attempt_window_ms;
    created(items, 'backup_stale', NOW - 11 * DAY);
    for (const at of [NOW - 10 * DAY, NOW - 2 * DAY, NOW - DAY]) items.recordAttempt(1, at);
    const before = items.get(1);
    if (before === null) throw new Error('missing synthetic item');
    // The attempt ten days back left the nine-day window when the last one was recorded; the window rolls on with time.
    expect(before.attempts).toEqual([NOW - 2 * DAY, NOW - DAY]);
    expect(attemptsWithin(before, NOW, window)).toBe(2);
    expect(attemptsWithin(before, NOW + 7 * DAY + 1, window)).toBe(1);
    // Closed, its condition recovered, then back: the same item, opened again, with its attempts.
    items.update(before, { state: 'closed', state_at: NOW - DAY });
    projectItems(items, [], NOW - DAY, () => true);
    expect(projectItems(items, [condition('backup_stale')], NOW, () => false)).toEqual(counts({ reopened: 1 }));
    const after = items.get(1);
    expect(after).toMatchObject({
      number: 1,
      state: 'new',
      opened_at: NOW,
      first_seen: NOW - 11 * DAY,
      attempts: before.attempts,
    });
    if (after === null) throw new Error('missing synthetic item');
    expect(attemptsWithin(after, NOW, window)).toBe(2);
    // The window drops what is older than nine days on the next attempt.
    expect(items.recordAttempt(1, NOW + DAY)?.attempts).toEqual([NOW - 2 * DAY, NOW - DAY, NOW + DAY]);
    expect(items.recordAttempt(99, NOW)).toBeNull();
  });
});

describe('projection from the digest', () => {
  it("opens an item per digest condition of candidates(), with the condition's evidence, and nothing again for the same", () => {
    const { items } = inbox();
    const digest = finalizeItems(
      candidates(digestInput({ 'mail-hero': mailHeroDegraded as OpsStatus })),
      new Map(),
      NOW,
    );
    expect(digest.map((entry) => entry.code)).toEqual(['endpoint_blocked', 'capacity_70']);
    expect(projectItems(items, digest, NOW, () => false)).toEqual(counts({ created: 2 }));
    const open = items.open();
    expect(
      open.map((item) => [item.id, item.app, item.code, item.object, item.severity, item.critical_at, item.state]),
    ).toEqual([
      ['M-1', 'mail-hero', 'endpoint_blocked', '', 'critical', NOW, 'new'],
      ['M-2', 'mail-hero', 'capacity_70', '', 'warning', null, 'new'],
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
    expect(projectItems(items, later, NOW + 1, () => false)).toEqual(counts({}));
    const again = items.open();
    expect(again.map((item) => item.etag)).toEqual(open.map((item) => item.etag));
    expect(again.map((item) => item.last_seen)).toEqual([NOW, NOW + 1]);
    expect(again[1]?.evidence.metrics.percent).toBe(74);
    projectItems(items, later, NOW + SEEN_STEP_MS - 1, () => false);
    expect(items.open().map((item) => item.last_seen)).toEqual([NOW, NOW + 1]);
    projectItems(items, later, NOW + SEEN_STEP_MS, () => false);
    expect(items.open().map((item) => item.last_seen)).toEqual([NOW + SEEN_STEP_MS, NOW + 1]);
    expect(items.open().map((item) => item.etag)).toEqual(open.map((item) => item.etag));
  });

  it('takes a changed signature of an open item with a new etag and keeps its state; a rise to critical sets critical_at', () => {
    const { items } = inbox();
    const item = created(items, 'delivery_failed');
    expect(item.critical_at).toBeNull();
    items.update(item, { state: 'needs_owner', plan: plan() });
    projectItems(items, [condition('delivery_failed', { severity: 'critical' })], NOW + 1, () => false);
    expect(items.get(1)).toMatchObject({
      state: 'needs_owner',
      severity: 'critical',
      critical_at: NOW + 1,
      opened_at: NOW,
    });
    expect(items.get(1)?.signature).not.toBe(item.signature);
    expect(items.get(1)?.etag).not.toBe(item.etag);
    // Still critical with another signature (a semantic count): the rise keeps its time. Below critical: none.
    projectItems(
      items,
      [condition('delivery_failed', { severity: 'critical', metrics: { count: 9 } })],
      NOW + 2,
      () => false,
    );
    expect(items.get(1)).toMatchObject({ critical_at: NOW + 1, last_seen: NOW + 2 });
    projectItems(items, [condition('delivery_failed')], NOW + 3, () => false);
    expect(items.get(1)).toMatchObject({ severity: 'warning', critical_at: null });
  });

  it('opens a closed item again on a changed signature, or after its condition recovered, never while it persists', () => {
    const { items } = inbox();
    const item = created(items, 'endpoint_blocked');
    items.update(item, { state: 'closed', state_at: NOW, reason: 'not_worth_fixing' });
    // Still present, same signature: the owner's close holds; absent without fresh recovery evidence too.
    projectItems(items, [condition('endpoint_blocked')], NOW + 1, () => false);
    projectItems(items, [], NOW + 2, () => false);
    projectItems(items, [condition('endpoint_blocked')], NOW + 3, () => false);
    expect(items.get(1)).toMatchObject({ state: 'closed', active: true, reason: 'not_worth_fixing' });
    // Recovered, then back: a new episode.
    projectItems(items, [], NOW + 4, () => true);
    expect(items.get(1)?.active).toBe(false);
    projectItems(items, [condition('endpoint_blocked')], NOW + 5, () => false);
    expect(items.get(1)).toMatchObject({ number: 1, state: 'new', opened_at: NOW + 5, active: true, reason: null });
    // Closed again while present, then a changed signature (a semantic count).
    const reopened = items.get(1);
    if (reopened === null) throw new Error('missing synthetic item');
    items.update(reopened, { state: 'closed', state_at: NOW + 6 });
    projectItems(items, [condition('endpoint_blocked')], NOW + 7, () => false);
    expect(items.get(1)?.state).toBe('closed');
    projectItems(items, [condition('endpoint_blocked', { severity: 'critical' })], NOW + 8, () => false);
    expect(items.get(1)).toMatchObject({ state: 'new', opened_at: NOW + 8, severity: 'critical' });
  });

  it('closes an item whose condition stayed away from its recovery on, when it is closable; its return opens it again', () => {
    const { items } = inbox();
    const stale = created(items, 'backup_stale');
    const lag = created(items, 'second_copy_stale');
    const held = created(items, 'endpoint_paused');
    const started = items.transition(lag.number, lag.etag, { kind: 'start' }, AGENT, NOW + 1);
    if (!started.ok) throw new Error(started.code);
    const escalated = items.transition(
      lag.number,
      started.item.etag,
      { kind: 'escalate', plan: plan() },
      AGENT,
      NOW + 2,
    );
    if (!escalated.ok) throw new Error(escalated.code);
    const closable = (item: Item) => item.code !== 'endpoint_paused';
    // Seen recovering only now, long after its last sighting: the recovery is recorded and nothing closes yet.
    const recovery = NOW + 10 * RECOVERED_CLOSE_MS;
    expect(projectItems(items, [], recovery, () => true, { closable }).recovered).toBe(0);
    expect(items.get(stale.number)?.evidence.times).toEqual({
      since: '2026-11-27T00:00:00.000Z',
      recovered: new Date(recovery).toISOString(),
    });
    expect(projectItems(items, [], recovery + RECOVERED_CLOSE_MS - 1, () => true, { closable }).recovered).toBe(0);
    // Stayed away: the closable ones close as recovered, whoever held them; the one `closable` keeps stays open.
    expect(projectItems(items, [], recovery + RECOVERED_CLOSE_MS, () => true, { closable }).recovered).toBe(2);
    expect(items.get(stale.number)).toMatchObject({ state: 'closed', reason: 'recovered', active: false });
    expect(items.get(lag.number)).toMatchObject({ state: 'closed', reason: 'recovered', plan: plan() });
    expect(items.get(held.number)).toMatchObject({ state: 'new', active: false });
    // Without `closable` nothing closes; a closed item's return opens it again with the condition's own evidence.
    const later = recovery + 2 * RECOVERED_CLOSE_MS;
    expect(projectItems(items, [], later, () => true).recovered).toBe(0);
    expect(projectItems(items, [condition('backup_stale')], later, () => false).reopened).toBe(1);
    expect(items.get(stale.number)).toMatchObject({
      state: 'new',
      active: true,
      reason: null,
      evidence: evidenceOf(condition('backup_stale')),
    });
  });

  it('dates a critical condition that comes back on its open item from its return, for the brief', () => {
    const { items } = inbox();
    const critical = [condition('unreachable', { severity: 'critical' })];
    projectItems(items, critical, NOW, () => false);
    // Present all along, it keeps the time it opened.
    projectItems(items, critical, NOW + SEEN_STEP_MS, () => false);
    expect(items.get(1)).toMatchObject({ opened_at: NOW, critical_at: NOW, active: true });
    // It recovers, a full brief names nothing of it, and it is back before Home closed the item.
    projectItems(items, [], NOW + 2 * SEEN_STEP_MS, () => true);
    const back = NOW + 3 * SEEN_STEP_MS;
    projectItems(items, critical, back, () => false);
    expect(items.get(1)).toMatchObject({ state: 'new', opened_at: NOW, critical_at: back, active: true });
    projectItems(items, critical, back + SEEN_STEP_MS, () => false);
    expect(items.get(1)?.critical_at).toBe(back);
  });

  it("closes an item that recovered before its time was recorded from its last sighting, and never an owner's question", () => {
    const { items } = inbox();
    const old = created(items, 'backup_stale');
    items.update(old, { active: false });
    const question = items.create(
      {
        app: 'dashboard',
        code: 'owner_question',
        object: '00000000-0000-4000-8000-000000000002',
        severity: 'info',
        signature: 'q',
        evidence: NO_EVIDENCE,
        linked_to: null,
        linked_until: null,
      },
      NOW,
    );
    items.update(question, { active: false });
    expect(projectItems(items, [], NOW + RECOVERED_CLOSE_MS - 1, () => true, { closable: () => true }).recovered).toBe(
      0,
    );
    expect(projectItems(items, [], NOW + RECOVERED_CLOSE_MS, () => true, { closable: () => true }).recovered).toBe(1);
    expect(items.get(old.number)).toMatchObject({ state: 'closed', reason: 'recovered' });
    expect(projectItems(items, [], NOW + 10 * RECOVERED_CLOSE_MS, () => true, { closable: () => true }).recovered).toBe(
      0,
    );
    expect(items.get(question.number)).toMatchObject({ state: 'new', active: false });
  });

  it('keeps a harmless item until its signature changes or its verdict expires', () => {
    const { items } = inbox();
    const item = created(items, 'capacity_70');
    items.update(item, { state: 'harmless', state_at: NOW, harmless_until: NOW + 30 * DAY, reason: 'expected_growth' });
    projectItems(items, [condition('capacity_70')], NOW + DAY, () => false);
    expect(items.get(1)?.state).toBe('harmless');
    projectItems(items, [condition('capacity_70')], NOW + 30 * DAY, () => false);
    expect(items.get(1)).toMatchObject({ state: 'new', harmless_until: null, reason: null });
    const second = created(items, 'parse_failed');
    items.update(second, { state: 'harmless', state_at: NOW, harmless_until: NOW + 30 * DAY });
    projectItems(items, [condition('parse_failed', { metrics: { count: 4 } })], NOW + DAY, () => false);
    expect(items.get(second.number)?.state).toBe('new');
  });

  it('returns a shelved item to needs_owner when its shelving ends, with a new etag', () => {
    const { items } = inbox();
    const item = created(items, 'backup_stale');
    items.update(item, { state: 'shelved', shelved_until: NOW + DAY, plan: plan() });
    projectItems(items, [], NOW + DAY - 1, () => false);
    expect(items.get(1)?.state).toBe('shelved');
    projectItems(items, [], NOW + DAY, () => false);
    expect(items.get(1)).toMatchObject({ state: 'needs_owner', state_at: NOW + DAY, shelved_until: null });
    expect(items.get(1)?.etag).not.toBe(item.etag);
  });

  it('returns a shelved item before its time when its condition turns critical, not for any other change', () => {
    const { items } = inbox();
    const item = created(items, 'backup_stale');
    items.update(item, { state: 'shelved', shelved_until: NOW + 5 * DAY, plan: plan() });
    const see = (severity: OpsReportItem['severity'], at: number) =>
      projectItems(items, [condition('backup_stale', { severity })], at, () => false);
    see('info', NOW + 1);
    expect(items.get(1)).toMatchObject({ state: 'shelved', severity: 'info', critical_at: null });
    see('critical', NOW + DAY);
    expect(items.get(1)).toMatchObject({
      state: 'needs_owner',
      state_at: NOW + DAY,
      severity: 'critical',
      critical_at: NOW + DAY,
      shelved_until: null,
    });
    // One the owner shelved while it was critical stays aside until its time.
    items.update(items.get(1) as Item, { state: 'shelved', shelved_until: NOW + 5 * DAY });
    see('critical', NOW + 2 * DAY);
    expect(items.get(1)?.state).toBe('shelved');
  });

  it("keeps a run's expected signals as its own, their time following the run's end", () => {
    const { items } = inbox();
    created(items, 'backup_stale');
    expect(
      items.expect(
        1,
        [
          { app: 'mail-hero', code: 'backup_active' },
          { app: 'dashboard', code: 'guard_shed' },
        ],
        NOW + DAY,
        NOW,
        'op-1',
      ),
    ).toBe(true);
    expect(items.get(1)?.expects).toEqual([
      { app: 'mail-hero', code: 'backup_active', until: NOW + DAY, run_id: 'op-1' },
      { app: 'dashboard', code: 'guard_shed', until: NOW + DAY, run_id: 'op-1' },
    ]);
    // Another run's end changes nothing; this run's moves both, within the retention; one that never started removes them.
    const etag = items.get(1)?.etag;
    items.retime(1, 'op-2', NOW + 60_000, NOW);
    expect(items.get(1)?.expects.map((entry) => entry.until)).toEqual([NOW + DAY, NOW + DAY]);
    items.retime(1, 'op-1', NOW + 3_600_000, NOW);
    expect(items.get(1)?.expects.map((entry) => entry.until)).toEqual([NOW + 3_600_000, NOW + 3_600_000]);
    items.retime(1, 'op-1', NOW + 400 * DAY, NOW);
    expect(items.get(1)?.expects.map((entry) => entry.until)).toEqual([NOW + 190 * DAY, NOW + 190 * DAY]);
    items.retime(1, 'op-1', null, NOW);
    expect(items.get(1)?.expects).toEqual([]);
    expect(items.get(1)?.etag).toBe(etag);
    // A run id outside the closed format is refused.
    expect(items.expect(1, [{ app: 'mail-hero', code: 'backup_active' }], NOW + DAY, NOW, 'not an id')).toBe(false);
  });

  it("links an item an operation's expected signal opens to that operation's item, while the expectation holds", () => {
    const { items } = inbox();
    const operation = created(items, 'backup_stale');
    expect(items.expect(1, [{ app: 'mail-hero', code: 'delivery_paused' }], NOW + 3_600_000, NOW)).toBe(true);
    expect(items.get(1)?.etag).toBe(operation.etag);
    projectItems(items, [condition('delivery_paused')], NOW + 60_000, () => false);
    expect(items.find('mail-hero', 'delivery_paused')).toMatchObject({ linked_to: 1, linked_until: NOW + 3_600_000 });
    // Past its time the expectation is dropped, and the next item is not linked.
    projectItems(items, [condition('delivery_paused'), condition('jobs_stuck')], NOW + 3_600_000, () => false);
    expect(items.get(1)?.expects).toEqual([]);
    expect(items.find('mail-hero', 'jobs_stuck')).toMatchObject({ linked_to: null, linked_until: null });
    // Bounds: an item that exists and is not closed, one to eight signals of the closed formats, a future time within the retention.
    const closed = items.get(2);
    if (closed === null) throw new Error('missing synthetic item');
    items.update(closed, { state: 'closed' });
    expect(items.expect(2, [{ app: 'mail-hero', code: 'x' }], NOW + 3_600_000, NOW)).toBe(false);
    expect(items.expect(9, [{ app: 'mail-hero', code: 'x' }], NOW + 3_600_000, NOW)).toBe(false);
    expect(items.expect(1, [], NOW + 3_600_000, NOW)).toBe(false);
    expect(
      items.expect(
        1,
        Array.from({ length: 9 }, (_unused, n) => ({ app: 'mail-hero', code: `c${String(n)}` })),
        NOW + 3_600_000,
        NOW,
      ),
    ).toBe(false);
    expect(items.expect(1, [{ app: 'Mail Hero', code: 'x' }], NOW + 3_600_000, NOW)).toBe(false);
    expect(items.expect(1, [{ app: 'mail-hero', code: 'x' }], NOW, NOW)).toBe(false);
    expect(items.expect(1, [{ app: 'mail-hero', code: 'x' }], NOW + bounds().closed_item_ms + 1, NOW)).toBe(false);
  });

  it('makes room at ITEMS_MAX with the oldest recovered closed item, and waits when there is none', () => {
    const { store, items } = inbox();
    const insert = store.database
      .prepare(`INSERT INTO ops_items (app, code, object, severity, state, etag, signature, active, first_seen, opened_at,
      last_seen, state_at, attempts, evidence) VALUES ('watch', ?, '', 'warning', ?, 'i1', '[]', ?, 0, 0, 0, ?, '[]', '{"codes":[],"metrics":{},"times":{},"ids":{}}')`);
    // The oldest closed one is still present: it stays. The next oldest recovered closed one makes room.
    insert.run('closed_present', 'closed', 1, 1);
    insert.run('closed_recovered', 'closed', 0, 2);
    // Closed within the attempt window: its attempts would be lost, so it stays.
    insert.run('closed_recently', 'closed', 0, NOW - 9 * DAY + 1);
    for (let n = 3; n < ITEMS_MAX; n++) insert.run(`open_${String(n)}`, 'new', 1, 3);
    expect(projectItems(items, [condition('first_new')], NOW, () => false)).toEqual(counts({ created: 1 }));
    expect(items.find('watch', 'closed_recovered')).toBeNull();
    expect(items.find('watch', 'closed_present')).not.toBeNull();
    expect(items.count()).toBe(ITEMS_MAX);
    expect(projectItems(items, [condition('second_new')], NOW, () => false)).toEqual(counts({ unavailable: 1 }));
    expect(items.find('mail-hero', 'second_new')).toBeNull();
    expect(items.find('watch', 'closed_recently')).not.toBeNull();
    // Once it closed a full window ago, it makes room.
    expect(projectItems(items, [condition('second_new')], NOW + 1, () => false)).toEqual(counts({ created: 1 }));
    expect(items.find('watch', 'closed_recently')).toBeNull();
  });
});

describe('retention and the brief read', () => {
  it("prunes recovered closed and harmless items and audit rows after the policy's retentions, and keeps the rest", () => {
    const { store, items } = inbox();
    for (const code of ['closed_old', 'closed_present', 'harmless_old', 'open_old', 'closed_new'])
      created(items, code, NOW - 220 * DAY);
    const set = (code: string, changes: Parameters<ItemStore['update']>[1]) => {
      const item = items.find('mail-hero', code);
      if (item === null) throw new Error('missing synthetic item');
      items.update(item, changes);
    };
    set('closed_old', { state: 'closed', state_at: NOW - 191 * DAY, active: false });
    set('closed_present', { state: 'closed', state_at: NOW - 191 * DAY });
    set('harmless_old', { state: 'harmless', state_at: NOW - 191 * DAY, active: false });
    set('open_old', { state: 'in_progress', state_at: NOW - 191 * DAY, active: false });
    set('closed_new', { state: 'closed', state_at: NOW - 189 * DAY, active: false });
    // Audit rows have their own retention (210 days here).
    for (const days of [211, 209, 195]) items.transition(1, 'stale', { kind: 'start' }, AGENT, NOW - days * DAY);
    items.prune(NOW);
    expect(
      store.database
        .prepare('SELECT code FROM ops_items ORDER BY number')
        .all()
        .map((row) => row.code),
    ).toEqual(['closed_present', 'open_old', 'closed_new']);
    expect(store.database.prepare('SELECT at FROM ops_audit ORDER BY at').all()).toEqual([
      { at: NOW - 209 * DAY },
      { at: NOW - 195 * DAY },
    ]);
  });

  it('without a valid policy deletes nothing, records no attempt or expectation and evicts nothing', () => {
    const { store, items } = inbox(homeStore(), null);
    const old = created(items, 'closed_old', NOW - 400 * DAY);
    items.update(old, { state: 'closed', state_at: NOW - 400 * DAY, active: false });
    items.transition(1, 'stale', { kind: 'start' }, AGENT, NOW - 400 * DAY);
    items.prune(NOW);
    expect(store.database.prepare('SELECT count(*) AS n FROM ops_items').get()).toEqual({ n: 1 });
    expect(store.database.prepare('SELECT count(*) AS n FROM ops_audit').get()).toEqual({ n: 1 });
    expect(items.recordAttempt(1, NOW)).toBeNull();
    expect(items.get(1)?.attempts).toEqual([]);
    const open = created(items, 'backup_stale');
    expect(items.expect(open.number, [{ app: 'mail-hero', code: 'x' }], NOW + DAY, NOW)).toBe(false);
    expect(items.evict(NOW)).toBe(false);
    // The machine refuses what needs a bound, and audits the refusal.
    items.update(open, { state: 'in_progress' });
    const refused = items.transition(
      open.number,
      open.etag,
      { kind: 'harmless', reason: 'expected_growth' },
      AGENT,
      NOW,
    );
    expect(refused).toEqual({ ok: false, code: 'policy_unavailable' });
  });

  it("dates a harmless verdict by the cited rule's validity", () => {
    const { items } = inbox();
    const item = created(items, 'capacity_70');
    items.update(item, { state: 'in_progress' });
    expect(
      items.transition(item.number, item.etag, { kind: 'harmless', reason: 'expected_growth' }, AGENT, NOW),
    ).toMatchObject({ ok: true, item: { state: 'harmless', harmless_until: NOW + HARMLESS_DAYS * DAY } });
  });

  it("judges a harmless verdict with the other open items, another source's by its name", () => {
    // Synthetic: harmless only while an open synthetic_explaining item of the same source explains it.
    const { items } = inbox(
      homeStore(),
      bounds({ harmlessMs: (_rule, _target, open) => (open.has('synthetic_explaining') ? DAY : null) }),
    );
    const target = created(items, 'synthetic_target');
    const explaining = created(items, 'synthetic_explaining');
    const verdict = () => {
      const current = items.find('mail-hero', 'synthetic_target');
      if (current === null) throw new Error('missing synthetic item');
      return items.transition(
        current.number,
        current.etag,
        { kind: 'harmless', reason: 'expected_growth' },
        AGENT,
        NOW,
      );
    };
    items.update(target, { state: 'in_progress' });
    // The explaining item no longer open (harmless, shelved or closed): refused.
    for (const state of ['harmless', 'shelved', 'closed'] as const) {
      items.update(explaining, { state });
      expect(verdict(), state).toEqual({ ok: false, code: 'rule_mismatch' });
    }
    items.update(explaining, { state: 'new' });
    // For an item of another source the same open item goes by its source and code, never by its code alone.
    expect(items.openCodes({ number: target.number, app: 'watch' })).toEqual(
      new Set(['mail-hero/synthetic_explaining']),
    );
    expect(items.openCodes(target)).toEqual(new Set(['synthetic_explaining']));
    // An item's own code is never among them.
    expect(items.openCodes(explaining)).toEqual(new Set(['synthetic_target']));
    expect(verdict()).toMatchObject({ ok: true, item: { state: 'harmless', harmless_until: NOW + DAY } });
  });

  it('records the time of a brief read and answers the previous ones, the last full read apart', () => {
    const { items } = inbox();
    expect(items.briefRead(NOW)).toEqual({ last_read_at: null, last_full_at: null });
    expect(items.briefRead(NOW + 1, 'light')).toEqual({ last_read_at: NOW, last_full_at: NOW });
    expect(items.briefRead(NOW + 2, 'light')).toEqual({ last_read_at: NOW + 1, last_full_at: NOW });
    expect(items.briefRead(NOW + 3, 'full')).toEqual({ last_read_at: NOW + 2, last_full_at: NOW });
    expect(items.briefRead(NOW + 4, 'light')).toEqual({ last_read_at: NOW + 3, last_full_at: NOW + 3 });
  });

  it("reads an earlier release's brief document, which kept only the last read, as no full read yet", () => {
    const { items, store } = inbox();
    store.storage.sql.exec(
      "INSERT INTO state (key, doc, updated_at) VALUES ('brief_reads', ?, ?)",
      JSON.stringify({ last_read_at: NOW }),
      NOW,
    );
    expect(items.briefRead(NOW + 1, 'light')).toEqual({ last_read_at: NOW, last_full_at: null });
    expect(items.briefRead(NOW + 2, 'light')).toEqual({ last_read_at: NOW + 1, last_full_at: null });
  });
});

describe('HomeState', () => {
  function home(
    store: SqliteStore,
    bucket?: MemoryBucket,
    policy?: string,
    bindings: Record<string, unknown> = {},
  ): HomeState {
    const storage = {
      ...store.storage,
      getAlarm: () => Promise.resolve(null),
      setAlarm: () => Promise.resolve(),
      deleteAlarm: () => Promise.resolve(),
    } as unknown as DurableObjectStorage;
    const ctx = {
      storage,
      id: { equals: () => true },
      blockConcurrencyWhile: <T>(fn: () => Promise<T>): Promise<T> => fn(),
    } as unknown as DurableObjectState;
    const env = {
      ACCOUNT_ID: '0'.repeat(32),
      CF_ANALYTICS_TOKEN: '',
      BUILD_SHA: 'unittest',
      CANARY_ENABLED: 'false',
      HOME: { idFromName: () => ({}) },
      MAIL_HERO: { status: () => Promise.resolve(mailHeroDegraded), setGuard: () => Promise.resolve(guardNormal) },
      ...(bucket === undefined ? {} : { HOME_BACKUPS: bucket.bucket }),
      ...(policy === undefined ? {} : splitOpsPolicy(policy)),
      ...bindings,
    } as unknown as Env;
    return new HomeState(ctx, env);
  }

  const rowsOf = (store: SqliteStore) =>
    store.database.prepare('SELECT app, code, severity, state, active FROM ops_items ORDER BY app, code').all();

  it("projects its digest's items and the strip's observed reasons into the inbox in every tick", async () => {
    const store = homeStore();
    vi.stubGlobal('fetch', () =>
      Promise.resolve(new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })),
    );
    const state = home(store, undefined, POLICY_RAW);
    await state.tick(NOW);
    await state.tick(NOW + 30 * 60_000);
    const digest = JSON.parse(
      (store.database.prepare("SELECT doc FROM state WHERE key = 'digest'").get() as { doc: string }).doc,
    ) as { items: OpsReportItem[] };
    const rows = rowsOf(store);
    const fromDigest = digest.items.map((entry) => ({
      app: entry.source,
      code: entry.code,
      severity: entry.severity,
      state: 'new',
      active: 1,
    }));
    expect(rows).toEqual(expect.arrayContaining(fromDigest));
    expect(fromDigest.length).toBeGreaterThan(2);
    // The rest are the strip's observed reasons (an anonymous probe's answer, here), one per source and code.
    const observed = rows.filter(
      (row) => !digest.items.some((entry) => entry.source === row.app && entry.code === row.code),
    );
    expect(observed.length).toBeGreaterThan(0);
    expect(observed.every((row) => row.state === 'new' && row.app !== 'dashboard')).toBe(true);
    expect(rows.some((row) => row.code === POLICY_INVALID_CODE)).toBe(false);
  });

  it('keeps one item per source and code of the observed reasons, the most severe', () => {
    const target = { view: 'cloudflare' as const };
    const conditions = observedConditions([
      {
        source: 'cloudflare',
        code: 'error_rate',
        severity: 'warning',
        since: null,
        metrics: {},
        target: { ...target, script: 'a' },
        observed: 'warning',
      },
      {
        source: 'cloudflare',
        code: 'error_rate',
        severity: 'critical',
        since: null,
        metrics: {},
        target: { ...target, script: 'b' },
        observed: 'critical',
      },
      {
        source: 'mail-hero',
        code: 'capacity_70',
        severity: 'warning',
        since: '2026-11-27T00:00:00.000Z',
        metrics: {},
        target: { view: 'home' },
      },
    ]);
    expect(conditions).toEqual([
      {
        source: 'cloudflare',
        code: 'error_rate',
        severity: 'critical',
        since: null,
        metrics: {},
        observed: 'critical',
      },
    ]);
    const { items } = inbox();
    expect(projectItems(items, conditions, NOW, () => false)).toEqual(counts({ created: 1 }));
    expect(items.find('cloudflare', 'error_rate')).toMatchObject({
      severity: 'critical',
      evidence: { codes: [], metrics: {}, times: {}, ids: {} },
    });
  });

  it('opens its own critical item while the ops policy is missing or invalid, and recovers it once a valid one is read', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })),
    );
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logs.push(String(line));
    });
    const store = homeStore();
    await home(store).tick(NOW);
    const policyItem = () =>
      store.database
        .prepare('SELECT severity, state, active, evidence FROM ops_items WHERE app = ? AND code = ?')
        .get('dashboard', POLICY_INVALID_CODE);
    expect(policyItem()).toEqual({
      severity: 'critical',
      state: 'new',
      active: 1,
      evidence: JSON.stringify({ codes: [], metrics: { missing: 1 }, times: {}, ids: {} }),
    });
    await home(store, undefined, `${POLICY_RAW} `).tick(NOW + 30 * 60_000);
    expect(policyItem()).toMatchObject({
      active: 1,
      evidence: JSON.stringify({ codes: [], metrics: { missing: 0 }, times: {}, ids: {} }),
    });
    expect(logs).toContain(JSON.stringify({ event: 'ops_policy', outcome: 'OPS_POLICY_INVALID' }));
    expect(logs.join('\n')).not.toContain(POLICY_RAW.slice(0, 40));
    await home(store, undefined, POLICY_RAW).tick(NOW + 60 * 60_000);
    expect(policyItem()).toMatchObject({ state: 'new', active: 0 });
  });

  it('closes a recovered item only after a full brief read since it opened, a security item too, never a returned one or without a policy', async () => {
    const policy = await parseOpsPolicy(POLICY_RAW, REGISTRY);
    const plain = item({ opened_at: NOW, state_at: NOW });
    expect(recoveredClosable(null, NOW + 1, plain)).toBe(false);
    expect(recoveredClosable(policy, null, plain)).toBe(false);
    expect(recoveredClosable(policy, NOW, plain)).toBe(false);
    expect(recoveredClosable(policy, NOW + 1, plain)).toBe(true);
    // A rise to critical after it opened needs a full read after that rise.
    expect(recoveredClosable(policy, NOW + 1, item({ opened_at: NOW, critical_at: NOW + 5 }))).toBe(false);
    expect(recoveredClosable(policy, NOW + 6, item({ opened_at: NOW, critical_at: NOW + 5 }))).toBe(true);
    // A security item by its rule or by its code's name closes like any other: nobody need close what went away.
    expect(recoveredClosable(policy, NOW + 1, item({ app: 'dashboard', code: 'synthetic_gap', opened_at: NOW }))).toBe(
      true,
    );
    expect(recoveredClosable(policy, NOW + 1, item({ code: 'oauth_token_expired', opened_at: NOW }))).toBe(true);
    expect(recoveredClosable(policy, NOW, item({ code: 'oauth_token_expired', opened_at: NOW }))).toBe(false);
    // One the owner returned with a note stays open for the round.
    const note = { text: 'Synthetic note.', at: NOW + 1, relayed: true as const };
    expect(
      recoveredClosable(
        policy,
        NOW + 9,
        item({ state: 'in_progress', opened_at: NOW, state_at: NOW + 1, owner_note: note }),
      ),
    ).toBe(false);
    expect(
      recoveredClosable(
        policy,
        NOW + 9,
        item({ state: 'in_progress', opened_at: NOW, state_at: NOW + 2, owner_note: note }),
      ),
    ).toBe(true);
  });

  it('closes its own recovered item in a tick once it stayed away and a full brief read came after it opened', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })),
    );
    const store = homeStore();
    store.database
      .prepare('INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?)')
      .run(INCIDENTS_KEY, JSON.stringify({ out_of_window: { first_at: NOW, last_at: NOW, count: 1 } }), NOW);
    await home(store, undefined, POLICY_RAW).tick(NOW);
    store.database.prepare('DELETE FROM state WHERE key = ?').run(INCIDENTS_KEY);
    const recovery = NOW + 30 * 60_000;
    await home(store, undefined, POLICY_RAW).tick(recovery);
    const own = () =>
      store.database
        .prepare('SELECT state, active, reason FROM ops_items WHERE app = ? AND code = ?')
        .get('dashboard', OUT_OF_WINDOW_CODE);
    // Stayed away, but no full brief read yet: it stays open.
    await home(store, undefined, POLICY_RAW).tick(recovery + RECOVERED_CLOSE_MS);
    expect(own()).toEqual({ state: 'new', active: 0, reason: null });
    store.database
      .prepare('INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?)')
      .run(BRIEF_READS_KEY, JSON.stringify({ last_read_at: recovery + 1, last_full_at: recovery + 1 }), recovery + 1);
    await home(store, undefined, POLICY_RAW).tick(recovery + RECOVERED_CLOSE_MS + 30 * 60_000);
    expect(own()).toEqual({ state: 'closed', active: 0, reason: 'recovered' });
    // Without a policy nothing closes.
    const other = homeStore();
    other.database
      .prepare('INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?)')
      .run(INCIDENTS_KEY, JSON.stringify({ out_of_window: { first_at: NOW, last_at: NOW, count: 1 } }), NOW);
    await home(other, undefined, POLICY_RAW).tick(NOW);
    other.database.prepare('DELETE FROM state WHERE key = ?').run(INCIDENTS_KEY);
    await home(other, undefined, POLICY_RAW).tick(recovery);
    other.database
      .prepare('INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?)')
      .run(BRIEF_READS_KEY, JSON.stringify({ last_read_at: recovery + 1, last_full_at: recovery + 1 }), recovery + 1);
    await home(other).tick(recovery + RECOVERED_CLOSE_MS + 30 * 60_000);
    expect(
      other.database
        .prepare('SELECT state FROM ops_items WHERE app = ? AND code = ?')
        .get('dashboard', OUT_OF_WINDOW_CODE),
    ).toEqual({ state: 'new' });
  });

  it('recovers a Newsletter side-effect batch once a fresh status shows none of its records, whatever interrupted activities remain', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })),
    );
    const store = homeStore();
    const SIGNAL = 'newsletter_side_effect_unknown';
    // Fleet's counters by kind (fleet/worker/src/health.ts): five interrupted activities stay throughout and never warn.
    const kinds = {
      unknown_delivery: 0,
      unknown_packets: 0,
      unknown_notion_entities: 0,
      unknown_notion_versions: 0,
      unknown_workflow_attempts: 0,
      unknown_interrupted_activities: 5,
    };
    const newsletter = (notion: number, revision: number): OpsStatus => ({
      ...(newsletterOk as OpsStatus),
      signals:
        notion === 0
          ? []
          : [
              {
                code: SIGNAL,
                severity: 'warning',
                metrics: { count: notion, delivery: 0, notion, unknown_revision: revision },
              },
            ],
      counters: {
        heartbeat_age_seconds: 0,
        ...kinds,
        unknown_notion_entities: notion,
        unknown_count: 5 + notion,
        unknown_revision: revision,
      },
    });
    let current = newsletter(2, 45);
    const bindings = { NEWSLETTER: { status: () => Promise.resolve(current) } };
    const batch = () =>
      store.database
        .prepare('SELECT state, active, evidence FROM ops_items WHERE app = ? AND code = ?')
        .get('newsletter', SIGNAL) as { state: string; active: number; evidence: string } | undefined;
    await home(store, undefined, POLICY_RAW, bindings).tick(NOW);
    expect(batch()).toMatchObject({ state: 'new', active: 1 });
    // A status whose counters still hold a Notion record keeps the item, even without the signal.
    current = {
      ...newsletter(0, 46),
      counters: { ...newsletter(0, 46).counters, unknown_notion_versions: 1, unknown_count: 6 },
    };
    await home(store, undefined, POLICY_RAW, bindings).tick(NOW + 15 * 60_000);
    expect(batch()).toMatchObject({ state: 'new', active: 1 });
    // The Notion records recovered: the batch's own records are gone, the interrupted activities are not.
    current = newsletter(0, 47);
    const recovery = NOW + 30 * 60_000;
    await home(store, undefined, POLICY_RAW, bindings).tick(recovery);
    expect(batch()).toMatchObject({ state: 'new', active: 0 });
    expect(JSON.parse(batch()?.evidence ?? '{}')).toMatchObject({
      times: { recovered: new Date(recovery).toISOString() },
    });
  });

  it("opens Home's own items of the guardrails from their state, and their absence is recovery", async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })),
    );
    const store = homeStore();
    store.database
      .prepare('INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?)')
      .run(INCIDENTS_KEY, JSON.stringify({ out_of_window: { first_at: NOW, last_at: NOW, count: 2 } }), NOW);
    await home(store, undefined, POLICY_RAW).tick(NOW);
    const own = () =>
      store.database
        .prepare('SELECT severity, state, active, evidence FROM ops_items WHERE app = ? AND code = ?')
        .get('dashboard', OUT_OF_WINDOW_CODE);
    expect(own()).toEqual({
      severity: 'critical',
      state: 'new',
      active: 1,
      evidence: JSON.stringify({ codes: [], metrics: { calls: 2 }, times: {}, ids: {} }),
    });
    // Cleared (on Home, in a later release): the next digest finds it recovered.
    store.database.prepare('DELETE FROM state WHERE key = ?').run(INCIDENTS_KEY);
    await home(store, undefined, POLICY_RAW).tick(NOW + 30 * 60_000);
    expect(own()).toMatchObject({ state: 'new', active: 0 });
  });

  it('logs a failed projection and goes on with the same digest and strip', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })),
    );
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logs.push(String(line));
    });
    const digestAndStrip = async (failing: boolean) => {
      const store = homeStore();
      const state = home(store);
      if (failing) store.database.exec('DROP TABLE ops_items');
      await state.tick(NOW);
      return {
        digest: store.database.prepare("SELECT doc FROM state WHERE key = 'digest'").get(),
        strip: store.database
          .prepare('SELECT name, signature, occurrence_seq FROM attention_occurrences ORDER BY occurrence_seq')
          .all(),
      };
    };
    const expected = await digestAndStrip(false);
    expect(logs).not.toContain(JSON.stringify({ event: 'items', outcome: 'exception' }));
    expect(await digestAndStrip(true)).toEqual(expected);
    expect(logs).toContain(JSON.stringify({ event: 'items', outcome: 'exception' }));
    expect(expected.strip.length).toBeGreaterThan(0);
  });

  it("prunes the inbox in its Alarm, before the backup step, by the ops policy's retentions; without a policy it keeps all", async () => {
    const { store, items } = inbox();
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    const old = created(items, 'closed_old', NOW - 300 * DAY);
    // The fixture keeps closed items 190 days and audit rows 210.
    items.update(old, { state: 'closed', state_at: NOW - 191 * DAY, active: false });
    items.transition(1, 'stale', { kind: 'start' }, AGENT, NOW - 211 * DAY);
    // An `/ops-owner` request id past its two days goes whatever the policy (guardrails/idempotency.ts).
    store.database
      .prepare(
        "INSERT INTO ops_requests (request_id, at, digest, class, ok, result) VALUES ('r-old', ?, 'd', 'other', 1, '{}')",
      )
      .run(NOW - 3 * DAY);
    const bucket = new MemoryBucket();
    await home(store, bucket).alarm();
    expect(store.database.prepare('SELECT count(*) AS n FROM ops_items').get()).toEqual({ n: 1 });
    expect(store.database.prepare('SELECT count(*) AS n FROM ops_requests').get()).toEqual({ n: 0 });
    await home(store, bucket, POLICY_RAW).alarm();
    expect(store.database.prepare('SELECT count(*) AS n FROM ops_items').get()).toEqual({ n: 0 });
    expect(store.database.prepare('SELECT count(*) AS n FROM ops_audit').get()).toEqual({ n: 0 });
  });
});
