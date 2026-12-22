// The days over a list (src/api-days.ts): SummarizeMessages and SummarizeDeliveries through the owner API, and the
// create_time and receive_time ranges of the two lists. Real SQLite with the production migrations; synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { query, quote, reasonOf } from './owner-api.mjs';
import { endpoint, environment, message, session } from './native-env.mjs';

const ZONE = 'America/Los_Angeles';
const daysOf = (api, collection, filter = '', timeZone = ZONE) =>
  api('GET', `/${collection}:summarize${query({ filter, time_zone: timeZone })}`);

/** A clock that stands at `now` for the test: the last day of a summary is today. */
const clock = (t, now) => t.mock.timers.enable({ apis: ['Date'], now: new Date(now) });

test('SummarizeMessages counts the messages of each local day that match the filter, across clock changes', async (t) => {
  clock(t, '2026-12-20T20:00:00Z');
  const env = environment(),
    api = await session(env);
  assert.deepEqual((await daysOf(api, 'messages')).data, {}, 'nothing kept');
  for (const [received_at, subject] of [
    ['2026-03-08T07:59:59.000Z', '账单'], // the 7th, 23:59 PST
    ['2026-03-08T08:00:00.000Z', '账单'], // the 8th, 00:00 PST
    ['2026-03-09T06:59:59.000Z', '周报'], // the 8th, 23:59 PDT
    ['2026-03-09T07:00:00.000Z', '账单'], // the 9th
    ['2026-11-02T07:59:59.000Z', '周报'], // the 1st, 23:59 PST
    ['2026-12-20T19:59:59.000Z', '账单'],
  ])
    await message(env, { received_at, subject });
  const test_ = await message(env, { received_at: '2026-01-01T00:00:00.000Z' });
  await env.DB.prepare("UPDATE messages SET origin='synthetic_test' WHERE id=?").bind(test_).run();

  const all = (await daysOf(api, 'messages')).data;
  assert.deepEqual(all, {
    start_time: '2026-03-08T07:59:59Z',
    days: [
      { day: '2026-03-07', message_count: 1 },
      { day: '2026-03-08', message_count: 2 },
      { day: '2026-03-09', message_count: 1 },
      { day: '2026-11-01', message_count: 1 },
      { day: '2026-12-20', message_count: 1 },
    ],
  });
  // A search keeps the start: the chart does not change its width.
  assert.deepEqual((await daysOf(api, 'messages', quote('周报'))).data, {
    start_time: '2026-03-08T07:59:59Z',
    days: [
      { day: '2026-03-08', message_count: 1 },
      { day: '2026-11-01', message_count: 1 },
    ],
  });
  assert.deepEqual(
    (await daysOf(api, 'messages', '', '')).data.days.map((item) => item.day),
    ['2026-03-08', '2026-03-09', '2026-11-02', '2026-12-20'],
    'UTC by default',
  );
  // The list of one day is that day's count: from its midnight to the next one's.
  const day = `receive_time >= "2026-03-08T00:00:00-08:00" receive_time < "2026-03-09T00:00:00-07:00"`;
  assert.equal((await api('GET', `/messages${query({ filter: day })}`)).data.messages.length, 2);
  assert.deepEqual((await daysOf(api, 'messages', day)).data.days, [{ day: '2026-03-08', message_count: 2 }]);
});

test('SummarizeDeliveries counts the deliveries made on each day by state; ListDeliveries takes the same range', async (t) => {
  clock(t, '2026-12-20T20:00:00Z');
  const env = environment(),
    api = await session(env),
    target = await endpoint(api),
    id = await message(env, { received_at: '2026-12-01T00:00:00.000Z' });
  assert.deepEqual((await daysOf(api, 'deliveries')).data, {}, 'nothing kept');
  let generation = 0;
  const delivery = async (state, created) => {
    const eventID = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO deliveries(event_id,message_id,endpoint_revision_id,generation,payload_sha256,state,next_attempt_at,created_at)
      VALUES(?,?,?,?,'synthetic-hash',?,?,?)`,
    )
      .bind(eventID, id, target.current_revision_id, ++generation, state, created, created)
      .run();
    return `deliveries/${eventID}`;
  };
  await delivery('delivered', '2026-12-18T08:00:00.000Z');
  await delivery('failed', '2026-12-19T07:59:59.000Z');
  const late = [];
  for (const state of ['pending', 'retry_wait', 'delivered', 'cancelled'])
    late.push(await delivery(state, '2026-12-19T08:00:00.000Z'));
  await env.DB.prepare(
    `INSERT INTO delivery_attempts(id,event_id,attempt_no,started_at,finished_at,outcome)
    VALUES(?,?,1,'2026-12-19T08:00:01.000Z','2026-12-19T08:00:02.000Z','retryable')`,
  )
    .bind(crypto.randomUUID(), late[1].slice('deliveries/'.length))
    .run();
  assert.deepEqual((await daysOf(api, 'deliveries')).data, {
    start_time: '2026-12-18T08:00:00Z',
    days: [
      { day: '2026-12-18', delivered_count: 1, failed_count: 1 },
      { day: '2026-12-19', delivered_count: 1, waiting_count: 2, cancelled_count: 1 },
    ],
  });
  assert.deepEqual((await daysOf(api, 'deliveries', 'state = FAILED')).data.days, [
    { day: '2026-12-18', failed_count: 1 },
  ]);
  const drill = `attempt_result = RETRIED attempt_finish_time >= "2026-12-19T00:00:00Z" attempt_finish_time < "2026-12-20T00:00:00Z"`;
  assert.deepEqual((await daysOf(api, 'deliveries', drill)).data.days, [{ day: '2026-12-19', waiting_count: 1 }]);
  const range = `create_time >= "2026-12-19T00:00:00-08:00" AND create_time < "2026-12-20T00:00:00-08:00"`;
  const listed = await api('GET', `/deliveries${query({ filter: range })}`);
  assert.deepEqual(listed.data.deliveries.map((item) => item.name).sort(), [...late].sort());
});

test('a summary goes back 1000 days at most, and refuses what its list refuses and a zone it does not know', async (t) => {
  clock(t, '2026-12-20T20:00:00Z');
  const env = environment(),
    api = await session(env);
  for (const collection of ['messages', 'deliveries']) {
    const zone = await daysOf(api, collection, '', 'Mars/Olympus');
    assert.deepEqual([zone.status, reasonOf(zone.data)], [400, 'INVALID_TIME_ZONE'], collection);
    for (const filter of ['state = NONE', 'subject = x', 'create_time >= 2026', 'receive_time < "yesterday"']) {
      const refused = await daysOf(api, collection, filter);
      assert.deepEqual([refused.status, reasonOf(refused.data)], [400, 'BAD_REQUEST'], `${collection} ${filter}`);
    }
  }
  await message(env, { received_at: '2022-01-01T00:00:00.000Z' });
  await message(env, { received_at: '2026-12-20T19:00:00.000Z' });
  assert.deepEqual((await daysOf(api, 'messages')).data, {
    start_time: '2024-03-25T20:00:00Z',
    days: [{ day: '2026-12-20', message_count: 1 }],
  });
});
