/** Interrupted local processing over migrated SQLite and synthetic objects. No external delivery. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDelivery } from '../src/pipeline-create.ts';
import { runJob, runMaintenance } from '../src/pipeline.ts';
import { endpoint, environment, session, message } from './native-env.mjs';

const raw = (id) => `raw/${id}.eml`;
async function received(env) {
  const id = await message(env);
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO ingest_receipts(external_id,message_id,ingest_key,received_at,created_at)
    VALUES(?,?,?,?,?)`,
  )
    .bind(id, id, id, now, now)
    .run();
  return id;
}

test('maintenance finds an expired parse, a missing forward and a raw object without a receipt', async () => {
  const env = environment();
  const expired = await received(env),
    forward = await received(env),
    known = await received(env);
  const orphan = crypto.randomUUID();
  await env.MAIL_STORE.put(raw(orphan), 'synthetic');
  await env.DB.prepare("UPDATE messages SET parse_state='parsing',lease_until='2000-01-01T00:00:00Z' WHERE id=?")
    .bind(expired)
    .run();
  const target = await endpoint(await session(env));
  await env.DB.prepare("UPDATE messages SET receive_mode='forward',endpoint_revision_id=? WHERE id=?")
    .bind(target.current_revision_id, forward)
    .run();
  const { jobs } = await runMaintenance(env);
  assert.deepEqual(
    jobs
      .filter((j) => j.type === 'parse')
      .map((j) => j.key)
      .sort(),
    [expired, forward, orphan].map(raw).sort(),
  );
  assert.ok(await env.MAIL_STORE.get(raw(known)));
});

test('a live parse keeps its lease and a provider failure leaves it reclaimable', async (t) => {
  const env = environment(),
    id = await received(env);
  const job = { type: 'parse', key: raw(id) };
  const lease = Date.now() + 600_000;
  const state = () => env.DB.sqlite.prepare('SELECT parse_state,claim_token FROM messages WHERE id=?').get(id);
  await env.DB.prepare("UPDATE messages SET parse_state='parsing',claim_token='first',lease_until=? WHERE id=?")
    .bind(new Date(lease).toISOString(), id)
    .run();
  assert.equal(await runJob(env, job), lease);
  assert.equal(state().claim_token, 'first');
  await env.DB.prepare("UPDATE messages SET lease_until='2000-01-01T00:00:00Z' WHERE id=?").bind(id).run();
  t.mock.method(env.MAIL_STORE, 'get', async () => {
    throw new Error('synthetic storage failure');
  });
  await assert.rejects(runJob(env, job), /synthetic storage failure/);
  assert.equal(state().parse_state, 'parsing');
  assert.notEqual(state().claim_token, 'first');
});

test('a settled forward acquires exactly one delivery, and a review item stays unsent', async () => {
  for (const review of [false, true]) {
    const env = environment(),
      target = await endpoint(await session(env)),
      id = await received(env);
    const key = (await env.DB.prepare('SELECT parsed_key FROM messages WHERE id=?').bind(id).first()).parsed_key;
    const parsed = await (await env.MAIL_STORE.get(key)).json();
    if (review) await env.MAIL_STORE.put(key, JSON.stringify({ ...parsed, needs_review: true }));
    await env.DB.prepare("UPDATE messages SET receive_mode='forward',endpoint_revision_id=? WHERE id=?")
      .bind(target.current_revision_id, id)
      .run();
    const job = { type: 'parse', key: raw(id) };
    await runJob(env, job);
    await runJob(env, job);
    const rows = env.DB.sqlite
      .prepare('SELECT state,payload_key,last_error FROM deliveries WHERE message_id=?')
      .all(id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, review ? 'failed' : 'pending');
    if (review) {
      assert.equal(rows[0].payload_key, null);
      assert.equal(rows[0].last_error, 'message_needs_review');
    }
  }
});

test('the payload stays when a successful insert loses its answer', async (t) => {
  const env = environment(),
    target = await endpoint(await session(env)),
    id = await message(env);
  const batch = env.DB.batch.bind(env.DB);
  t.mock.method(env.DB, 'batch', async (statements) => {
    const result = await batch(statements);
    if (statements[0].sql.includes('INSERT INTO deliveries(')) throw new Error('lost acknowledgement');
    return result;
  });
  const event = await createDelivery(env, { messageID: id, revisionID: target.current_revision_id });
  const row = await env.DB.prepare('SELECT payload_key FROM deliveries WHERE event_id=?').bind(event).first();
  assert.ok(await env.MAIL_STORE.get(row.payload_key));
});

test('keeps a known published event when the lookup after a lost reply is inconclusive', async (t) => {
  const env = environment(),
    target = await endpoint(await session(env)),
    id = await message(env);
  const batch = env.DB.batch.bind(env.DB);
  const prepare = env.DB.prepare.bind(env.DB);
  const lost = new Error('synthetic lost acknowledgement');
  t.mock.method(env.DB, 'batch', async (statements) => {
    const result = await batch(statements);
    if (statements[0].sql.includes('INSERT INTO deliveries(')) {
      // The first read-back misses. The exact event lookup can still prove that the payload is referenced.
      t.mock.method(env.DB, 'prepare', (sql) => {
        if (sql.includes('FROM deliveries WHERE message_id=? AND generation=?'))
          return { bind: () => ({ first: async () => null }) };
        return prepare(sql);
      });
      throw lost;
    }
    return result;
  });
  await assert.rejects(createDelivery(env, { messageID: id, revisionID: target.current_revision_id }), lost);
  const row = await prepare('SELECT payload_key FROM deliveries WHERE message_id=?').bind(id).first();
  assert.ok(await env.MAIL_STORE.get(row.payload_key));
});
