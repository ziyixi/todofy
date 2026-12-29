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
      { key: bill, tier: 'p2' },
      { key: bare, tier: 'p9' },
    ],
    items: [{ name: `mailItems/${EVENT}`, id: EVENT, brief: '账单周四到期。', task_id: 'task-1' }],
  });
  const { status, data } = await annotate(api, [bare, bill, nobody, crypto.randomUUID()]);
  assert.equal(status, 200, JSON.stringify(data));
  assert.deepEqual(data, {
    // A tier this build does not know is no tier.
    notes: [
      { message: `messages/${bare}` },
      { message: `messages/${bill}`, tier: 'p2', brief: '账单周四到期。', task_id: 'task-1' },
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

test('an address in the name of a sender is not the sender', async () => {
  const env = environment(),
    api = await session(env),
    target = await endpoint(api);
  const senders = [
    ['writer@example.org via Docs <docs@example.com>', 'docs@example.com'],
    ['<boss@example.org> <other@example.com>', 'other@example.com'],
    ['boss@example.org, Sales <other@example.com>', 'other@example.com'],
    ['One <one@example.org>, Two <two@example.org>', 'one@example.org'],
    ['one@example.org, two@example.org', 'one@example.org'],
    // The parser found no address: its text is no sender either.
    ['boss@example.org (old) <>', null],
  ];
  const ids = [];
  for (const [from] of senders) ids.push(await letter(env, target, from));
  const asked = neighbours(env);
  assert.equal((await annotate(api, ids)).status, 200);
  assert.deepEqual(
    asked.letters.map(({ key, sender }) => [key, sender]),
    senders.flatMap(([, sender], index) => (sender === null ? [] : [[ids[index], sender]])),
  );
});

test('a neighbour that fails or is not bound leaves its half unknown', async () => {
  const env = environment(),
    api = await session(env),
    target = await endpoint(api);
  const id = await letter(env, target, 'bare@example.org', EVENT);
  assert.deepEqual((await annotate(api, [id])).data, {});
  neighbours(env, { matches: [{ key: id, tier: 'p1' }] });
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

test('the notes of a page of the list are asked for as that page', async () => {
  const env = environment(),
    api = await session(env),
    target = await endpoint(api);
  const at = async (id, minute) => {
    const time = `2026-12-20T18:0${minute}:00.000Z`;
    await env.DB.prepare('UPDATE messages SET received_at=? WHERE id=?').bind(time, id).run();
    return id;
  };
  const old = await at(await letter(env, target, 'bills@example.org', EVENT), 1);
  const newer = await at(await letter(env, target, 'bills@example.org'), 2);
  const other = await at(await letter(env, target, 'other@example.org'), 3);
  const asked = neighbours(env, { items: [{ name: `mailItems/${EVENT}`, id: EVENT, brief: '账单周四到期。' }] });
  const page = 'page_size=1&filter=bills';
  const { data: first } = await api('GET', `/messages?${page}`);
  assert.deepEqual(
    first.messages.map(({ name }) => name),
    [`messages/${newer}`],
  );
  const { status, data } = await api('GET', `/messages:annotateMessagePage?${page}`);
  assert.deepEqual([status, data], [200, { tiers_known: true, briefs_known: true }]);
  assert.deepEqual(
    asked.letters.map(({ key }) => key),
    [newer],
  );
  const next = `${page}&page_token=${encodeURIComponent(first.next_page_token)}`;
  assert.deepEqual((await api('GET', `/messages:annotateMessagePage?${next}`)).data.notes, [
    { message: `messages/${old}`, brief: '账单周四到期。' },
  ]);
  await api('GET', '/messages:annotateMessagePage');
  assert.deepEqual(
    asked.letters.map(({ key }) => key),
    [other, newer, old],
  );
  // The token belongs to its filter, as in the list.
  for (const wrong of [`page_token=${encodeURIComponent(first.next_page_token)}`, 'filter=what%20=%20ever']) {
    const refused = await api('GET', `/messages:annotateMessagePage?${wrong}`);
    assert.deepEqual([refused.status, reasonOf(refused.data)], [400, 'BAD_REQUEST'], wrong);
  }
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
