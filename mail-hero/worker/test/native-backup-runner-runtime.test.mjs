import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { ROOT } from './runtime-harness.mjs';
import { advance, harness, hash, seed } from './native-backup-runner-harness.mjs';
import { canonicalJSON } from '../src/backup.ts';
import { injectedVars } from '../../deploy/deploy-vars.mjs';

const root = ROOT;
const python = process.env.MAILHERO_TEST_PYTHON ? resolve(root, '../..', process.env.MAILHERO_TEST_PYTHON) : 'python3';
/** Ticks until the running snapshot has failed, and answers the state then. */
async function untilFailed(h) {
  for (let index = 0; index < 20; index++) {
    const state = await h.call('/test/tick');
    if (state.native.phase === 'failed') return state;
  }
  return assert.fail('the snapshot did not fail');
}

test(
  "the day's snapshot is recorded with its counts, survives an unsaved checkpoint and is taken once",
  { timeout: 120000 },
  async () => {
    const h = await harness();
    try {
      await seed(h);
      await h.call('/test/fault', 'checkpoint');
      const complete = await advance(h, (value) => value.native.phase === 'complete');
      const [slot, ...others] = await h.call('/test/slots');
      const marker = await (
        await (await h.bucket('BACKUP_STORE')).get(`verified-v2/${complete.backup_id}.json`)
      ).json();
      assert.deepEqual(others, []);
      assert.equal(new Date(slot.at).toISOString().slice(11), '04:17:00.000Z');
      assert.deepEqual(
        [slot.state, slot.tries, slot.counts],
        ['done', 1, { files: marker.object_count, bytes: marker.size_bytes }],
      );
      assert.ok(Date.parse(complete.native.next_at) > Date.now(), 'the next one is due tomorrow');
      assert.equal((await h.call('/test/tick')).backup_id, complete.backup_id);
    } finally {
      await h.close();
    }
  },
);

test(
  'a snapshot that fails twice waits for the next day, and one the owner requests then counts as its own',
  { timeout: 120000 },
  async () => {
    const h = await harness();
    try {
      await seed(h);
      const failed = [];
      for (let index = 0; index < 2; index++) {
        await advance(h, (value) => value.state === 'ready');
        await h.call('/test/expire', {});
        failed.push((await untilFailed(h)).native.backup_id);
      }
      assert.notEqual(failed[0], failed[1]);
      const waiting = await h.call('/test/tick');
      assert.deepEqual([waiting.native.phase, waiting.native.backup_id], ['failed', failed[1]], 'nothing pauses again');
      let [slot] = await h.call('/test/slots');
      assert.deepEqual([slot.state, slot.code], ['failed', 'native_backup_lease_expired']);
      await h.call('/backup/native/run', { version: 2, request_id: crypto.randomUUID() });
      const complete = await advance(h, (value) => value.native.phase === 'complete');
      assert.equal((await h.call('/test/tick')).backup_id, complete.backup_id);
      [slot] = await h.call('/test/slots');
      assert.equal(slot.state, 'done');
    } finally {
      await h.close();
    }
  },
);

test(
  'native DO Alarm snapshot: writer drain, post-cut intake, restart, whole files and finish/marker failure boundary',
  { timeout: 120000 },
  async () => {
    const h = await harness();
    try {
      const source = await seed(h, { large: true });
      const writer = await h.call('/mutation/begin', {});
      let state = await h.call('/test/tick');
      assert.equal(state.state, 'draining', 'the native driver waits for real writers, not its own Alarm running flag');
      assert.equal(state.native.phase, 'waiting');
      await h.call('/mutation/end', { id: writer.id });
      state = await advance(h, (value) => value.state === 'ready');
      assert.equal(state.executor, 'native');
      assert.equal((await h.raw('/backup/begin', { lease_seconds: 300 })).status, 410);
      assert.equal((await h.raw('/backup/cancel', { backup_id: state.backup_id })).status, 409);
      assert.equal(
        (
          await h.raw('/backup/finish', {
            backup_id: state.backup_id,
            manifest_sha256: 'a'.repeat(64),
            receipt: {},
            receipt_mac: 'b'.repeat(64),
          })
        ).status,
        409,
      );
      const postKey = `raw/${crypto.randomUUID()}.eml`,
        postBytes = Buffer.from('post-cut synthetic raw');
      const intake = await h.call('/reserve-ingest', { key: postKey, size: postBytes.length });
      const main = await h.bucket('MAIL_STORE');
      await main.put(postKey, postBytes, {
        customMetadata: { ingest_seq: String(intake.ingest_seq), raw_size: String(postBytes.length), mode: 'archive' },
      });
      await h.call('/ingest/settle', { key: postKey, saved: true });
      assert.equal(
        await h.call('/mutation/begin', {}).catch(() => null),
        null,
        'owner writes are excluded during the lease',
      );
      await h.restart();
      state = await advance(h, (value) => value.native.phase === 'commit');
      const id = state.backup_id;
      await h.call('/test/fault', 'marker');
      state = await h.call('/test/tick');
      assert.equal(state.state, 'remote_verified');
      assert.equal(state.native_marker_pending, true);
      assert.equal(state.native.phase, 'marker');
      assert.equal((await h.db.prepare('SELECT last_backup_at FROM app_settings').first()).last_backup_at, null);
      assert.equal(await (await h.bucket('BACKUP_STORE')).get(`verified-v2/${id}.json`), null);
      await h.restart({ NATIVE_BACKUP_ENABLED: 'false' });
      await h.call('/test/fault', 'completion_race');
      state = await h.call('/test/tick');
      assert.equal(
        (await h.call('/test/race')).status,
        409,
        'native ownership, independently of the auto switch, excludes a new lease before its completion checkpoint',
      );
      assert.equal(state.native.phase, 'marker');
      await h.restart();
      state = await advance(h, (value) => value.native.phase === 'complete');
      assert.equal(state.native_marker_pending, false);
      const backup = await h.bucket('BACKUP_STORE'),
        marker = await (await backup.get(`verified-v2/${id}.json`)).json();
      assert.equal(marker.proof, 'native_readback_verified');
      assert.equal(
        (await h.db.prepare('SELECT last_backup_at FROM app_settings').first()).last_backup_at,
        marker.verified_at,
      );
      const prefix = marker.key.slice(0, marker.key.lastIndexOf('/'));
      const manifestBytes = new Uint8Array(await (await backup.get(marker.key)).arrayBuffer());
      assert.equal(hash(manifestBytes), marker.sha256);
      assert.equal(marker.sha256, marker.manifest_sha256);
      const manifest = JSON.parse(Buffer.from(manifestBytes).toString('utf8'));
      assert.equal(manifest.format, 'mailhero.native-backup.v2');
      assert.equal(manifest.encrypted, false);
      assert.equal(manifest.credential_key_included, false);
      assert.ok(!manifest.files.some((file) => file.object_key === postKey));
      const copies = new Map();
      for (const file of manifest.files) {
        const bytes = Buffer.from(await (await backup.get(`${prefix}/${file.path}`)).arrayBuffer());
        assert.equal(bytes.length, file.bytes);
        assert.equal(hash(bytes), file.sha256);
        assert.equal(file.chunks, undefined);
        copies.set(file.path, bytes);
      }
      const raw = manifest.files.find((file) => file.object_key === source.rawKey);
      assert.deepEqual(copies.get(raw.path), source.raw);
      const payload = manifest.files.find((file) => file.object_key === source.payloadKey);
      assert.deepEqual(copies.get(payload.path), source.payload);
      const oldManifest = JSON.parse(copies.get('source-manifest.json'));
      assert.equal(hash(canonicalJSON(oldManifest)), manifest.source_manifest_sha256);
      assert.ok(copies.has('snapshot-deletions.json'));
      assert.ok(!copies.has('credential-key.gpg'));
      assert.ok(manifest.files.every((file) => !file.path.endsWith('.gpg')));
      assert.ok(await (await h.bucket('MAIL_STORE')).get(postKey));
      assert.equal(state.native.next_at, null, 'automatic snapshots were turned off meanwhile');
    } finally {
      await h.close();
    }
  },
);

test(
  'actual native snapshot restores through the Python bridge with frozen bytes and paused recovery',
  { timeout: 120000 },
  async () => {
    const h = await harness(),
      temporary = await mkdtemp(join(tmpdir(), 'mailhero-native-restore-'));
    try {
      const source = await seed(h);
      await h.db
        .prepare("UPDATE deliveries SET state='sending',claim_token='synthetic-claim',lease_until=? WHERE event_id=?")
        .bind(new Date(Date.now() + 60_000).toISOString(), source.eventID)
        .run();
      const state = await advance(h, (value) => value.native.phase === 'complete');
      const bucket = await h.bucket('BACKUP_STORE');
      const marker = await (await bucket.get(`verified-v2/${state.backup_id}.json`)).json();
      const prefix = marker.key.slice(0, -'manifest.json'.length),
        bundle = join(temporary, 'download'),
        entries = [];
      await mkdir(bundle, { mode: 0o700 });
      let cursor;
      do {
        const page = await bucket.list({ prefix, cursor, include: ['customMetadata'] });
        for (const object of page.objects) {
          const bytes = Buffer.from(await (await bucket.get(object.key)).arrayBuffer());
          const path = 'snapshot/' + object.key.slice(prefix.length),
            destination = join(bundle, path);
          assert.equal(hash(bytes), object.customMetadata.sha256);
          await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
          await writeFile(destination, bytes, { mode: 0o600 });
          entries.push({ key: object.key, path, bytes: bytes.length, sha256: hash(bytes) });
        }
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
      const journal = Buffer.from(canonicalJSON({ version: 1, fetched_at: new Date().toISOString(), items: [] }));
      const journalPath = join(bundle, 'latest-deletions.json');
      await writeFile(journalPath, journal, { mode: 0o600 });
      const receipt = Buffer.from(
        canonicalJSON({
          version: 2,
          format: 'mailhero.native-download.v2',
          marker,
          objects: entries.sort((a, b) => a.key.localeCompare(b.key)),
          latest_deletions: { bytes: journal.length, sha256: hash(journal) },
        }),
      );
      await writeFile(join(bundle, 'receipt.json'), receipt, { mode: 0o600 });
      const destination = join(temporary, 'restored');
      const recovered = JSON.parse(
        execFileSync(
          python,
          [
            join(root, '../deploy/backup/native_backup.py'),
            'restore',
            '--bundle',
            bundle,
            '--receipt-sha256',
            hash(receipt),
            '--latest-deletions',
            journalPath,
            '--destination',
            destination,
          ],
          { encoding: 'utf8' },
        ),
      );
      assert.equal(recovered.state, 'isolated_requires_reconciliation');
      assert.equal(recovered.native_format_version, 2);
      assert.equal(recovered.force_send_paused, true);
      assert.equal(recovered.maintenance_mode, true);
      assert.equal(recovered.activation_allowed, false);
      assert.equal(recovered.do_alarm_restored, false);
      const inventory = JSON.parse(await readFile(join(destination, 'r2-objects.json'), 'utf8')).objects;
      const raw = inventory.find((item) => item.key === source.rawKey),
        payload = inventory.find((item) => item.key === source.payloadKey);
      assert.deepEqual(await readFile(join(destination, raw.path)), source.raw);
      assert.deepEqual(await readFile(join(destination, payload.path)), source.payload);
      assert.equal(raw.customMetadata.mode, 'archive');
      assert.equal(raw.httpMetadata.contentType, 'message/rfc822');
      const restoredDB = JSON.parse(
        execFileSync(
          python,
          [
            '-c',
            `
import json, sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    print(json.dumps({
        'send_paused': db.execute('SELECT send_paused FROM app_settings').fetchone()[0],
        'endpoint_paused': db.execute('SELECT paused FROM webhook_endpoints').fetchone()[0],
        'delivery': db.execute('SELECT event_id,message_id,payload_sha256,state,last_error,claim_token,lease_until FROM deliveries').fetchone()
    }))
`,
            join(destination, 'database.sqlite'),
          ],
          { encoding: 'utf8' },
        ),
      );
      assert.deepEqual(restoredDB, {
        send_paused: 1,
        endpoint_paused: 1,
        delivery: [
          source.eventID,
          source.id,
          hash(source.payload),
          'failed',
          'restore_reconciliation_required',
          null,
          null,
        ],
      });
    } finally {
      await h.close();
      await rm(temporary, { recursive: true, force: true });
    }
  },
);

test('quota audit: bounded SQLite rows and per-Alarm calls for ordinary snapshots', { timeout: 120000 }, async (t) => {
  for (const count of process.env.MAILHERO_BACKUP_QUOTA_AUDIT === '1' ? [100, 1000] : [100]) {
    const h = await harness();
    try {
      const bucket = await h.bucket('MAIL_STORE');
      for (let index = 0; index < count; index++)
        await bucket.put(`audit/${String(index).padStart(6, '0')}`, `synthetic-${index}`);
      const started = Date.now();
      const state = await advance(h, (value) => value.native.phase === 'complete', count * 2);
      const metrics = await h.call('/test/metrics');
      const top = Object.entries(metrics.queries)
        .sort((a, b) => b[1].reads - a[1].reads)
        .slice(0, 8);
      const top_writes = Object.entries(metrics.queries)
        .sort((a, b) => b[1].writes - a[1].writes)
        .slice(0, 10);
      const { queries, ...totals } = metrics;
      assert.ok(metrics.rows_read < (count === 100 ? 8000 : 50000));
      for (const [sql, measured] of Object.entries(metrics.queries)) {
        if (/^(INSERT|UPDATE|DELETE).*\b(backup_objects|native_backup_copies|native_backup_deletions)\b/.test(sql))
          assert.equal(measured.writes, 0, sql);
      }
      assert.equal((await (await h.bucket('BACKUP_STORE')).list({ prefix: 'native-work/' })).objects.length, 0);
      assert.ok(metrics.rows_written + metrics.alarm_writes < (count === 100 ? 200 : 400));
      // Workers Free: an invocation may make 1,000 subrequests to Cloudflare services (R2 calls and D1 queries), at most
      // 50 of them D1 queries. A backup tick spends at most 400 of them, and the Alarm a few of its own.
      assert.ok(metrics.max_alarm_d1_calls <= 50);
      assert.ok(metrics.max_alarm_r2_calls + metrics.max_alarm_d1_calls <= 450);
      t.diagnostic(
        JSON.stringify({
          objects: count,
          elapsed_ms: Date.now() - started,
          phase: state.native.phase,
          ...totals,
          top,
          top_writes,
        }),
      );
      await h.call('/backup/native/run', { version: 2, request_id: crypto.randomUUID() });
      await advance(h, (value) => value.native.phase === 'complete', count * 2);
      const repeated = await h.call('/test/metrics'),
        delta = {};
      for (const key of ['rows_read', 'rows_written', 'alarm_writes', 'd1_reads', 'd1_writes', 'd1_calls', 'r2_calls'])
        delta[key] = repeated[key] - metrics[key];
      assert.ok(delta.rows_read < (count === 100 ? 8000 : 50000));
      assert.ok(delta.rows_written + delta.alarm_writes < (count === 100 ? 150 : 400));
      t.diagnostic(
        JSON.stringify({
          objects: count,
          run: 2,
          ...delta,
          max_alarm_d1_calls: repeated.max_alarm_d1_calls,
          max_alarm_r2_calls: repeated.max_alarm_r2_calls,
        }),
      );
    } finally {
      await h.close();
    }
  }
});

// Synthetic messages of four objects each (raw, parsed JSON, one stored attachment, frozen payload) with their D1 rows.
async function seedMany(h, messages) {
  const bucket = await h.bucket('MAIL_STORE'),
    now = new Date().toISOString(),
    endpoint = crypto.randomUUID(),
    revision = crypto.randomUUID();
  await h.db
    .prepare('INSERT INTO webhook_endpoints(id,label,created_at,updated_at) VALUES(?,?,?,?)')
    .bind(endpoint, 'Synthetic', now, now)
    .run();
  await h.db
    .prepare(
      `INSERT INTO endpoint_revisions(id,endpoint_id,revision,url,auth_type,credential_ciphertext,created_at)
    VALUES(?,?,1,'https://consumer.example.invalid','bearer','synthetic-never-used',?)`,
    )
    .bind(revision, endpoint, now)
    .run();
  const keys = [];
  for (let first = 0; first < messages; first += 50) {
    const statements = [];
    await Promise.all(
      Array.from({ length: Math.min(50, messages - first) }, async () => {
        const id = crypto.randomUUID(),
          eventID = crypto.randomUUID(),
          rawKey = `raw/${id}.eml`,
          parsedKey = `parsed/${id}/fixture/message.json`;
        const attachmentKey = `parsed/${id}/fixture/attachment-1`,
          payloadKey = `payload/${eventID}.json`;
        const raw = Buffer.alloc(20_000, 0x61),
          attachment = Buffer.alloc(2_000, 0x62);
        const parsed = Buffer.from(
          JSON.stringify({
            subject: 'synthetic fixture',
            text: 'never production mail',
            html: '',
            headers: [],
            attachments: [
              {
                part_id: '1',
                filename: 'fixture.txt',
                size: attachment.length,
                r2_key: attachmentKey,
                storage_status: 'stored',
              },
            ],
          }),
        );
        const payload = Buffer.from(
          canonicalJSON({
            type: 'mail.received.v1',
            event_id: eventID,
            received_at: now,
            message: {
              id,
              subject: 'synthetic fixture',
              text: 'synthetic frozen payload',
              from: [],
              to: [],
              attachments: [],
              sent_at: null,
              rfc_message_id: null,
            },
          }),
        );
        await Promise.all([
          bucket.put(rawKey, raw, { customMetadata: { raw_size: String(raw.length), mode: 'archive' } }),
          bucket.put(parsedKey, parsed),
          bucket.put(attachmentKey, attachment),
          bucket.put(payloadKey, payload),
        ]);
        keys.push(rawKey, parsedKey, attachmentKey, payloadKey);
        statements.push(
          h.db
            .prepare(
              `INSERT INTO messages(id,received_at,last_received_at,envelope_from,envelope_recipient,raw_key,raw_sha256,size_bytes,receive_mode,
        parse_state,parsed_key,parsed_size_bytes,content_bytes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            )
            .bind(
              id,
              now,
              now,
              'synthetic@example.invalid',
              'inbox@example.invalid',
              rawKey,
              hash(raw),
              raw.length,
              'archive',
              'ready',
              parsedKey,
              parsed.length,
              raw.length + parsed.length + attachment.length,
            ),
          h.db
            .prepare(
              `INSERT INTO deliveries(event_id,message_id,endpoint_revision_id,generation,payload_key,payload_sha256,payload_size_bytes,state,next_attempt_at,created_at)
          VALUES(?,?,?,1,?,?,?,'pending',?,?)`,
            )
            .bind(eventID, id, revision, payloadKey, hash(payload), payload.length, now, now),
        );
      }),
    );
    // Each message row before its delivery row: the delivery references it.
    await h.db.batch(statements.filter((_, index) => index % 2 === 0));
    await h.db.batch(statements.filter((_, index) => index % 2 === 1));
  }
  return keys;
}

test(
  'a transient failure inside a copy group resumes the same snapshot without skipping an object',
  { timeout: 90000 },
  async () => {
    const h = await harness();
    try {
      const bucket = await h.bucket('MAIL_STORE'),
        keys = Array.from({ length: 12 }, (_, index) => `group/${String(index).padStart(2, '0')}`);
      for (const key of keys) await bucket.put(key, `synthetic-${key}`);
      // The first group is group/00 to group/05; group/03's source read fails once, its neighbours copy.
      await h.call('/test/fault', 'source:group/03');
      const failed = await advance(h, (value) => value.native.error === 'native_backup_stage_retry');
      assert.equal(failed.native.phase, 'copy');
      let backup = await h.bucket('BACKUP_STORE');
      const copied = async (key) =>
        (await backup.list({ prefix: `snapshots-v2/` })).objects.some((object) =>
          object.key.endsWith(`/objects/${hash(Buffer.from(key))}.bin`),
        );
      assert.equal(await copied('group/05'), true);
      assert.equal(await copied('group/03'), false);
      await h.restart();
      backup = await h.bucket('BACKUP_STORE');
      const complete = await advance(h, (value) => value.native.phase === 'complete');
      assert.equal(complete.backup_id, failed.backup_id);
      const marker = await (await backup.get(`verified-v2/${complete.backup_id}.json`)).json(),
        manifest = await (await backup.get(marker.key)).json();
      assert.deepEqual(
        manifest.files
          .filter((file) => file.kind === 'object')
          .map((file) => file.object_key)
          .sort(),
        keys,
      );
    } finally {
      await h.close();
    }
  },
);

test(
  'a partial journal page resumes without duplicate deletion records or leftover work files',
  { timeout: 90000 },
  async () => {
    const h = await harness();
    try {
      await seed(h);
      const bucket = await h.bucket('BACKUP_STORE'),
        ids = [crypto.randomUUID(), crypto.randomUUID()].sort();
      for (const id of ids)
        await bucket.put(
          `deletion-journal/${id}/raw.json`,
          JSON.stringify({ id, scope: 'raw', deleted_at: new Date().toISOString() }),
        );
      await h.call('/test/fault', `journal:deletion-journal/${ids[1]}/raw.json`);
      const interrupted = await advance(h, (value) => value.native.error === 'native_backup_stage_retry');
      assert.equal(interrupted.native.phase, 'journal');
      await h.restart();
      const complete = await advance(h, (value) => value.native.phase === 'complete');
      assert.equal(complete.backup_id, interrupted.backup_id);
      const saved = await (await h.bucket('BACKUP_STORE')).get(`verified-v2/${complete.backup_id}.json`);
      const marker = await saved.json(),
        prefix = marker.key.slice(0, -'manifest.json'.length);
      const deletions = await (await (await h.bucket('BACKUP_STORE')).get(`${prefix}snapshot-deletions.json`)).json();
      assert.deepEqual(deletions.items.map((item) => item.id).sort(), ids);
      assert.equal((await (await h.bucket('BACKUP_STORE')).list({ prefix: 'native-work/' })).objects.length, 0);
      assert.equal((await (await h.bucket('BACKUP_STORE')).list({ prefix: 'deletion-journal/' })).objects.length, 2);
    } finally {
      await h.close();
    }
  },
);

/** The deletion entries stored under a prefix of BACKUP_STORE: one a journal object, many an archive object. */
async function deletionsUnder(h, prefix) {
  const bucket = await h.bucket('BACKUP_STORE'),
    ids = [];
  for (const { key } of (await bucket.list({ prefix })).objects) {
    const value = await (await bucket.get(key)).json();
    ids.push(...(value.items ?? [value]).map((item) => item.id));
  }
  return ids.sort();
}

test(
  'deletions older than 60 days leave the journal for the archive once a snapshot holds them',
  { timeout: 90000 },
  async () => {
    const h = await harness();
    try {
      await seed(h);
      const bucket = await h.bucket('BACKUP_STORE'),
        day = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
      const put = async (deleted_at, options) => {
        const id = crypto.randomUUID();
        await bucket.put(
          `deletion-journal/${id}/content.json`,
          JSON.stringify({ id, scope: 'content', deleted_at }),
          options,
        );
        return id;
      };
      const old = [],
        recent = [];
      for (let i = 0; i < 25; i++) old.push(await put(day(62 + i)));
      for (let i = 0; i < 3; i++) old.push(await put(day(70), { customMetadata: { deleted_at: day(70) } }));
      for (const days of [0, 30, 58]) recent.push(await put(day(days), { customMetadata: { deleted_at: day(days) } }));
      old.sort();
      recent.sort();
      const held = async (state) => {
        const { key } = await (await bucket.get(`verified-v2/${state.backup_id}.json`)).json();
        const file = await bucket.get(key.slice(0, -'manifest.json'.length) + 'snapshot-deletions.json');
        return (await file.json()).items.map((item) => item.id).sort();
      };
      // A failed move leaves the journal as it was, and the snapshot still completes.
      await h.call('/test/fault', 'archive');
      const first = await advance(h, (value) => value.native.phase === 'complete');
      assert.deepEqual(await held(first), [...old, ...recent].sort());
      assert.deepEqual(await deletionsUnder(h, 'deletion-journal/'), [...old, ...recent].sort());
      assert.deepEqual(await deletionsUnder(h, 'deletion-archive/'), []);
      await h.call('/backup/native/run', { version: 2, request_id: crypto.randomUUID() });
      const second = await advance(h, (value) => value.native.phase === 'complete');
      assert.notEqual(second.backup_id, first.backup_id);
      assert.deepEqual(await held(second), [...old, ...recent].sort());
      assert.deepEqual(await deletionsUnder(h, 'deletion-journal/'), recent);
      assert.deepEqual(await deletionsUnder(h, 'deletion-archive/'), old, 'no entry is dropped');
      await h.call('/backup/native/run', { version: 2, request_id: crypto.randomUUID() });
      const third = await advance(h, (value) => value.native.phase === 'complete');
      assert.deepEqual(await held(third), recent, 'a later snapshot is no longer than the last 60 days');
      assert.deepEqual(await deletionsUnder(h, 'deletion-archive/'), old);
      assert.equal((await bucket.list({ prefix: 'native-work/' })).objects.length, 0);
    } finally {
      await h.close();
    }
  },
);

test(
  'a 1,000-object snapshot takes few Alarm ticks: 2,500 objects stay well inside the 30-minute lease',
  { timeout: 300000 },
  async (t) => {
    const h = await harness();
    try {
      const keys = await seedMany(h, 250);
      // A new DO first counts the existing objects, a page an Alarm; production's did so long ago.
      for (let page = 0; page < 100 && !(await h.raw('/capacity/status')).ok; page++);
      // Ticks counted by the phase each started in.
      const ticks = {};
      let phase = 'begin',
        state,
        total = 0;
      for (; total < 2000 && phase !== 'complete'; total++) {
        state = await h.call('/test/tick');
        ticks[phase] = (ticks[phase] ?? 0) + 1;
        phase = state.native.phase;
        assert.ok(!['cleanup', 'failed'].includes(phase), JSON.stringify(state));
      }
      const metrics = await h.call('/test/metrics');
      t.diagnostic(
        JSON.stringify({
          objects: keys.length,
          ticks: total,
          by_phase: ticks,
          max_alarm_r2_calls: metrics.max_alarm_r2_calls,
          max_alarm_d1_calls: metrics.max_alarm_d1_calls,
        }),
      );
      assert.equal(phase, 'complete');
      const bucket = await h.bucket('BACKUP_STORE'),
        marker = await (await bucket.get(`verified-v2/${state.backup_id}.json`)).json();
      const manifest = await (await bucket.get(marker.key)).json();
      assert.deepEqual(
        manifest.files
          .filter((file) => file.kind === 'object')
          .map((file) => file.object_key)
          .sort(),
        keys.sort(),
      );
      // A tick copies about 100 objects (its 400 subrequests). Eight steps a tick took 125 to copy these, and a page a
      // tick ten more for the object list and as many for the checks.
      assert.ok(total <= 24, `${total} ticks`);
      assert.ok(ticks.copy <= 12, `${ticks.copy} copy ticks`);
      // A tick works at most 10 s, and the next Alarm follows about a second later: even at that pace a snapshot of
      // 2,500 objects ends within half of its 30-minute lease.
      assert.ok(total * 2.5 * 12_000 <= 15 * 60_000);
      assert.ok(metrics.max_alarm_d1_calls <= 50);
      assert.ok(metrics.max_alarm_r2_calls + metrics.max_alarm_d1_calls <= 450);
    } finally {
      await h.close();
    }
  },
);

test(
  'deploy wrapper flags drive the actual DO and manual native requests remain idempotent after completion',
  { timeout: 90000 },
  async () => {
    const vars = injectedVars({
      MAIL_HERO_FORCE_SEND_PAUSED: 'true',
      MAIL_HERO_MAINTENANCE_MODE: 'false',
      MAIL_HERO_NATIVE_BACKUP_ENABLED: 'false',
      GITHUB_SHA: 'a'.repeat(40),
    });
    const h = await harness(vars);
    try {
      await seed(h);
      assert.equal((await h.call('/backup/native/status')).enabled, false);
      const requestID = crypto.randomUUID();
      const accepted = await h.call('/backup/native/run', { version: 2, request_id: requestID });
      assert.equal(accepted.duplicate, false);
      assert.equal(
        (await h.raw('/backup/begin', { lease_seconds: 300 })).status,
        409,
        'manual native ownership also holds when automatic scheduling is disabled',
      );
      assert.equal((await h.call('/backup/native/run', { version: 2, request_id: requestID })).duplicate, true);
      const complete = await advance(h, (value) => value.native.phase === 'complete');
      const replay = await h.call('/backup/native/run', { version: 2, request_id: requestID });
      assert.equal(replay.duplicate, true);
      assert.equal(replay.backup_id, complete.backup_id);
      assert.equal(replay.phase, 'complete');
    } finally {
      await h.close();
    }
  },
);

test('25 MiB source is hashed completely and copied as one streamed ordinary object', { timeout: 120000 }, async () => {
  const h = await harness();
  try {
    const seeded = await seed(h, { rawSize: 25 * 1024 * 1024 });
    const result = await advance(h, (value) => value.native.phase === 'complete', 150);
    const bucket = await h.bucket('BACKUP_STORE'),
      marker = await (await bucket.get(`verified-v2/${result.backup_id}.json`)).json();
    const manifest = await (await bucket.get(marker.key)).json(),
      source = manifest.files.find((file) => file.object_key === seeded.rawKey);
    assert.equal(source.bytes, seeded.raw.length);
    assert.equal(source.sha256, hash(seeded.raw));
    assert.equal(source.chunks, undefined);
    const prefix = marker.key.slice(0, marker.key.lastIndexOf('/'));
    const copied = Buffer.from(await (await bucket.get(`${prefix}/${source.path}`)).arrayBuffer());
    assert.deepEqual(copied, seeded.raw);
  } finally {
    await h.close();
  }
});

test(
  'native readback failure cancels the lease without a success marker or fresh timestamp',
  { timeout: 90000 },
  async () => {
    for (const fault of ['readback', 'corrupt_readback']) {
      const h = await harness();
      try {
        await seed(h);
        await h.call('/test/fault', fault);
        const state = await advance(h, (value) => value.native.phase === 'cleanup');
        assert.equal(state.native.phase, 'cleanup');
        assert.equal(state.paused, false);
        assert.equal(state.native.error, 'native_backup_readback_failed');
        assert.equal((await h.db.prepare('SELECT last_backup_at FROM app_settings').first()).last_backup_at, null);
        assert.equal((await (await h.bucket('BACKUP_STORE')).list({ prefix: 'verified-v2/' })).objects.length, 0);
      } finally {
        await h.close();
      }
    }
  },
);

test(
  'a delivery that never stored a payload does not stop the snapshot once the owner cancels it',
  { timeout: 120000 },
  async () => {
    const h = await harness();
    try {
      const mail = await seed(h);
      await (await h.bucket('MAIL_STORE')).delete(mail.payloadKey);
      const record = (state, error) =>
        h.db
          .prepare(
            'UPDATE deliveries SET state=?,last_error=?,payload_key=NULL,payload_size_bytes=0,payload_sha256=? WHERE event_id=?',
          )
          .bind(state, error, hash(''), mail.eventID)
          .run();
      const snapshot = async () => {
        await h.call('/backup/native/run', { version: 2, request_id: crypto.randomUUID() });
        for (;;) {
          const { native } = await h.call('/test/tick');
          if (['complete', 'failed'].includes(native.phase)) return [native.phase, native.error];
        }
      };
      await record('failed', 'message_needs_review');
      assert.deepEqual(await snapshot(), ['complete', null]);
      await record('cancelled', 'cancelled_by_owner');
      assert.deepEqual(await snapshot(), ['complete', null]);
      await record('cancelled', 'state_changed');
      assert.deepEqual(await snapshot(), ['failed', 'native_backup_payload_reference_missing']);
    } finally {
      await h.close();
    }
  },
);

test('native snapshot rejects missing live attachments and an expired lease', { timeout: 120000 }, async () => {
  const h = await harness();
  try {
    await seed(h, { missingAttachment: true });
    let state;
    for (let index = 0; index < 100; index++) {
      state = await h.call('/test/tick');
      if (state.native.phase === 'cleanup') break;
    }
    assert.equal(state.native.error, 'native_backup_attachment_reference_missing');
    assert.equal((await h.db.prepare('SELECT last_backup_at FROM app_settings').first()).last_backup_at, null);
    const stopped = await advance(h, (value) => value.native.phase === 'failed');
    assert.equal(stopped.native.manual_required, true);
    assert.equal(stopped.native.next_at, null);
    for (let index = 0; index < 3; index++) {
      const retry = await h.call('/test/tick');
      assert.equal(retry.native.phase, 'failed');
      assert.equal(retry.native.backup_id, stopped.backup_id);
    }
    assert.equal(
      (await (await h.bucket('BACKUP_STORE')).list({ prefix: 'snapshots-v2/' })).objects.length,
      0,
      'a permanent reference failure must not keep paying to re-copy the full snapshot',
    );
    assert.equal((await h.call('/backup/native/run', { version: 2, request_id: crypto.randomUUID() })).phase, 'begin');
  } finally {
    await h.close();
  }
  const expired = await harness();
  try {
    await seed(expired);
    await advance(expired, (value) => value.state === 'ready');
    await expired.call('/test/expire', {});
    const state = await expired.call('/test/tick');
    assert.equal(state.native.phase, 'cleanup');
    assert.equal((await expired.db.prepare('SELECT last_backup_at FROM app_settings').first()).last_backup_at, null);
  } finally {
    await expired.close();
  }
});

test(
  'a transient policy-read failure resumes the same already-created lease instead of stranding the freeze',
  { timeout: 90000 },
  async () => {
    const h = await harness();
    try {
      await seed(h);
      await h.call('/test/fault', 'policy_read');
      const failed = await h.call('/test/tick');
      assert.equal(failed.native.phase, 'waiting');
      assert.equal(failed.native.error, 'native_backup_stage_retry');
      assert.equal(failed.native.backup_id, failed.backup_id);
      const completed = await advance(h, (value) => value.native.phase === 'complete');
      assert.equal(completed.backup_id, failed.backup_id);
    } finally {
      await h.close();
    }
  },
);

test(
  'a process death after lease creation but before the caller ID checkpoint adopts the existing snapshot cut',
  { timeout: 90000 },
  async () => {
    const h = await harness();
    try {
      await seed(h);
      const ready = await advance(h, (value) => value.state === 'ready');
      assert.equal(ready.native.phase, 'export');
      await h.call('/test/lose-begin-checkpoint', {});
      await h.restart();
      const complete = await advance(h, (value) => value.native.phase === 'complete');
      assert.equal(complete.backup_id, ready.backup_id);
      assert.equal(complete.cut_seq, ready.cut_seq);
      assert.equal(complete.cut_at, ready.cut_at);
    } finally {
      await h.close();
    }
  },
);

test(
  'the platform Alarm finishes a native backup and arms the next day without repeated triggering requests',
  { timeout: 60000 },
  async () => {
    const h = await harness({}, { platformAlarms: true });
    try {
      await seed(h);
      await h.call('/wake', {});
      const deadline = Date.now() + 45_000;
      let state;
      do {
        state = await h.call('/backup/native/status');
        // The next day is armed just after the snapshot reads complete.
        if (state.phase === 'complete' && Date.parse(state.next_at) > Date.now()) break;
        assert.ok(!['failed', 'cleanup'].includes(state.phase), JSON.stringify(state));
        await new Promise((resolve) => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      assert.equal(state.phase, 'complete', JSON.stringify(state));
      assert.ok(Date.parse(state.next_at) > Date.now());
      assert.ok((await h.db.prepare('SELECT last_backup_at FROM app_settings').first()).last_backup_at);
    } finally {
      await h.close();
    }
  },
);

// ops.catalog.v1 backup_now through the coordinator's ledger routes (ops-catalog.ts), driven tick by tick like the
// tests above. Automatic backups are on (the operation is refused otherwise), and each test starts backup_now before
// its first tick, so the snapshot it runs is the operation's own.
const backupNow = (runID = 'op-2026-11-28-3f9c1a2b') => ({
  run_id: runID,
  op: 'backup_now',
  target: null,
  until: null,
  reason: 'backup_stale',
  via: 'agent',
});

test(
  'backup_now: a manual snapshot reads queued, running and succeeded with its counters, and is kept apart from the rotation',
  { timeout: 120000 },
  async () => {
    const h = await harness();
    try {
      await seed(h);
      const queued = await h.call('/ops/runs', backupNow());
      assert.equal(queued.state, 'queued');
      assert.deepEqual(await h.call(`/ops/run?run_id=${queued.run_id}`), queued);
      await h.call('/test/tick');
      assert.equal((await h.call(`/ops/run?run_id=${queued.run_id}`)).state, 'running', 'the snapshot holds its lease');
      const complete = await advance(h, (value) => value.native.phase === 'complete');
      const done = await h.call(`/ops/run?run_id=${queued.run_id}`);
      const bucket = await h.bucket('BACKUP_STORE'),
        index = await bucket.get(`verified-v2/${complete.backup_id}.json`),
        marker = await index.json();
      assert.deepEqual(done, {
        ...queued,
        state: 'succeeded',
        finished_at: done.finished_at,
        counters: { files: marker.object_count, bytes: marker.size_bytes },
      });
      assert.ok(Date.parse(done.finished_at) >= Date.parse(done.started_at));
      assert.equal(index.customMetadata.trigger, 'manual', 'the rotation keeps it apart from the scheduled snapshots');
      assert.equal(marker.trigger, undefined, 'the marker and manifest formats are unchanged');
      assert.ok(
        (await h.db.prepare('SELECT last_backup_at FROM app_settings').first()).last_backup_at,
        'a complete backup like any other',
      );
      assert.deepEqual(await h.call('/ops/runs', backupNow()), done, 'the same run after its end');
      assert.equal((await h.call('/ops/runs', backupNow('op-2026-11-28-00000002'))).code, 'daily_cap');
      assert.equal((await h.call('/backup/native/status')).phase, 'complete', 'a refused run starts nothing');
      const next = await h.call('/test/tick');
      assert.notEqual(next.native.phase, 'complete', "it does not take the place of the day's scheduled snapshot");
    } finally {
      await h.close();
    }
  },
);

test(
  "backup_now: a structural failure reads failed with its code; the runner's stop then refuses manual_required and stays",
  { timeout: 120000 },
  async () => {
    const h = await harness();
    try {
      await seed(h, { missingAttachment: true });
      const queued = await h.call('/ops/runs', backupNow());
      let state;
      for (let index = 0; index < 100; index++) {
        state = await h.call('/test/tick');
        if (state.native.phase === 'failed') break;
      }
      assert.equal(state.native.manual_required, true);
      const failed = await h.call(`/ops/run?run_id=${queued.run_id}`);
      assert.deepEqual(
        [failed.state, failed.code, failed.counters],
        ['failed', 'native_backup_attachment_reference_missing', {}],
      );
      assert.ok(failed.finished_at);
      const refused = await h.call('/ops/runs', backupNow('op-2026-11-29-00000003'));
      assert.deepEqual([refused.state, refused.code], ['refused', 'manual_required']);
      const status = await h.call('/backup/native/status');
      assert.deepEqual(
        [status.phase, status.manual_required, status.error],
        ['failed', true, 'native_backup_attachment_reference_missing'],
        'only the owner clears the stop',
      );
    } finally {
      await h.close();
    }
  },
);

test(
  'backup_now: a snapshot that loses its lease reads failed and leaves the daily schedule where it was',
  { timeout: 120000 },
  async () => {
    const h = await harness();
    try {
      await seed(h);
      const queued = await h.call('/ops/runs', backupNow());
      await advance(h, (value) => value.state === 'ready');
      await h.call('/test/expire', {});
      const state = await untilFailed(h);
      assert.equal(state.native.manual_required, false);
      assert.ok(Date.parse(state.native.next_at) <= Date.now(), 'the scheduled snapshot is due as before');
      const failed = await h.call(`/ops/run?run_id=${queued.run_id}`);
      assert.deepEqual([failed.state, failed.code], ['failed', 'native_backup_lease_expired']);
    } finally {
      await h.close();
    }
  },
);
