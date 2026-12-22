import test from 'node:test';
import assert from 'node:assert/strict';
import { mailIntake } from '../src/native/mail-intake.ts';
import { endpoint, environment, message, session } from './native-env.mjs';

const NOW = Date.parse('2026-12-20T20:00:00Z');
const since = (start) => ({ start_time: start });

test('the intake counts the mail since a moment by parse state and latest delivery, without test mail', async () => {
  const env = environment(),
    target = await endpoint(await session(env));
  async function letter(received, parseState, deliveries = [], origin = 'cloudflare') {
    const id = await message(env);
    await env.DB.prepare('UPDATE messages SET received_at=?,parse_state=?,origin=? WHERE id=?')
      .bind(received, parseState, origin, id)
      .run();
    for (const [index, state] of deliveries.entries())
      await env.DB.prepare(
        `INSERT INTO deliveries(event_id,message_id,endpoint_revision_id,generation,payload_sha256,state,next_attempt_at,created_at)
        VALUES(?,?,?,?,'synthetic-hash',?,?,?)`,
      )
        .bind(crypto.randomUUID(), id, target.current_revision_id, index + 1, state, received, received)
        .run();
  }
  await letter('2026-12-19T23:59:59.000Z', 'ready', ['delivered']);
  await letter('2026-12-20T09:00:00.000Z', 'ready', ['failed', 'delivered']);
  await letter('2026-12-20T10:00:00.000Z', 'ready', ['retry_wait']);
  await letter('2026-12-20T11:00:00.000Z', 'ready', ['failed']);
  await letter('2026-12-20T12:00:00.000Z', 'failed');
  await letter('2026-12-20T13:00:00.000Z', 'ready', ['delivered'], 'synthetic_test');
  assert.deepEqual(await mailIntake(env, since('2026-12-20T00:00:00Z'), NOW), {
    received_count: 4,
    parsed_count: 3,
    parse_failed_count: 1,
    delivered_count: 1,
    delivery_waiting_count: 1,
    delivery_failed_count: 1,
    last_receive_time: '2026-12-20T12:00:00Z',
  });
});

test('the intake answers zeros for a quiet day and refuses a range it does not serve', async () => {
  const env = environment();
  const quiet = await mailIntake(env, since('2026-12-20T00:00:00Z'), NOW);
  assert.equal(quiet.received_count, 0);
  assert.equal('last_receive_time' in quiet, false);
  for (const input of [{}, since('2026-12-20T20:00:01Z'), since('2026-12-12T19:59:59Z'), { since: 1 }])
    await assert.rejects(mailIntake(env, input, NOW), { message: 'invalid_input' });
  const broken = {
    DB: {
      prepare: () => ({ bind: () => null }),
      batch: () => Promise.reject(new Error('SELECT secret')),
    },
  };
  await assert.rejects(mailIntake(broken, since('2026-12-20T00:00:00Z'), NOW), { message: 'unavailable' });
});
