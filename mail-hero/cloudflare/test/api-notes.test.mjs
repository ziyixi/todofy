import test from 'node:test';
import assert from 'node:assert/strict';
import { reasonOf } from './owner-api.mjs';
import { endpoint, environment, message, session } from './native-env.mjs';

const EVENT = '7f1f6f9e-0000-4000-8000-000000000001';

/** The two neighbours, answering what each test says and recording what they were asked. */
function neighbours(env, { matches = [], items = [] } = {}) {
  const asked = { letters: null, url: null };
  env.TIERS = {
    async matchTiers({ letters }) {
      asked.letters = letters;
      return { matches };
    },
  };
  env.MAIL = {
    async fetch(request) {
      asked.url = new URL(request.url);
      return Response.json({ mail_items: items });
    },
  };
  return asked;
}

async function letter(env, target, from, event) {
  const id = await message(env, { received_at: '2026-12-20T18:00:00.000Z' });
  await env.DB.prepare('UPDATE messages SET from_text=? WHERE id=?').bind(from, id).run();
  if (event !== undefined)
    for (const [generation, key] of [crypto.randomUUID(), event].entries())
      await env.DB.prepare(
        `INSERT INTO deliveries(event_id,message_id,endpoint_revision_id,generation,payload_sha256,state,next_attempt_at,created_at)
        VALUES(?,?,?,?,'synthetic-hash','delivered','2026-12-20T18:00:00.000Z','2026-12-20T18:00:00.000Z')`,
      )
        .bind(key, id, target.current_revision_id, generation + 1)
        .run();
  return id;
}
const annotate = (api, ids) =>
  api('GET', `/messages:annotate?${ids.map((id) => `names=${encodeURIComponent(`messages/${id}`)}`).join('&')}`);

test('a page of messages gets the tiers of Mailsort and the sentences of Todofy, by sender, time and newest event', async () => {
  const env = environment(),
    api = await session(env),
    target = await endpoint(api);
  const bill = await letter(env, target, '合成银行 <Bills@example.org>', EVENT);
  const bare = await letter(env, target, 'bare@example.org');
  const nobody = await letter(env, target, '');
  const asked = neighbours(env, {
    matches: [
      { key: bill, tier: 'p2', archived: true },
      { key: bare, tier: 'p9', archived: false },
    ],
    items: [{ name: `mailItems/${EVENT}`, id: EVENT, brief: '账单周四到期。', task_id: 'task-1' }],
  });
  const { status, data } = await annotate(api, [bare, bill, nobody, crypto.randomUUID()]);
  assert.equal(status, 200, JSON.stringify(data));
  assert.deepEqual(data, {
    // A tier this build does not know is no tier.
    notes: [
      { message: `messages/${bare}` },
      { message: `messages/${bill}`, tier: 'p2', archived: true, brief: '账单周四到期。', has_task: true },
    ],
    tiers_known: true,
    briefs_known: true,
  });
  assert.deepEqual(asked.letters, [
    { key: bare, sender: 'bare@example.org', receive_time: '2026-12-20T18:00:00.000Z' },
    { key: bill, sender: 'Bills@example.org', receive_time: '2026-12-20T18:00:00.000Z' },
  ]);
  assert.equal(asked.url.pathname, '/api/mail/v1/mailItems:batchGet');
  assert.deepEqual(asked.url.searchParams.getAll('names'), [`mailItems/${EVENT}`]);
});

test('a neighbour that fails or is not bound leaves its half unknown', async () => {
  const env = environment(),
    api = await session(env),
    target = await endpoint(api);
  const id = await letter(env, target, 'bare@example.org', EVENT);
  assert.deepEqual((await annotate(api, [id])).data, {});
  neighbours(env, { matches: [{ key: id, tier: 'p1', archived: false }] });
  env.MAIL.fetch = async () => new Response('not JSON', { status: 503 });
  assert.deepEqual((await annotate(api, [id])).data, {
    notes: [{ message: `messages/${id}`, tier: 'p1' }],
    tiers_known: true,
  });
  env.TIERS.matchTiers = async () => {
    throw new Error('unavailable');
  };
  const { status, data } = await annotate(api, [id]);
  assert.deepEqual([status, data], [200, {}]);
});

test('annotate needs 1 to 100 message names', async () => {
  const env = environment(),
    api = await session(env);
  neighbours(env);
  const many = Array.from({ length: 101 }, () => crypto.randomUUID());
  for (const ids of [[], ['not-an-id'], many]) {
    const { status, data } = await annotate(api, ids);
    assert.deepEqual([status, reasonOf(data)], [400, 'BAD_REQUEST'], String(ids.length));
  }
});
