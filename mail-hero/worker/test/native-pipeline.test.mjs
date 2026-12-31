import test from 'node:test';
import assert from 'node:assert/strict';
import { emailHandler, MAX_RAW_BYTES, RAW_KEY } from '../src/ingest.ts';
import { parseMail, safeHTML, ParseError } from '../src/parser.ts';
import {
  buildPayload,
  cleanupPreviousParses,
  handleDeliveryRequest,
  requestDelivery,
  retryAfter,
} from '../src/pipeline.ts';
import { HttpError } from '../src/security.ts';
import { blankComments, classifySender, ownerEnvelope, spfSource } from '../src/sender-class.ts';
import { intakeFacts, recordRefusal, UNTRUSTED_DAILY_MESSAGES, UNTRUSTED_PER_SENDER } from '../src/intake.ts';

// A strict test stand-in for workerd's native FixedLengthStream. The integration
// suite independently runs the actual runtime implementation.
globalThis.FixedLengthStream = class extends TransformStream {
  constructor(expected) {
    let seen = 0;
    super({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > expected) throw new Error('length_overflow');
        controller.enqueue(chunk);
      },
      flush() {
        if (seen !== expected) throw new Error('length_underflow');
      },
    });
  }
};
const fixture =
  'From: Sender <sender@example.org>\r\nTo: inbox@mail.example.org\r\nSubject: Hello 合成\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSynthetic body\r\n';
const bytes = new TextEncoder().encode(fixture);
function env(options = {}) {
  const objects = new Map(),
    events = [],
    promises = [];
  const value = {
    RECEIVE_ADDRESS: 'inbox@mail.example.org',
    DB: {
      prepare() {
        return {
          first: async () => {
            if (options.dbFail) throw new Error('down');
            return {
              mode: 'forward',
              revision_id: 'revision',
              logical_bytes: 0,
              logical_limit_bytes: MAX_RAW_BYTES * 2,
            };
          },
        };
      },
    },
    COORDINATOR: {
      idFromName: (name) => name,
      get: () => ({
        fetch: async (url, request) => {
          events.push(['schedule', JSON.parse(request.body)]);
          return url.endsWith('/reserve-ingest')
            ? Response.json({
                ingest_seq: 1,
                mode: options.dbFail ? 'archive' : 'forward',
                revision: options.dbFail ? '' : 'revision',
                policy_error: options.dbFail ? 'policy_unavailable' : '',
              })
            : new Response(null, { status: 204 });
        },
      }),
    },
    MAIL_STORE: {
      put: async (key, input, metadata) => {
        events.push(['put', key]);
        if (options.putFail) throw new Error('r2 down');
        const body =
          typeof input === 'string'
            ? new TextEncoder().encode(input)
            : input instanceof ReadableStream
              ? new Uint8Array(await new Response(input).arrayBuffer())
              : new Uint8Array(input);
        objects.set(key, { body, ...metadata });
        return { key };
      },
    },
  };
  return {
    value,
    objects,
    events,
    promises,
    ctx: {
      waitUntil(p) {
        promises.push(p);
      },
    },
  };
}
function message(raw = bytes, declared = raw.byteLength) {
  return {
    to: 'inbox@mail.example.org',
    from: 'sender@example.org',
    raw: new Blob([raw]).stream(),
    rawSize: declared,
    setReject() {
      assert.fail('unexpected permanent rejection');
    },
  };
}
test('ingest durably schedules before R2, freezes policy, and preserves fallback archive', async () => {
  for (const dbFail of [false, true]) {
    const e = env({ dbFail });
    await emailHandler(message(), e.value, e.ctx);
    await Promise.all(e.promises);
    assert.equal(e.events[0][0], 'schedule');
    assert.equal(e.events[1][0], 'put');
    const object = [...e.objects.values()][0];
    assert.deepEqual(object.onlyIf, { etagDoesNotMatch: '*' });
    assert.equal(object.customMetadata.mode, dbFail ? 'archive' : 'forward');
    assert.equal(object.customMetadata.policy_error, dbFail ? 'policy_unavailable' : '');
    assert.deepEqual(object.body, bytes);
  }
});
test(
  'R2 failure aborts the pipe instead of hanging or acknowledging; truncation never stores raw',
  { timeout: 3000 },
  async () => {
    const e = env({ putFail: true });
    await assert.rejects(emailHandler(message(new Uint8Array(100_000)), e.value, e.ctx), /raw_storage_failed/);
    assert.equal(e.objects.size, 0);
    assert.equal(e.events[0][0], 'schedule');
    const truncated = env();
    await assert.rejects(
      emailHandler(message(bytes, bytes.byteLength + 1), truncated.value, truncated.ctx),
      /raw_storage_failed/,
    );
    assert.equal(truncated.objects.size, 0);
  },
);
test('maintenance refuses ingestion before scheduling or saving', async () => {
  const e = env();
  e.value.MAINTENANCE_MODE = 'true';
  await assert.rejects(emailHandler(message(), e.value, e.ctx), /maintenance/);
  assert.equal(e.events.length, 0);
});
test('a wrong recipient or an impossible size is refused permanently before reserving or storing anything', async () => {
  const refused = (to, rawSize) => {
    const value = { ...message(), to, rawSize, reasons: [] };
    value.setReject = (reason) => value.reasons.push(reason);
    return value;
  };
  for (const [to, rawSize, reason] of [
    ['other@mail.example.org', bytes.byteLength, 'Unknown recipient'],
    ['inbox@mail.example.org.evil.example', bytes.byteLength, 'Unknown recipient'],
    ['inbox@mail.example.org', 0, 'Message size exceeds limit'],
    ['inbox@mail.example.org', MAX_RAW_BYTES + 1, 'Message size exceeds limit'],
    ['inbox@mail.example.org', 1.5, 'Message size exceeds limit'],
    ['inbox@mail.example.org', Number.NaN, 'Message size exceeds limit'],
  ]) {
    const e = env(),
      mail = refused(to, rawSize);
    await emailHandler(mail, e.value, e.ctx);
    assert.deepEqual(mail.reasons, [reason], `${to} ${rawSize}`);
    assert.deepEqual(e.events, [], 'nothing is reserved or stored');
    assert.equal(e.promises.length, 0);
  }
  // The configured address matches whatever its case: real mail to it is kept.
  const e = env();
  await emailHandler({ ...message(), to: 'INBOX@Mail.Example.ORG' }, e.value, e.ctx);
  assert.deepEqual([...e.objects.values()][0].body, bytes);
});
test('an unusable reservation fails intake before R2, and every stored or failed raw settles its reservation', async () => {
  /** env() whose coordinator answers `/reserve-ingest` with `reserve()` and records every path and body. */
  function recording(reserve, options = {}) {
    const e = env(options),
      calls = [];
    e.value.COORDINATOR.get = () => ({
      fetch: async (url, request) => {
        const path = new URL(url).pathname;
        calls.push([path, JSON.parse(request.body)]);
        return path === '/reserve-ingest' ? reserve() : new Response(null, { status: 204 });
      },
    });
    return { ...e, calls };
  }
  const granted = { ingest_seq: 7, mode: 'forward', revision: 'revision', raw_retention_days: 7 };
  // A scheduler that cannot register the work, or a reservation it cannot have made, keeps the raw out of R2: the
  // sending server is told to retry instead of the mail being stored without a job.
  for (const [reserve, error] of [
    [() => new Response(null, { status: 503 }), /scheduler_unavailable/],
    [() => Response.json({ ...granted, ingest_seq: 0 }), /invalid_intake_reservation/],
    [() => Response.json({ ...granted, ingest_seq: '7' }), /invalid_intake_reservation/],
    [() => Response.json({ ...granted, mode: 'deliver' }), /invalid_intake_reservation/],
    [() => Response.json({ mode: 'archive' }), /invalid_intake_reservation/],
  ]) {
    const e = recording(reserve);
    await assert.rejects(emailHandler(message(), e.value, e.ctx), error);
    assert.deepEqual(
      e.calls.map(([path]) => path),
      ['/reserve-ingest'],
    );
    assert.equal(e.objects.size, 0);
    assert.equal(e.promises.length, 0);
  }

  // Stored: the reservation settles as saved, and the parse job is woken for the very key R2 holds.
  const stored = recording(() => Response.json(granted));
  await emailHandler(message(), stored.value, stored.ctx);
  await Promise.all(stored.promises);
  const [key] = [...stored.objects.keys()];
  assert.match(key, RAW_KEY);
  // The reservation carries the sender class, the header behind it and the salted sender hash (sender-class.ts).
  const [[, reserved]] = stored.calls;
  assert.match(reserved.sender_hash, /^[0-9a-f]{16}$/);
  assert.deepEqual(stored.calls, [
    [
      '/reserve-ingest',
      { key, size: bytes.byteLength, auth: 'none', sender_class: 'untrusted', sender_hash: reserved.sender_hash },
    ],
    ['/ingest/settle', { key, saved: true }],
    ['/enqueue', { type: 'parse', key }],
  ]);
  const metadata = stored.objects.get(key).customMetadata;
  assert.deepEqual(
    [metadata.ingest_seq, metadata.mode, metadata.revision, metadata.raw_retention_days, metadata.raw_size],
    ['7', 'forward', 'revision', '7', String(bytes.byteLength)],
  );

  // A failed R2 write is reported as not saved (the coordinator checks R2 before it releases), never parsed.
  const failed = recording(() => Response.json(granted), { putFail: true });
  await assert.rejects(emailHandler(message(), failed.value, failed.ctx), /raw_storage_failed/);
  const [[, reservation], settle] = failed.calls;
  assert.deepEqual(settle, ['/ingest/settle', { key: reservation.key, saved: false }]);
  assert.equal(failed.calls.length, 2, 'no parse job for a raw that was not saved');

  // An object already under the key (R2's etagDoesNotMatch precondition) is never overwritten or acknowledged.
  const taken = recording(() => Response.json(granted));
  taken.value.MAIL_STORE.put = async () => null;
  await assert.rejects(emailHandler(message(), taken.value, taken.ctx), /raw_storage_failed/);
  assert.deepEqual(taken.calls[1], ['/ingest/settle', { key: taken.calls[0][1].key, saved: false }]);
  assert.equal(taken.calls.length, 2);

  // A lost settle or wake does not undo the receipt: the job was registered with the reservation.
  const lost = env();
  lost.value.COORDINATOR.get = () => ({
    fetch: async (url) => {
      if (url.endsWith('/reserve-ingest')) return Response.json(granted);
      throw new Error('coordinator reset');
    },
  });
  await emailHandler(message(), lost.value, lost.ctx);
  await Promise.all(lost.promises);
  assert.equal(lost.objects.size, 1);
});
test('MIME decode, safe HTML, attachment metadata and frozen webhook contract', async () => {
  const e = env();
  const parsed = await parseMail(bytes.buffer, e.value, 'parsed/test/claim');
  assert.equal(parsed.mail.subject, 'Hello 合成');
  assert.equal(parsed.mail.text, 'Synthetic body');
  const html = safeHTML(
    '<p onclick="bad()">Hello<img src="https://tracker/x"><script>bad()</script><a href="javascript:bad()">x</a><a href="https://example.org/">link</a></p>',
  );
  assert.doesNotMatch(html.html, /onclick|img|script|javascript/);
  assert.match(html.html, /noopener noreferrer/);
  // The contract's IDs are UUIDs (proto/mailhero/webhook/v1/mail_received.proto): the codec refuses anything else.
  assert.throws(
    () =>
      buildPayload({
        eventID: 'event',
        messageID: 'message',
        receivedAt: '2026-09-25T00:00:00.000Z',
        parsed: parsed.mail,
        address: 'inbox@mail.example.org',
      }),
    { code: 'invalid_payload' },
  );
  const eventID = '5d0f8a64-2b7e-4c51-9a1d-0e3b6f7c8d90',
    messageID = '5d0f8a64-2b7e-4c51-9a1d-0e3b6f7c8d91';
  const event = JSON.parse(
    buildPayload({
      eventID,
      messageID,
      receivedAt: '2026-09-25T00:00:00.000Z',
      parsed: parsed.mail,
      address: 'inbox@mail.example.org',
    }),
  );
  assert.equal(event.type, 'mail.received.v1');
  assert.equal(event.event_id, eventID);
  assert.deepEqual(event.message.to, []);
  assert.equal(event.message.text, 'Synthetic body');
  assert.equal(event.message.sent_at, null);
});
test('a name that holds an @ keeps its bracketed address, and Mail Hero finds its own', async () => {
  const e = env();
  const read = async (from, to) => {
    const raw = `From: ${from}\r\nTo: ${to}\r\nSubject: Synthetic\r\n\r\nbody`;
    return (await parseMail(new TextEncoder().encode(raw).buffer, e.value, 'parsed/test/names')).mail;
  };
  const mail = await read('writer@example.org via Docs <docs@example.com>', 'Joe @ Home <inbox@mail.example.org>');
  assert.deepEqual(mail.from, [{ address: 'docs@example.com', name: 'writer@example.org via Docs' }]);
  const sentTo = (to) =>
    JSON.parse(
      buildPayload({
        eventID: '5d0f8a64-2b7e-4c51-9a1d-0e3b6f7c8d92',
        messageID: '5d0f8a64-2b7e-4c51-9a1d-0e3b6f7c8d93',
        receivedAt: '2026-09-25T00:00:00.000Z',
        parsed: { ...mail, to },
        address: 'inbox@mail.example.org',
      }),
    ).message.to;
  assert.deepEqual(sentTo(mail.to), []);
  // An entry without a readable address still tells Mail Hero's own in its text.
  const other = { address: '', name: 'Synthetic one@example.org two@example.org' };
  assert.deepEqual(sentTo([{ address: '', name: 'Joe <Inbox@mail.example.org> (old)' }, other]), [other]);

  // Every other sender stays as the parser reads it.
  const plain = await read('"a@b.org, C" <docs@example.com>', 'Synthetic <one@example.org>, two@example.org');
  assert.deepEqual(plain.from, [{ address: 'docs@example.com', name: 'a@b.org, C' }]);
  assert.deepEqual(plain.to, [
    { address: 'one@example.org', name: 'Synthetic' },
    { address: 'two@example.org', name: '' },
  ]);
});
test('MIME budgets reject deep/too many parts without destroying original fixture', async () => {
  const raw = [
    'Content-Type: multipart/mixed; boundary=b',
    '',
    '',
    ...Array.from({ length: 201 }, () => ['--b', 'Content-Type: text/plain', '', 'body'].join('\r\n')),
    '--b--',
    '',
  ].join('\r\n');
  await assert.rejects(parseMail(new TextEncoder().encode(raw).buffer, env().value, 'parsed/test/claim'), ParseError);
});
test('Retry-After supports seconds/date and never schedules a past date', () => {
  const time = Date.parse('2026-09-25T00:00:00Z');
  assert.equal(retryAfter('60', time), time + 60000);
  assert.equal(retryAfter('Fri, 25 Sep 2026 00:02:00 GMT', time), time + 120000);
  assert.equal(retryAfter('Fri, 25 Sep 2020 00:02:00 GMT', time), time);
  assert.equal(retryAfter('nonsense', time), null);
});

import { DatabaseSync } from 'node:sqlite';
import { MailCoordinator } from '../src/coordinator.ts';
test('parse cleanup stays within D1 LIKE limit and never touches an adjacent message ID', async () => {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('CREATE TABLE maintenance(id TEXT PRIMARY KEY,value TEXT NOT NULL)');
    const id = '11111111-1111-4111-8111-111111111111',
      adjacent = '11111111-1111-4111-8111-111111111112';
    const own = `parse_cleanup:${id}:claim`,
      neighbor = `parse_cleanup:${adjacent}:claim`;
    const ownPrefix = `parsed/${id}/claim/`,
      neighborPrefix = `parsed/${adjacent}/claim/`;
    database.prepare('INSERT INTO maintenance(id,value) VALUES(?,?)').run(own, ownPrefix);
    database.prepare('INSERT INTO maintenance(id,value) VALUES(?,?)').run(neighbor, neighborPrefix);
    const listed = [];
    const env = {
      DB: {
        prepare(sql) {
          return {
            bind(...values) {
              // Cloudflare's production SQLite rejects LIKE/GLOB patterns >50 bytes.
              // The former `parse_cleanup:<UUID>:%` query fails here before any purge.
              if (
                /\b(?:LIKE|GLOB)\s*\?/i.test(sql) &&
                values.some((value) => typeof value === 'string' && Buffer.byteLength(value) > 50)
              )
                throw new Error('SQLITE_ERROR: LIKE or GLOB pattern too complex');
              return {
                all: async () => ({ results: database.prepare(sql).all(...values) }),
                run: async () => database.prepare(sql).run(...values),
              };
            },
          };
        },
      },
      MAIL_STORE: {
        async list({ prefix }) {
          listed.push(prefix);
          return { objects: [], truncated: false };
        },
        async delete() {
          assert.fail('no synthetic R2 object exists');
        },
      },
    };
    const formerPattern = `parse_cleanup:${id}:%`;
    assert.equal(Buffer.byteLength(formerPattern), 52);
    assert.throws(
      () => env.DB.prepare('SELECT id,value FROM maintenance WHERE id LIKE ?').bind(formerPattern),
      /LIKE or GLOB pattern too complex/,
    );
    await cleanupPreviousParses(env, id);
    assert.deepEqual(listed, [ownPrefix]);
    assert.equal(database.prepare('SELECT id FROM maintenance WHERE id=?').get(own), undefined);
    assert.equal(database.prepare('SELECT value FROM maintenance WHERE id=?').get(neighbor).value, neighborPrefix);
    const plan = database
      .prepare('EXPLAIN QUERY PLAN SELECT id,value FROM maintenance WHERE id>=? AND id<? ORDER BY id LIMIT 4')
      .all(`parse_cleanup:${id}:`, `parse_cleanup:${id};`);
    assert.ok(
      plan.some((row) => row.detail.includes('sqlite_autoindex_maintenance_1')),
      JSON.stringify(plan),
    );
  } finally {
    database.close();
  }
});
function coordinatorState() {
  const database = new DatabaseSync(':memory:');
  const kept = new Map();
  let alarm = null;
  const state = {
    storage: {
      kv: { get: (key) => kept.get(key), put: (key, value) => kept.set(key, value) },
      sql: {
        exec(query, ...values) {
          const statement = database.prepare(query);
          const rows = statement.columns().length ? statement.all(...values) : (statement.run(...values), []);
          return {
            toArray: () => rows,
            one: () => {
              assert.equal(rows.length, 1);
              return rows[0];
            },
            [Symbol.iterator]: () => rows[Symbol.iterator](),
          };
        },
      },
      transactionSync(fn) {
        database.exec('BEGIN');
        try {
          const result = fn();
          database.exec('COMMIT');
          return result;
        } catch (error) {
          database.exec('ROLLBACK');
          throw error;
        }
      },
      async setAlarm(value) {
        alarm = value;
      },
      async getAlarm() {
        return alarm;
      },
    },
  };
  return {
    state,
    database,
    get alarm() {
      return alarm;
    },
  };
}
const key1 = 'raw/11111111-1111-4111-8111-111111111111.eml';
const key2 = 'raw/22222222-2222-4222-8222-222222222222.eml';
function capacityEnv(extra = {}) {
  return {
    DB: {
      prepare() {
        return {
          first: async () => ({ logical_bytes: 0, logical_limit_bytes: 5 * 1024 * 1024 * 1024, mode: 'archive' }),
        };
      },
    },
    MAIL_STORE: { list: async () => ({ objects: [], truncated: false }) },
    ...extra,
  };
}
function internal(path, value) {
  return new Request('https://coordinator' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  });
}
test('durable ingress reservation is atomic, idempotent across reconstruction, and caps count/bytes', async () => {
  const s = coordinatorState(),
    e = capacityEnv({ INGEST_DAILY_MESSAGE_LIMIT: '1', INGEST_DAILY_BYTE_LIMIT: '100' });
  let coordinator = new MailCoordinator(s.state, e);
  assert.equal((await coordinator.fetch(internal('/reserve-ingest', { key: key1, size: 80 }))).status, 200);
  coordinator = new MailCoordinator(s.state, e);
  assert.equal((await coordinator.fetch(internal('/reserve-ingest', { key: key1, size: 80 }))).status, 200);
  assert.equal((await coordinator.fetch(internal('/reserve-ingest', { key: key1, size: 81 }))).status, 429);
  assert.equal((await coordinator.fetch(internal('/reserve-ingest', { key: key2, size: 1 }))).status, 429);
  assert.equal(s.database.prepare('SELECT count(*) n FROM jobs').get().n, 1);
  assert.equal(s.database.prepare('SELECT sum(size) n FROM ingress_reservations').get().n, 80);
  assert.ok(s.alarm > Date.now());
  s.database.close();
});
test('an alarm preserves a newer enqueue while an older job awaits D1', async () => {
  const s = coordinatorState();
  let release, started;
  const waiting = new Promise((resolve) => {
      release = resolve;
    }),
    entered = new Promise((resolve) => {
      started = resolve;
    });
  const e = {
    DB: {
      prepare() {
        return {
          bind() {
            return this;
          },
          async first() {
            started();
            await waiting;
            return null;
          },
        };
      },
    },
    MAIL_STORE: { get: async () => null },
  };
  const coordinator = new MailCoordinator(s.state, e);
  s.database.prepare('UPDATE capacity_control SET initialized=1').run();
  await coordinator.fetch(internal('/enqueue', { type: 'parse', key: key1 }));
  const running = coordinator.alarm();
  await entered;
  await coordinator.fetch(internal('/enqueue', { type: 'parse', key: key1 }));
  release();
  await running;
  const job = s.database.prepare('SELECT * FROM jobs').get();
  assert.equal(job.version, 2);
  assert.equal(job.attempts, 1);
  assert.equal(job.run_started, null);
  assert.ok(job.due < Date.now() + 1000, 'new immediate intent must not be postponed by prior result');
  s.database.close();
});
test('three interrupted parse executions stop automatic retry and retain the raw', async () => {
  const s = coordinatorState(),
    updates = [],
    capacityCalls = [];
  const messageID = key1.slice(4, -4);
  const e = {
    DB: {
      prepare(sql) {
        return {
          bind(...values) {
            this.values = values;
            return this;
          },
          async first() {
            return sql.includes('ingest_receipts')
              ? { message_id: messageID }
              : { id: messageID, parse_state: 'parsing', content_deleted_at: null, raw_key: key1, content_bytes: 123 };
          },
          async run() {
            updates.push([sql, this.values]);
            return { meta: { changes: 1 } };
          },
        };
      },
    },
    MAIL_STORE: {
      delete() {
        assert.fail('interrupted parse must keep raw');
      },
    },
    COORDINATOR: {
      idFromName: (name) => name,
      get: () => ({
        fetch: async (url, request) => {
          capacityCalls.push([url, JSON.parse(request.body)]);
          return new Response(null, { status: 204 });
        },
      }),
    },
  };
  let coordinator = new MailCoordinator(s.state, e);
  s.database.prepare('UPDATE capacity_control SET initialized=1').run();
  await coordinator.fetch(internal('/enqueue', { type: 'parse', key: key1 }));
  s.database.prepare('UPDATE jobs SET run_started=?,crashes=2').run(Date.now() - 60000);
  coordinator = new MailCoordinator(s.state, e);
  await coordinator.alarm();
  const job = s.database.prepare('SELECT * FROM jobs').get();
  assert.equal(job.failed, 1);
  assert.equal(job.error, 'processing_interrupted_limit');
  assert.deepEqual(capacityCalls, [
    ['https://coordinator/capacity/settle', { key: key1, bytes: 123, legacy_bytes: 123 }],
  ]);
  assert.match(updates[0][0], /parse_state='failed'/);
  assert.match(updates[0][0], /processing_interrupted_limit/);
  await coordinator.fetch(internal('/enqueue', { type: 'parse', key: key1 }));
  assert.equal(s.database.prepare('SELECT crashes FROM jobs').get().crashes, 0);
  s.database.close();
});

test('byte quota also rejects before R2 upload and accepts no partial reservation', async () => {
  const s = coordinatorState(),
    coordinator = new MailCoordinator(
      s.state,
      capacityEnv({ INGEST_DAILY_MESSAGE_LIMIT: '3', INGEST_DAILY_BYTE_LIMIT: '100' }),
    );
  assert.equal((await coordinator.fetch(internal('/reserve-ingest', { key: key1, size: 80 }))).status, 200);
  assert.equal((await coordinator.fetch(internal('/reserve-ingest', { key: key2, size: 21 }))).status, 429);
  assert.equal(s.database.prepare('SELECT count(*) n FROM ingress_reservations').get().n, 1);
  const e = env();
  e.value.COORDINATOR.get = () => ({ fetch: async () => new Response(null, { status: 429 }) });
  await assert.rejects(emailHandler(message(), e.value, e.ctx), /logical_or_daily_capacity/);
  assert.equal(e.objects.size, 0);
  assert.equal(s.database.prepare('SELECT count(*) n FROM jobs').get().n, 1);
  s.database.close();
});
test('very large Retry-After values become a finite manual pause instead of overflowing Date', () => {
  const future = retryAfter('99999999999999999999999999');
  assert.ok(future > Date.now() + 86400000);
  assert.ok(Number.isFinite(Date.parse(new Date(future).toISOString())));
});

test('requestDelivery: the coordinator creates the delivery; its errors keep their status and code, never a provider text', async () => {
  const coordinator = (answer) => ({
    COORDINATOR: {
      idFromName: (name) => name,
      get: () => ({
        fetch: async (url, init) => {
          assert.equal(url, 'https://coordinator/deliveries/create');
          return answer(JSON.parse(init.body));
        },
      }),
    },
  });
  const request = { kind: 'message', options: { messageID: 'm', revisionID: 'r', actionID: 'a', retryMode: 'auto' } };
  assert.equal(
    await requestDelivery(
      coordinator((body) => {
        assert.deepEqual(body, request);
        return Response.json({ event_id: 'e' });
      }),
      request,
    ),
    'e',
  );
  await assert.rejects(
    requestDelivery(
      coordinator(() =>
        Response.json({ error: { status: 409, code: 'version_conflict', message: 'changed' } }, { status: 409 }),
      ),
      request,
    ),
    (error) =>
      error instanceof HttpError &&
      error.status === 409 &&
      error.code === 'version_conflict' &&
      error.message === 'changed',
  );
  await assert.rejects(
    requestDelivery(
      coordinator(() => Response.json({ error: { code: 'logical_capacity' } }, { status: 503 })),
      request,
    ),
    (error) => !(error instanceof HttpError) && error.message === 'logical_capacity',
  );
  for (const response of [
    () => Response.json({ error: { code: 'SELECT * FROM x' } }, { status: 503 }),
    () => new Response('overloaded', { status: 503 }),
    () => new Response(null, { status: 400 }),
  ])
    await assert.rejects(
      requestDelivery(coordinator(response), request),
      (error) => !(error instanceof HttpError) && error.message === 'scheduler_unavailable',
    );
});
test('handleDeliveryRequest refuses other methods, large bodies and malformed requests before creating anything', async () => {
  const env = {
    DB: {
      prepare() {
        assert.fail('no D1 access for a refused request');
      },
    },
  };
  const post = (body, headers = {}) =>
    new Request('https://coordinator/deliveries/create', {
      method: 'POST',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  assert.equal((await handleDeliveryRequest(env, new Request('https://coordinator/deliveries/create'))).status, 405);
  assert.equal(
    (
      await handleDeliveryRequest(
        env,
        post({ kind: 'canary', revisionID: 'r', runID: 'x' }, { 'Content-Length': '5000' }),
      )
    ).status,
    413,
  );
  for (const body of [
    'not json',
    null,
    { kind: 'other' },
    { kind: 'canary', revisionID: 'r' },
    { kind: 'connection_test', revisionID: 1, actionID: 'a' },
    { kind: 'message', options: { messageID: 'm' } },
    { kind: 'message', options: { messageID: 'm', revisionID: 'r', retryMode: 'never' } },
    { kind: 'message', options: { messageID: 'm', revisionID: 'r', expectedMessageVersion: 1.5 } },
    { kind: 'message', options: { messageID: 'm', revisionID: 'r', actionID: 'x'.repeat(201) } },
  ])
    assert.equal((await handleDeliveryRequest(env, post(body))).status, 400, JSON.stringify(body));
});

// ---- sender class (sender-class.ts) and intake accounting (intake.ts) ----------------------------------------------

const OWNERS = { ACCESS_OWNER: 'owner.name@gmail.com', ACCESS_OWNER_ALIASES: 'other@owner.example' };
const FORWARDED = 'ownername+caf_=inbox=mail.example.org@gmail.com';
const ARC =
  'i=2; mx.cloudflare.net; dkim=pass header.d=gmail.com; spf=pass (mx.cloudflare.net: domain of sender designates 192.0.2.1 as permitted sender) smtp.mailfrom=gmail.com; dmarc=pass header.from=example.org';

test('the owner forwarding form of an owner address is trusted only with the receiving server SPF pass', async () => {
  assert.equal(ownerEnvelope(FORWARDED, [OWNERS.ACCESS_OWNER]), true);
  assert.equal(ownerEnvelope('Owner.Name@gmail.com', [OWNERS.ACCESS_OWNER]), true);
  assert.equal(ownerEnvelope('other+caf_=x=y@owner.example', ['other@owner.example']), true);
  assert.equal(ownerEnvelope('ownername+other@gmail.com', [OWNERS.ACCESS_OWNER]), false);
  assert.equal(ownerEnvelope('ownername@googlemail.com', [OWNERS.ACCESS_OWNER]), false);
  assert.equal(ownerEnvelope('someone@gmail.com', [OWNERS.ACCESS_OWNER]), false);
  const sender = (from, headers) => classifySender({ from, headers: new Headers(headers) }, OWNERS);
  const trusted = await sender(FORWARDED, { 'ARC-Authentication-Results': ARC });
  assert.deepEqual([trusted.senderClass, trusted.auth], ['trusted', 'arc']);
  assert.match(trusted.hash, /^[0-9a-f]{16}$/);
  // A pass for another domain, a stranger's envelope, no header at all: untrusted.
  const stranger = await sender('attacker@evil.example', { 'ARC-Authentication-Results': ARC });
  assert.deepEqual([stranger.senderClass, stranger.auth], ['untrusted', 'none']);
  assert.deepEqual((await sender(FORWARDED, {})).senderClass, 'untrusted');
  // A message whose headers cannot be read proves nothing.
  const unreadable = await classifySender({ from: FORWARDED }, OWNERS);
  assert.deepEqual([unreadable.senderClass, unreadable.auth], ['untrusted', 'none']);
});

test('only the topmost header of the receiving server counts, and nothing inside its comments or quotes', () => {
  const source = (headers) => spfSource(new Headers(headers), 'gmail.com');
  assert.equal(source({ 'Authentication-Results': 'mx.cloudflare.net; spf=pass smtp.mailfrom=gmail.com' }), 'results');
  assert.equal(
    source({
      'Received-SPF': 'pass (mx.cloudflare.net: ok) receiver=mx.cloudflare.net; envelope-from=a+caf_=b@gmail.com',
    }),
    'received_spf',
  );
  // Another server's header, a header the sender appended below the receiver's, two spf results: none.
  assert.equal(source({ 'Authentication-Results': 'mx.google.com; spf=pass smtp.mailfrom=gmail.com' }), 'none');
  const forged = new Headers();
  forged.append('Authentication-Results', 'mx.cloudflare.net; spf=fail smtp.mailfrom=gmail.com');
  forged.append('Authentication-Results', 'mx.cloudflare.net; spf=pass smtp.mailfrom=gmail.com');
  assert.equal(spfSource(forged, 'gmail.com'), 'none');
  assert.equal(
    source({
      'Authentication-Results': 'mx.cloudflare.net; spf=pass smtp.mailfrom=gmail.com; spf=pass smtp.mailfrom=gmail.com',
    }),
    'none',
  );
  // A quoted local part that spells a pass, and a comment that does: blanked before the results are read.
  assert.equal(
    source({
      'Authentication-Results':
        'mx.cloudflare.net; spf=fail smtp.mailfrom="x;spf=pass smtp.mailfrom=gmail.com"@evil.example',
    }),
    'none',
  );
  assert.equal(source({ 'Received-SPF': 'fail (x; receiver=mx.cloudflare.net) envelope-from=a@gmail.com' }), 'none');
  assert.equal(blankComments('a (b "c)" d) e'), `a${' '.repeat(12)}e`);
  assert.equal(blankComments('a (open'), null);
});

test('Cloudflare dual-SPF (helo + mailfrom) and quoted envelope-from headers are recognized without weakening spoofing guards', async () => {
  const source = (headers) => spfSource(new Headers(headers), 'gmail.com');
  // Cloudflare's real ARC-Authentication-Results / Authentication-Results format: separate spf entries for helo and mailfrom.
  const dualArc =
    'i=2; mx.cloudflare.net; dkim=pass header.d=gmail.com; ' +
    'spf=none (mx.cloudflare.net: no SPF records found for mail-ej1-f41.google.com) smtp.helo=mail-ej1-f41.google.com; ' +
    `spf=pass (mx.cloudflare.net: domain of ${FORWARDED} designates 192.0.2.1 as permitted sender) smtp.mailfrom=${FORWARDED}; ` +
    'dmarc=pass header.from=example.org';
  assert.equal(source({ 'ARC-Authentication-Results': dualArc }), 'arc');
  const trustedDual = await classifySender(
    { from: FORWARDED, headers: new Headers({ 'ARC-Authentication-Results': dualArc }) },
    OWNERS,
  );
  assert.deepEqual([trustedDual.senderClass, trustedDual.auth], ['trusted', 'arc']);
  // Quoted smtp.mailfrom (RFC 8601 allows quoted values, e.g. because `+caf_=` contains `=`), quoted local-part, and <...>.
  assert.equal(
    source({
      'Authentication-Results': `mx.cloudflare.net; spf=none smtp.helo=mail-ej1-f41.google.com; spf=pass smtp.mailfrom="${FORWARDED}"`,
    }),
    'results',
  );
  assert.equal(
    source({
      'Authentication-Results':
        'mx.cloudflare.net; spf=pass smtp.mailfrom="ownername+caf_=inbox=mail.example.org"@gmail.com',
    }),
    'results',
  );
  assert.equal(
    source({ 'Authentication-Results': `mx.cloudflare.net; spf=pass smtp.mailfrom=<${FORWARDED}>` }),
    'results',
  );
  // RFC 7208 Received-SPF with quoted envelope-from, client-ip, helo and trailing semicolon.
  assert.equal(
    source({
      'Received-SPF':
        `pass (mx.cloudflare.net: domain of ${FORWARDED} designates 192.0.2.1 as permitted sender) ` +
        `client-ip=192.0.2.1; envelope-from="${FORWARDED}"; helo=mail-ej1-f41.google.com; receiver=mx.cloudflare.net;`,
    }),
    'received_spf',
  );
  // Long lower headers (>8000 bytes) whose slice cuts inside a lower comment must not invalidate the topmost header.
  const longChain = new Headers();
  longChain.append('ARC-Authentication-Results', dualArc);
  longChain.append(
    'ARC-Authentication-Results',
    `i=1; mx.google.com; spf=pass (${'x'.repeat(8500)}) smtp.mailfrom=example.org`,
  );
  assert.equal(spfSource(longChain, 'gmail.com'), 'arc');
  // Negative / spoofing guards stay strict.
  assert.equal(source({ 'Authentication-Results': 'mx.cloudflare.net; spf=pass smtp.helo=gmail.com' }), 'none');
  assert.equal(
    source({
      'Authentication-Results': 'mx.cloudflare.net; spf=fail smtp.mailfrom=gmail.com; spf=pass smtp.mailfrom=gmail.com',
    }),
    'none',
  );
  assert.equal(
    source({ 'Authentication-Results': 'mx.cloudflare.net; spf=fail; spf=pass smtp.mailfrom=gmail.com' }),
    'none',
  );
  assert.equal(
    source({ 'Authentication-Results': 'mx.cloudflare.net; spf=pass smtp.mailfrom="user@gmail.com"@evil.example' }),
    'none',
  );
  assert.equal(
    source({
      'Authentication-Results': 'mx.cloudflare.net; spf=pass smtp.mailfrom="user@evil.example" other=gmail.com',
    }),
    'none',
  );
  assert.equal(
    source({
      'Received-SPF':
        'pass (mx.cloudflare.net: ok) identity=helo; receiver=mx.cloudflare.net; envelope-from="a@gmail.com"',
    }),
    'none',
  );
  assert.equal(
    source({
      'Received-SPF':
        'pass (mx.cloudflare.net: ok) client-ip=192.0.2.1; envelope-from="a@gmail.com; receiver=mx.cloudflare.net"',
    }),
    'none',
  );
});

test('the email handler sends the sender class, keeps it with the raw and refuses for good on 403', async () => {
  const e = env();
  const sent = [];
  const original = e.value.COORDINATOR.get();
  e.value.COORDINATOR.get = () => ({
    fetch: async (url, init) => {
      if (url.endsWith('/reserve-ingest')) sent.push(JSON.parse(init.body));
      return original.fetch(url, init);
    },
  });
  Object.assign(e.value, OWNERS);
  await emailHandler({ ...message(), headers: new Headers() }, e.value, e.ctx);
  assert.equal(sent[0].sender_class, 'untrusted');
  assert.equal(sent[0].auth, 'none');
  assert.match(sent[0].sender_hash, /^[0-9a-f]{16}$/);
  assert.equal([...e.objects.values()][0].customMetadata.sender_class, 'untrusted');
  const refused = env();
  refused.value.COORDINATOR.get = () => ({ fetch: async () => new Response(null, { status: 403 }) });
  const rejected = [];
  await emailHandler({ ...message(), setReject: (reason) => rejected.push(reason) }, refused.value, refused.ctx);
  assert.deepEqual(rejected, ['Sender limit reached']);
  assert.equal(refused.objects.size, 0);
});

test('a used-up share is one failure until its day ends; each refusal for want of capacity is a new one', () => {
  const { state, database } = coordinatorState();
  const sql = state.storage.sql;
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  new MailCoordinator(state, capacityEnv({}));
  const start = Date.parse('2026-10-01T10:00:00Z');
  const refuse = (reason, at) => {
    const day = new Date(at).toISOString().slice(0, 10);
    recordRefusal(sql, day, reason, at);
    const { rejected, refusing_since } = intakeFacts(sql, day);
    return [rejected, refusing_since];
  };
  assert.deepEqual(refuse('daily_limit', start), [1, start]);
  assert.deepEqual(refuse('daily_limit', start + HOUR), [2, start]);
  assert.deepEqual(refuse('sender_limit', start + 2 * HOUR), [3, start + 2 * HOUR]);
  assert.deepEqual(refuse('sender_limit', start + 3 * HOUR), [4, start + 2 * HOUR]);
  assert.deepEqual(refuse('capacity', start + 4 * HOUR), [5, start + 4 * HOUR]);
  assert.deepEqual(refuse('capacity', start + 5 * HOUR), [6, start + 5 * HOUR]);
  assert.deepEqual(refuse('daily_limit', start + DAY), [1, start + DAY]);
  // What an earlier release counted has no time.
  sql.exec("INSERT INTO ingest_refusals(day,reason,n) VALUES('2026-10-03','daily_limit',4)");
  assert.deepEqual(refuse('daily_limit', start + 2 * DAY), [5, null]);
  database.close();
});

test('reservations keep the sender class; refusals are counted by reason; enforce limits only untrusted mail', async () => {
  const keyOf = (n) => `raw/${String(n).padStart(8, '0')}-1111-4111-8111-111111111111.eml`;
  const reserve = (coordinator, n, extra) =>
    coordinator.fetch(internal('/reserve-ingest', { key: keyOf(n), size: 10, ...extra }));
  const untrusted = (hash) => ({ sender_class: 'untrusted', auth: 'none', sender_hash: hash });
  // observe: no refusal for the class, and only the daily cap counts.
  const observed = coordinatorState(),
    watching = new MailCoordinator(observed.state, capacityEnv({ INGEST_DAILY_MESSAGE_LIMIT: '2' }));
  assert.equal((await reserve(watching, 1, untrusted('a'.repeat(16)))).status, 200);
  assert.equal(
    (await reserve(watching, 2, { sender_class: 'trusted', auth: 'arc', sender_hash: 'b'.repeat(16) })).status,
    200,
  );
  assert.equal((await reserve(watching, 3, untrusted('a'.repeat(16)))).status, 429);
  const sql = observed.state.storage.sql,
    day = new Date().toISOString().slice(0, 10);
  const facts = intakeFacts(sql, day);
  assert.deepEqual(
    [facts.trusted, facts.untrusted, facts.auth_none, facts.rejected, facts.last_saved_at],
    [1, 1, 1, 1, null],
  );
  assert.ok(facts.since <= Date.now());
  assert.ok(facts.refusing_since >= facts.since && facts.refusing_since <= Date.now());
  assert.deepEqual(
    observed.database
      .prepare('SELECT reason,n FROM ingest_refusals')
      .all()
      .map((r) => ({ ...r })),
    [{ reason: 'daily_limit', n: 1 }],
  );
  observed.database.close();
  // enforce: untrusted mail has its own share and per-sender cap, answered 403; trusted mail is not held.
  const enforced = coordinatorState(),
    strict = new MailCoordinator(enforced.state, capacityEnv({ INGEST_SENDER_POLICY: 'enforce' }));
  for (let n = 0; n < UNTRUSTED_PER_SENDER; n++)
    assert.equal((await reserve(strict, n, untrusted('c'.repeat(16)))).status, 200);
  assert.equal((await reserve(strict, 100, untrusted('c'.repeat(16)))).status, 403);
  for (let n = UNTRUSTED_PER_SENDER; n < UNTRUSTED_DAILY_MESSAGES; n++)
    assert.equal((await reserve(strict, n, untrusted(n.toString(16).padStart(16, '0')))).status, 200);
  assert.equal((await reserve(strict, 101, untrusted('d'.repeat(16)))).status, 403);
  // An older handler that sends no class is held like untrusted mail.
  assert.equal((await reserve(strict, 102, {})).status, 403);
  assert.equal(
    (await reserve(strict, 103, { sender_class: 'trusted', auth: 'arc', sender_hash: 'e'.repeat(16) })).status,
    200,
  );
  assert.equal(intakeFacts(enforced.state.storage.sql, day).rejected, 3);
  enforced.database.close();
});

test('an upload saved by real mail is the newest receipt intake facts report', async () => {
  const s = coordinatorState(),
    coordinator = new MailCoordinator(s.state, capacityEnv());
  assert.equal((await coordinator.fetch(internal('/reserve-ingest', { key: key1, size: 10 }))).status, 200);
  const day = new Date().toISOString().slice(0, 10);
  assert.equal(intakeFacts(s.state.storage.sql, day).last_saved_at, null);
  s.database.prepare("UPDATE ingest_uploads SET status='saved',created=1234").run();
  assert.equal(intakeFacts(s.state.storage.sql, day).last_saved_at, 1234);
  s.database.close();
});
