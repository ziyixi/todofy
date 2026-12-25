/**
 * The reminder RPCs over the owner API (reminder-api.ts, the jobs object): settings, devices and the test push, with
 * the push services faked by the harness's outbound handler. Synthetic subscriptions only.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { localDate } from '@ziyixi/task-dates';
import { base64url } from '../../src/web-push.ts';
import { startHarness, type Harness } from './harness.ts';

let harness: Harness;
const pushes: { url: string; authorization: string }[] = [];
let answer = 201;
beforeAll(async () => {
  harness = await startHarness({
    push: (request) => {
      pushes.push({ url: request.url, authorization: request.headers.get('authorization') ?? '' });
      return new Response(null, { status: answer });
    },
  });
});
afterAll(async () => {
  await harness.dispose();
});

async function keys() {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ])) as CryptoKeyPair;
  return {
    p256dh: base64url(new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer)),
    auth: base64url(crypto.getRandomValues(new Uint8Array(16))),
  };
}
async function device(endpoint: string, displayName = 'iPhone · Home Screen') {
  return harness.mutate('POST', '/api/tasks/v1/pushDevices', {
    endpoint,
    display_name: displayName,
    ...(await keys()),
  });
}

test('the settings start at their defaults with a stable key, and take masked values in range', async () => {
  const first = (await (await harness.fetch('/api/tasks/v1/reminderSettings')).json()) as Record<string, unknown>;
  expect(first).toMatchObject({ name: 'reminderSettings', timed: true, daily_summary: true, summary_hour: 9 });
  expect(first.timed_lead_minutes ?? 0).toBe(0);
  expect(typeof first.web_push_key).toBe('string');
  expect(first.web_push_key).toMatch(/^[\w-]{87}$/);
  const again = (await (await harness.fetch('/api/tasks/v1/reminderSettings')).json()) as Record<string, unknown>;
  expect(again.web_push_key).toBe(first.web_push_key);

  const update = (mask: string, body: Record<string, unknown>) =>
    harness.mutate('PATCH', `/api/tasks/v1/reminderSettings?update_mask=${mask}`, {
      name: 'reminderSettings',
      ...body,
    });
  const saved = await update('timed_lead_minutes,summary_hour', {
    timed_lead_minutes: 15,
    summary_hour: 7,
    timed: false,
  });
  expect(saved.status).toBe(200);
  // timed was not in the mask, so it stays on.
  expect(await saved.json()).toMatchObject({ timed: true, timed_lead_minutes: 15, summary_hour: 7 });
  expect((await update('summary_hour', { summary_hour: 24 })).status).toBe(400);
  expect((await update('timed_lead_minutes', { timed_lead_minutes: 1441 })).status).toBe(400);
  expect((await update('web_push_key', { web_push_key: 'x' })).status).toBe(400);
  expect((await update('', { timed: false })).status).toBe(400);
  expect(await (await update('daily_summary', { daily_summary: false })).json()).toMatchObject({
    timed: true,
    timed_lead_minutes: 15,
    summary_hour: 7,
  });
});

test('two settings changes at once both stay', async () => {
  const update = (mask: string, body: Record<string, unknown>) =>
    harness.mutate('PATCH', `/api/tasks/v1/reminderSettings?update_mask=${mask}`, {
      name: 'reminderSettings',
      ...body,
    });
  // Wire JSON leaves out false and 0, so read each field with its default.
  const read = async () => {
    const body = (await (await harness.fetch('/api/tasks/v1/reminderSettings')).json()) as Record<string, unknown>;
    return {
      timed: body.timed === true,
      dailySummary: body.daily_summary === true,
      summaryHour: Number(body.summary_hour ?? 0),
      lead: Number(body.timed_lead_minutes ?? 0),
    };
  };
  const before = await read();
  const hour = before.summaryHour === 6 ? 8 : 6;
  // The web dialog saves each change as it is made, so a time and a switch can be in flight together.
  const answers = await Promise.all([
    update('summary_hour', { summary_hour: hour }),
    update('daily_summary', { daily_summary: !before.dailySummary }),
    update('timed', { timed: !before.timed }),
  ]);
  expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200]);
  expect(await read()).toEqual({
    timed: !before.timed,
    dailySummary: !before.dailySummary,
    summaryHour: hour,
    lead: before.lead,
  });
});

test('a device is saved once per endpoint, never answers its subscription, and takes a test push', async () => {
  const endpoint = 'https://web.push.apple.com/QSyntheticPhone';
  const created = await device(endpoint);
  expect(created.status).toBe(200);
  const body = (await created.json()) as Record<string, unknown>;
  expect(body).toMatchObject({ display_name: 'iPhone · Home Screen', push_service: 'web.push.apple.com' });
  expect(body.name).toMatch(/^pushDevices\/[0-9a-f]{16}$/);
  expect(JSON.stringify(body)).not.toContain('Synthetic');
  // The wire profile answers required fields, empty: an input-only one never carries its value back.
  expect(body).toMatchObject({ endpoint: '', p256dh: '', auth: '' });
  // The same endpoint again is the same device, with its new name.
  const again = (await (await device(endpoint, 'Renamed')).json()) as Record<string, unknown>;
  expect(again).toMatchObject({ name: body.name, display_name: 'Renamed', create_time: body.create_time });
  const list = (await (await harness.fetch('/api/tasks/v1/pushDevices')).json()) as { push_devices: unknown[] };
  expect(list.push_devices).toHaveLength(1);

  const tested = await harness.mutate('POST', `/api/tasks/v1/${String(body.name)}:test`, {});
  expect(tested.status).toBe(200);
  const after = (await tested.json()) as Record<string, unknown>;
  expect(after.last_error ?? '').toBe('');
  expect(typeof after.last_push_time).toBe('string');
  expect(pushes.at(-1)?.url).toBe(endpoint);
  expect(pushes.at(-1)?.authorization).toMatch(/^vapid t=/);

  answer = 410;
  expect((await harness.mutate('POST', `/api/tasks/v1/${String(body.name)}:test`, {})).status).toBe(404);
  answer = 201;
  expect(
    ((await (await harness.fetch('/api/tasks/v1/pushDevices')).json()) as { push_devices?: unknown[] }).push_devices ??
      [],
  ).toHaveLength(0);
});

test('an endpoint off the known push services, a malformed key and an 11th device are refused', async () => {
  expect((await device('https://example.test/push')).status).toBe(400);
  expect((await device('http://web.push.apple.com/QPlain')).status).toBe(400);
  const bad = await harness.mutate('POST', '/api/tasks/v1/pushDevices', {
    endpoint: 'https://web.push.apple.com/QBadKey',
    p256dh: 'AAAA',
    auth: 'AAAA',
  });
  expect(bad.status).toBe(400);
  for (let index = 0; index < 10; index++)
    expect((await device(`https://fcm.googleapis.com/fcm/send/synthetic-${String(index)}`)).status).toBe(200);
  expect((await device('https://fcm.googleapis.com/fcm/send/synthetic-eleventh')).status).toBe(429);
  const list = (await (await harness.fetch('/api/tasks/v1/pushDevices')).json()) as {
    push_devices: { name: string }[];
  };
  expect(list.push_devices).toHaveLength(10);
  for (const item of list.push_devices)
    expect((await harness.mutate('DELETE', `/api/tasks/v1/${item.name}`)).status).toBe(200);
  expect((await harness.mutate('DELETE', `/api/tasks/v1/${list.push_devices[0]?.name ?? ''}`)).status).toBe(404);
});

test('a step opened again from its day (CheckFocusStep) reminds again, as a write through the Task methods does', async () => {
  const post = async (path: string, body: object) => {
    const response = await harness.mutate('POST', `/api/tasks/v1/${path}`, body);
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()) as { id: string; name: string; etag: string };
  };
  const lead = 60_000;
  const settings = await harness.mutate(
    'PATCH',
    '/api/tasks/v1/reminderSettings?update_mask=timed,daily_summary,timed_lead_minutes',
    { name: 'reminderSettings', timed: true, daily_summary: false, timed_lead_minutes: lead / 60_000 },
  );
  expect(settings.status).toBe(200);
  await post('pushDevices', { endpoint: 'https://web.push.apple.com/QStep', display_name: 'Phone', ...(await keys()) });
  const day = localDate(Date.now(), 'America/Los_Angeles');
  const task = await post(`tasks?request_id=${randomUUID()}`, {
    title: 'Synthetic step with a time',
    planning_flags: ['task'],
    due_date: day,
    due_datetime: new Date(Date.now() + lead + 4000).toISOString(),
    due_timezone: 'America/Los_Angeles',
  });
  await post('focusDays:moveStep', { request_id: randomUUID(), task_id: task.id, destination_day: day });
  await post(`${task.name}:complete`, { etag: task.etag, request_id: randomUUID(), focus_day: day });
  // The completion's own wake: nothing is due any more.
  await new Promise((resolve) => setTimeout(resolve, 500));
  const before = pushes.length;
  await post('focusDays:checkStep', { task_id: task.id, day, done: false });
  await vi.waitFor(
    () => {
      expect(pushes.length).toBe(before + 1);
    },
    { timeout: 10_000, interval: 100 },
  );
});
