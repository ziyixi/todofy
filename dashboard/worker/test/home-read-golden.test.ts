/**
 * HomeApi.readHome and what it reads, pinned byte for byte: the attention occurrences (attention_occurrences, their
 * occurrence_seq and the sequence's head) that the personal MCP turns into `service.attention` events. The incident
 * inbox (src/items/) is projected from the same digest conditions in the same ticks; it must not change one byte here.
 * A real HomeState on node:sqlite (test/backup-fixture.ts) with two synthetic degraded apps and the other apps
 * unbound (unreachable after two ticks): ticks, an owner dismissal, a changed condition and a restart. Every answer is
 * compared as compact JSON with test/golden/home-read.json, which the code before src/items/ wrote (etags, which are
 * random, read `a1-*`). `UPDATE_GOLDEN=1 npx vitest run test/home-read-golden.test.ts` rewrites it; only for an
 * intended change of these semantics, never to make a change pass.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import mailHeroDegraded from '../../../contracts/ops-v1/fixtures/OpsStatus/mail-hero-degraded.json';
import watchDegraded from '../../../contracts/ops-v1/fixtures/OpsStatus/watch-degraded.json';
import guardNormal from '../../../contracts/ops-v1/fixtures/GuardState/normal.json';
import storageOk from './fixtures/storage-ok.json';
import newsletterConsoleOk from './fixtures/newsletter-console-ok.json';
import type { ReadHomeResponse } from '@ziyixi/proto/dashboard/mcp/v1/home_service_wire';
import type { OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import { afterEach, expect, test, vi } from 'vitest';
import type { Env } from '../src/env.ts';
import { REGISTRY } from '../src/registry.ts';
import { HomeState } from '../src/state.ts';
import { closeStores, homeStore, type SqliteStore } from './backup-fixture.ts';

const path = (relative: string): string => decodeURIComponent(new URL(relative, import.meta.url).pathname);
const GOLDEN = path('golden/home-read.json');
const NOW = Date.parse('2026-10-01T14:00:00Z');
const MINUTE = 60_000;
afterEach(() => {
  closeStores();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** The apps of the golden: two degraded, Storage healthy, the rest unbound (unreachable after two ticks). */
const GOLDEN_APPS = [
  'mail-hero',
  'watch',
  'storage',
  'todofy',
  'fleet',
  'newsletter',
  'codex-gateway',
  'notion-publish',
  'mailsort',
  'recall',
  'tasks',
  'personal-mcp',
  'model-router',
  'links',
];

/** An app's Ops entrypoint: `status` answers the app's current synthetic status, `setGuard` a normal guard. */
function app(status: () => unknown) {
  return { status: () => Promise.resolve(status()), setGuard: () => Promise.resolve(guardNormal) };
}

function homeOn(store: SqliteStore, statuses: { mail: unknown; watch: unknown }): HomeState {
  const storage = {
    ...store.storage,
    getAlarm: () => Promise.resolve(null),
    setAlarm: () => Promise.resolve(),
    deleteAlarm: () => Promise.resolve(),
  } as unknown as DurableObjectStorage;
  const ctx = {
    storage,
    blockConcurrencyWhile: <T>(fn: () => Promise<T>): Promise<T> => fn(),
  } as unknown as DurableObjectState;
  const env = {
    ACCOUNT_ID: '0'.repeat(32),
    CF_ANALYTICS_TOKEN: '',
    BUILD_SHA: 'golden',
    CANARY_ENABLED: 'false',
    CANARY_UTC_HOUR: '23',
    // Every app added after the golden (the Newsletter console, a new app's too) is bound and healthy, so the attention
    // sequence is the one before.
    ...Object.fromEntries(
      REGISTRY.entries.flatMap((entry) =>
        entry.status.type === 'ops_v1' && !GOLDEN_APPS.includes(entry.id)
          ? [[entry.status.binding, app(() => ({ ...newsletterConsoleOk, app: entry.id }))]]
          : [],
      ),
    ),
    MAIL_HERO: app(() => statuses.mail),
    WATCH: app(() => statuses.watch),
    // Bound since Home reads it, and healthy.
    STORAGE: app(() => storageOk),
  } as unknown as Env;
  return new HomeState(ctx, env);
}

/** The rows readHome serves from, in sequence order, without their etags. */
function occurrences(store: SqliteStore): unknown[] {
  return store.database
    .prepare(
      'SELECT name, source, code, target, signature, dismissed_at, occurrence_seq FROM attention_occurrences ORDER BY occurrence_seq, key',
    )
    .all();
}

/** The cursor part of a read: its occurrences, head and control degradation (the full answers are pinned twice). */
function cursor(read: ReadHomeResponse): unknown {
  return {
    attention: read.attention,
    head_seq: read.head_seq,
    control_unavailable_count: read.control_unavailable_count,
  };
}

/** A JSON value with every random etag masked. */
function masked(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value).replace(/a1-[0-9a-f-]{36}/g, 'a1-*')) as unknown;
}

async function cases(): Promise<Record<string, unknown>> {
  const store = homeStore();
  // Probe latencies read the wall clock: a fixed one keeps them 0.
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  vi.stubGlobal('fetch', () =>
    Promise.resolve(new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })),
  );
  const statuses = { mail: mailHeroDegraded as unknown, watch: watchDegraded as unknown };
  let home = homeOn(store, statuses);
  const out: Record<string, unknown> = {};
  await home.tick(NOW);
  out['tick-1/read-0'] = cursor(await home.readHome(0, NOW + MINUTE));
  await home.tick(NOW + 30 * MINUTE);
  const first: ReadHomeResponse = await home.readHome(0, NOW + 31 * MINUTE);
  out['tick-2/read-0'] = first;
  out['tick-2/read-head'] = cursor(await home.readHome(first.head_seq, NOW + 31 * MINUTE));
  const blocked = first.attention.find(
    (occurrence) => occurrence.item.source === 'mail-hero' && occurrence.item.code === 'endpoint_blocked',
  )?.item;
  if (blocked?.name === undefined || blocked.etag === undefined) throw new Error('missing synthetic occurrence');
  out['dismiss'] = await home.dismissAttention(
    blocked.name,
    blocked.etag,
    '00000000-0000-4000-8000-000000000001',
    NOW + 32 * MINUTE,
  );
  out['dismissed/read-0'] = cursor(await home.readHome(0, NOW + 33 * MINUTE));
  // A semantic count change of watch's notify_unsettled is a new occurrence, numbered after the head.
  const watch = watchDegraded as unknown as OpsStatus;
  statuses.watch = {
    ...watch,
    signals: watch.signals.map((signal) =>
      signal.code === 'notify_unsettled' ? { ...signal, metrics: { open: 2, failed: 1 } } : signal,
    ),
  };
  await home.tick(NOW + 60 * MINUTE);
  out['tick-3/read-head'] = cursor(await home.readHome(first.head_seq, NOW + 61 * MINUTE));
  // A restart keeps every number and disposition.
  home = homeOn(store, statuses);
  out['restart/read-0'] = await home.readHome(0, NOW + 62 * MINUTE);
  out['occurrences'] = occurrences(store);
  out['sequence'] = store.database.prepare("SELECT doc FROM state WHERE key = 'attention_sequence'").get();
  return masked(out) as Record<string, unknown>;
}

test('readHome and the attention occurrences are byte for byte the golden ones', async () => {
  const actual = await cases();
  if (process.env.UPDATE_GOLDEN === '1') writeFileSync(GOLDEN, `${JSON.stringify(actual, null, 2)}\n`);
  const golden = JSON.parse(readFileSync(GOLDEN, 'utf8')) as Record<string, unknown>;
  expect(Object.keys(actual)).toEqual(Object.keys(golden));
  for (const [name, value] of Object.entries(actual))
    expect(JSON.stringify(known(value, golden[name])), name).toBe(JSON.stringify(golden[name]));
});

/**
 * A full answer without the tiles of apps the golden does not list: one added since (tools/new_app.py) is bound and
 * healthy, so its tile is the only difference, and the occurrences and sequence above must still match byte for byte.
 */
function known(value: unknown, golden: unknown): unknown {
  const entries = (doc: unknown): { id?: unknown }[] | null => {
    const list = typeof doc === 'object' && doc !== null ? (doc as { entries?: unknown }).entries : undefined;
    return Array.isArray(list) ? (list as { id?: unknown }[]) : null;
  };
  const listed = entries(golden);
  const own = entries(value);
  if (listed === null || own === null) return value;
  const ids = new Set(listed.map((entry) => entry.id));
  return { ...(value as object), entries: own.filter((entry) => ids.has(entry.id)) };
}
