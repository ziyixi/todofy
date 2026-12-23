/**
 * Reminders (src/reminders.ts) on real D1 at fixed clocks, with the push services faked by a stubbed fetch whose
 * bodies the synthetic subscription's key decrypts. America/Los_Angeles: 2026-10-21 is a Wednesday in PDT (UTC-7).
 * Synthetic tasks only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type { Env } from '../../src/env.ts';
import {
  deleteDevice,
  readDevices,
  remindersChanged,
  runReminders,
  saveDevice,
  changeSettings,
  readSettings,
  DEFAULT_SETTINGS,
  type PushMessage,
  type ReminderKv,
  type ReminderStore,
} from '../../src/reminders.ts';
import { base64url } from '../../src/web-push.ts';
import { measuredReads, startHarness, type Harness } from './harness.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Wednesday 07:00 PDT. */
const NOW = Date.parse('2026-10-21T14:00:00Z');
const encoder = new TextEncoder();
let harness: Harness;

class MemoryKv implements ReminderKv {
  readonly map = new Map<string, unknown>();
  get<K extends keyof ReminderStore>(key: K): ReminderStore[K] | undefined {
    return structuredClone(this.map.get(key)) as ReminderStore[K] | undefined;
  }
  put(key: string, value: unknown): void {
    this.map.set(key, structuredClone(value));
  }
  delete(key: string): boolean {
    return this.map.delete(key);
  }
}
interface Sent {
  url: string;
  headers: Headers;
  message: PushMessage;
}
/** A browser's subscription: its ECDH key pair and authentication secret. */
async function subscriber() {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ])) as CryptoKeyPair;
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const raw = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
  return { pair, auth, p256dh: base64url(raw), authText: base64url(auth), raw };
}
type Subscriber = Awaited<ReturnType<typeof subscriber>>;
async function hkdf(salt: Uint8Array<ArrayBuffer>, ikm: Uint8Array<ArrayBuffer>, info: Uint8Array, bytes: number) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt, info: Uint8Array.from(info) },
      key,
      bytes * 8,
    ),
  );
}
/** What a browser does with a push body (RFC 8291): the message, or a thrown error. */
async function decrypt(body: Uint8Array<ArrayBuffer>, ua: Subscriber): Promise<PushMessage> {
  const salt = body.slice(0, 16);
  expect(new DataView(body.buffer, body.byteOffset).getUint32(16)).toBe(4096);
  const asPublic = body.slice(21, 21 + (body[20] ?? 0));
  const sender = await crypto.subtle.importKey('raw', asPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = { name: 'ECDH', public: sender } as unknown as Parameters<SubtleCrypto['deriveBits']>[0];
  const shared = new Uint8Array(await crypto.subtle.deriveBits(ecdh, ua.pair.privateKey, 256));
  const info = new Uint8Array([...encoder.encode('WebPush: info\0'), ...ua.raw, ...asPublic]);
  const ikm = await hkdf(ua.auth, shared, info, 32);
  const cek = await hkdf(salt, ikm, encoder.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, encoder.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const plain = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, body.slice(21 + asPublic.length)),
  );
  expect(plain.at(-1)).toBe(2);
  return JSON.parse(new TextDecoder().decode(plain.slice(0, -1))) as PushMessage;
}

function env(db: D1Database = harness.db): Env {
  return { DB: db, TIME_ZONE: 'America/Los_Angeles', PUBLIC_HOST: 'tasks.example.test' } as unknown as Env;
}
const insert = (id: string, fields: Record<string, string | number>) =>
  harness.db
    .prepare(
      `INSERT INTO tasks(id,title,created_at,updated_at${Object.keys(fields)
        .map((column) => `,${column}`)
        .join('')}) VALUES(?,?,1,1${',?'.repeat(Object.keys(fields).length)})`,
    )
    .bind(id, `Synthetic ${id}`, ...Object.values(fields));
const timed = (at: string) => ({
  due_date: new Date(Date.parse(at) - 7 * HOUR).toISOString().slice(0, 10),
  due_datetime: at,
  due_timezone: 'America/Los_Angeles',
});

let kv: MemoryKv;
let ua: Subscriber;
let sent: Sent[];
let answer: number;
beforeAll(async () => {
  harness = await startHarness();
  await harness.db.batch([
    harness.db.prepare(
      "INSERT INTO projects(id,title,archived,created_at,updated_at) VALUES('shelved','Synthetic shelved',1,1,1)",
    ),
    insert('r1', timed('2026-10-21T14:30:00.000Z')),
    insert('r2', timed('2026-10-21T15:00:00.000Z')),
    // Out of the open set at r1's time: completed, deleted, archived.
    insert('x-done', { ...timed('2026-10-21T14:30:00.000Z'), completed: 1, completed_at: NOW }),
    insert('x-deleted', { ...timed('2026-10-21T14:30:00.000Z'), deleted_at: NOW }),
    insert('x-archived', { ...timed('2026-10-21T14:30:00.000Z'), project_id: 'shelved' }),
    // Today without a time, one overdue, and a step, which Today does not count.
    insert('d1', { due_date: '2026-10-21' }),
    insert('d2', { due_date: '2026-10-19' }),
    insert('s1', { due_date: '2026-10-21', kind: 'step', parent_id: 'd1' }),
  ]);
});
afterAll(async () => {
  await harness.dispose();
});
beforeEach(async () => {
  await harness.db.prepare('DELETE FROM reminder_settings').run();
  kv = new MemoryKv();
  ua = await subscriber();
  sent = [];
  answer = 201;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    sent.push({
      url,
      headers: new Headers(init.headers),
      message: await decrypt(init.body as Uint8Array<ArrayBuffer>, ua),
    });
    return new Response(null, { status: answer });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});
function addDevice(id = 'a1b2c3d4e5f60718') {
  return saveDevice(
    kv,
    {
      id,
      displayName: 'Synthetic phone',
      endpoint: `https://web.push.apple.com/synthetic-${id}`,
      p256dh: ua.p256dh,
      auth: ua.authText,
      pushService: 'web.push.apple.com',
    },
    NOW,
  );
}

test('move settings from an older release once without overwriting a restored preference', async () => {
  kv.put('reminders.settings', { timed: false, summaryHour: 7 });
  const first = await Promise.all([readSettings(harness.db, kv), readSettings(harness.db, kv)]);
  for (const settings of first) expect(settings).toEqual({ ...DEFAULT_SETTINGS, timed: false, summaryHour: 7 });
  expect(kv.get('reminders.settings')).toBeUndefined();
  await changeSettings(harness.db, kv, { timed: true });
  kv.put('reminders.settings', { timed: false, summaryHour: 8 });
  expect(await readSettings(harness.db, kv)).toEqual({ ...DEFAULT_SETTINGS, summaryHour: 7 });
  expect(kv.get('reminders.settings')).toBeUndefined();
});

test('without a device nothing reads D1 and nothing is due', async () => {
  const { db, metrics } = measuredReads(harness.db);
  expect(await runReminders(env(db), kv, NOW)).toEqual({ next: Infinity, pushes: 0 });
  expect(metrics.statements).toBe(0);
});

test('a timed task is pushed at its time, once, with Today as the badge', async () => {
  addDevice();
  const { db, metrics } = measuredReads(harness.db);
  // The first run only starts the clock: nothing before it is pushed.
  expect(await runReminders(env(db), kv, NOW)).toEqual({ next: Date.parse('2026-10-21T14:30:00Z'), pushes: 0 });
  expect(metrics.statements).toBe(4);
  // Not yet due: the cached time answers without D1.
  expect(await runReminders(env(db), kv, NOW + 10 * MINUTE)).toMatchObject({ pushes: 0 });
  expect(metrics.statements).toBe(4);
  const at = Date.parse('2026-10-21T14:30:00Z');
  expect(await runReminders(env(db), kv, at)).toEqual({ next: Date.parse('2026-10-21T15:00:00Z'), pushes: 1 });
  expect(sent).toHaveLength(1);
  const [push] = sent;
  expect(push?.url).toBe('https://web.push.apple.com/synthetic-a1b2c3d4e5f60718');
  expect(push?.message).toEqual({ title: 'Synthetic r1', body: '7:30 AM', url: '/?task=r1', tag: 'task-r1', badge: 4 });
  expect(Object.fromEntries(push?.headers ?? [])).toMatchObject({
    'content-encoding': 'aes128gcm',
    'content-type': 'application/octet-stream',
    ttl: '3600',
    urgency: 'high',
  });
  expect(push?.headers.get('authorization')).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]{87}$/);
  expect(readDevices(kv)[0]).toMatchObject({ lastPushTime: at, lastError: '' });
  // The same instant again pushes nothing more.
  expect(await runReminders(env(db), kv, at)).toMatchObject({ pushes: 0 });
  expect(sent).toHaveLength(1);
});

test('an edited time is read again after remindersChanged', async () => {
  addDevice();
  await runReminders(env(), kv, NOW);
  await harness.db.prepare("UPDATE tasks SET due_datetime='2026-10-21T14:10:00.000Z' WHERE id='r2'").run();
  try {
    expect(remindersChanged(kv)).toBe(true);
    expect(await runReminders(env(), kv, NOW + MINUTE)).toMatchObject({ next: Date.parse('2026-10-21T14:10:00Z') });
    expect(await runReminders(env(), kv, Date.parse('2026-10-21T14:10:00Z'))).toMatchObject({ pushes: 1 });
    expect(sent[0]?.message).toMatchObject({ title: 'Synthetic r2', body: '7:10 AM' });
  } finally {
    await harness.db.prepare("UPDATE tasks SET due_datetime='2026-10-21T15:00:00.000Z' WHERE id='r2'").run();
  }
});

test('a task saved while a push is on its way is read again, not at the time cached before it', async () => {
  addDevice();
  await runReminders(env(), kv, NOW);
  const at = Date.parse('2026-10-21T14:30:00Z');
  const push = globalThis.fetch;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    await insert('racing', timed('2026-10-21T14:40:00.000Z')).run();
    remindersChanged(kv);
    return push(url, init);
  });
  try {
    expect(await runReminders(env(), kv, at)).toEqual({ next: at, pushes: 1 });
    vi.stubGlobal('fetch', push);
    const next = Date.parse('2026-10-21T14:40:00Z');
    expect(await runReminders(env(), kv, at + 1000)).toEqual({ next, pushes: 0 });
    expect(await runReminders(env(), kv, next)).toMatchObject({ pushes: 1 });
    expect(sent.map((item) => item.message.title)).toEqual(['Synthetic r1', 'Synthetic racing']);
  } finally {
    await harness.db.prepare("DELETE FROM tasks WHERE id='racing'").run();
  }
});

test('a device saved or removed while a push is on its way stays saved or removed', async () => {
  addDevice('removed');
  addDevice('kept');
  await runReminders(env(), kv, NOW);
  const at = Date.parse('2026-10-21T14:30:00Z');
  const push = globalThis.fetch;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (!sent.length) {
      addDevice('saved');
      deleteDevice(kv, 'removed');
    }
    return push(url, init);
  });
  await runReminders(env(), kv, at);
  expect(readDevices(kv).map(({ id, lastPushTime }) => [id, lastPushTime])).toEqual([
    ['saved', null],
    ['kept', at],
  ]);
});

test("the morning summary counts Today's tasks once, at the set hour", async () => {
  addDevice();
  await changeSettings(harness.db, kv, { timed: false });
  expect(await runReminders(env(), kv, NOW)).toEqual({ next: Date.parse('2026-10-21T16:00:00Z'), pushes: 0 });
  const nine = Date.parse('2026-10-21T16:00:00Z');
  expect(await runReminders(env(), kv, nine)).toEqual({ next: Date.parse('2026-10-22T16:00:00Z'), pushes: 1 });
  expect(sent[0]?.message).toEqual({
    title: 'Today · 4 tasks',
    body: '1 overdue · Synthetic d2 · Synthetic d1 · Synthetic r1',
    url: '/#/today',
    tag: 'summary',
    badge: 4,
  });
  expect(sent[0]?.headers.get('topic')).toBe('summary');
  expect(sent[0]?.headers.get('urgency')).toBe('normal');
  remindersChanged(kv);
  expect(await runReminders(env(), kv, nine + HOUR)).toMatchObject({ pushes: 0 });
  // A summary more than three hours late waits for tomorrow.
  const late = new MemoryKv();
  kv = late;
  addDevice();
  await changeSettings(harness.db, kv, { timed: false });
  expect(await runReminders(env(), kv, nine + 4 * HOUR)).toEqual({
    next: Date.parse('2026-10-22T16:00:00Z'),
    pushes: 0,
  });
});

test('more due tasks than fit one wake go out as one push; a lead comes before the time', async () => {
  addDevice();
  await changeSettings(harness.db, kv, { dailySummary: false, timedLeadMinutes: 15 });
  const at = '2026-10-22T18:00:00.000Z';
  await harness.db.batch(
    Array.from({ length: 21 }, (_, index) => insert(`g${String(index).padStart(2, '0')}`, timed(at))),
  );
  await runReminders(env(), kv, Date.parse(at) - HOUR);
  expect(await runReminders(env(), kv, Date.parse(at) - 15 * MINUTE)).toMatchObject({ pushes: 1 });
  expect(sent[0]?.message).toMatchObject({ title: '20+ tasks due', url: '/#/today', tag: 'due' });
  expect(sent[0]?.message.body).toMatch(/^Synthetic g00 · Synthetic g01 · /);
  await harness.db.prepare("DELETE FROM tasks WHERE id LIKE 'g%'").run();
  await harness.db.batch([insert('lead', timed(at))]);
  remindersChanged(kv);
  sent.length = 0;
  await runReminders(env(), kv, Date.parse(at) - HOUR);
  expect(await runReminders(env(), kv, Date.parse(at) - 15 * MINUTE)).toMatchObject({ pushes: 1 });
  expect(sent[0]?.message).toMatchObject({ title: 'Synthetic lead', body: 'In 15 min · 11:00 AM' });
  await harness.db.prepare("DELETE FROM tasks WHERE id='lead'").run();
});

test('a push service that forgot the subscription deletes the device; another failure is kept', async () => {
  addDevice();
  await runReminders(env(), kv, NOW);
  answer = 500;
  await runReminders(env(), kv, Date.parse('2026-10-21T14:30:00Z'));
  expect(readDevices(kv)[0]).toMatchObject({ lastPushTime: null, lastError: 'HTTP 500' });
  answer = 410;
  expect(await runReminders(env(), kv, Date.parse('2026-10-21T15:00:00Z'))).toMatchObject({ pushes: 1 });
  expect(readDevices(kv)).toEqual([]);
  expect(await runReminders(env(), kv, Date.parse('2026-10-21T15:01:00Z'))).toEqual({ next: Infinity, pushes: 0 });
});

test('a timed task more than 30 minutes late is skipped after an outage', async () => {
  addDevice();
  await runReminders(env(), kv, NOW);
  // The object slept past both tasks; at 08:20 PDT only r2 (08:00) is within 30 minutes.
  expect(await runReminders(env(), kv, Date.parse('2026-10-21T15:20:00Z'))).toMatchObject({ pushes: 1 });
  expect(sent.map((push) => push.message.title)).toEqual(['Synthetic r2']);
});

test('view=reminders returns open timed tasks and steps across active projects only', async () => {
  await harness.db.batch([
    insert('step-timed', { ...timed('2026-10-21T16:30:00.000Z'), kind: 'step', parent_id: 'd1' }),
    insert('step-done', { ...timed('2026-10-21T16:45:00.000Z'), kind: 'step', parent_id: 'd1', completed: 1 }),
  ]);
  try {
    const response = await harness.fetch('/api/tasks/v1/tasks?view=reminders&include_completed=true&page_size=100');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { tasks?: { id: string }[] };
    const ids = (body.tasks ?? []).map((task) => task.id).sort();
    expect(ids).toEqual(['r1', 'r2', 'step-timed']);
  } finally {
    await harness.db.prepare("DELETE FROM tasks WHERE id IN ('step-timed', 'step-done')").run();
  }
});
