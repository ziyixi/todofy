// The newest snapshot's second copy (src/second-copy.ts) in workerd: the real coordinator, D1, both R2 buckets
// and a fake Storage BackupObjects (@ziyixi/backup-copy/testing) behind a real service binding with these props.
// The first copy lists the empty namespace once and creates every object file under objects/, then the snapshot's
// files, its manifest last; the next copies create only the new object files, by the last copy's manifest or, once
// that is gone from BACKUP_STORE, by one listing; nothing is copied while a snapshot runs, an Alarm with a due job runs
// the job and the next one the copy step, and a copy step makes no D1 query. The copied namespace restores through the
// Python restore tool. Synthetic mail only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { FAKE_BACKUP_OBJECTS_SCRIPT } from '@ziyixi/backup-copy/testing';
import { ROOT, buildWorker, createMiniflare, migrateD1 } from './runtime-harness.mjs';
import { canonicalJSON } from '../src/backup.ts';
import { fileKey } from '../src/native-backup-format.ts';

const python = process.env.MAILHERO_TEST_PYTHON ? resolve(ROOT, '../..', process.env.MAILHERO_TEST_PYTHON) : 'python3';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const PROPS = { app: 'mail-hero', namespace: 'mail-hero-copies' };

// The test object records each setAlarm without arming it, and only /test/tick runs the Alarm: it brings a running
// snapshot's and the copy job's next step to now first, so each call is one Alarm invocation.
async function harness({ copies = true } = {}) {
  const temporary = await mkdtemp(join(tmpdir(), 'mailhero-second-copy-'));
  const script = await buildWorker({
    sourcefile: 'second-copy-test.ts',
    contents: `
    import { MailCoordinator } from './src/coordinator';
    export class TestCoordinator extends MailCoordinator {
      constructor(state,env) {
        const metrics={d1_calls:0};
        const alarm={at:null};
        const storage=state.storage,alarmed=new Proxy(storage,{get(target,name){
          if(name==='setAlarm')return async(time)=>{alarm.at=Number(time)};
          if(name==='getAlarm')return async()=>alarm.at;
          if(name==='deleteAlarm')return async()=>{alarm.at=null};
          const value=Reflect.get(target,name,target);return typeof value==='function'?value.bind(target):value;
        }});
        // The base class takes the platform's own state only, so the tracked storage is put on it.
        Object.defineProperty(state,'storage',{value:alarmed});
        const statement=(query)=>new Proxy(query,{get(target,method){
          if(method==='bind')return(...args)=>statement(target.bind(...args));
          if(['all','run','first','raw'].includes(method))return(...args)=>{metrics.d1_calls++;return target[method](...args)};
          const value=target[method];return typeof value==='function'?value.bind(target):value;
        }});
        const database=new Proxy(env.DB,{get(target,name){
          if(name==='prepare')return(sql)=>statement(target.prepare(sql));
          if(name==='batch')return(statements)=>{metrics.d1_calls++;return target.batch(statements)};
          const value=target[name];return typeof value==='function'?value.bind(target):value;
        }});
        super(state,{...env,DB:database});this.testState={storage};this.metrics=metrics;
      }
      async fetch(request) {
        const path=new URL(request.url).pathname;
        if(path==='/test/tick') {
          const row=this.testState.storage.sql.exec('SELECT value FROM native_backup_control WHERE id=1').toArray()[0];
          if(row) {const run=JSON.parse(row.value);if(!['idle','complete','failed'].includes(run.phase)){run.next_at=Date.now();this.testState.storage.sql.exec('UPDATE native_backup_control SET value=? WHERE id=1',JSON.stringify(run));}}
          const copy=this.testState.storage.kv.get('second_copy');
          if(copy?.job){copy.job.next_at=Date.now();this.testState.storage.kv.put('second_copy',copy);}
          const d1=this.metrics.d1_calls;await this.alarm();
          const native=JSON.parse(this.testState.storage.sql.exec('SELECT value FROM native_backup_control WHERE id=1').one().value);
          return Response.json({phase:native.phase,d1_calls:this.metrics.d1_calls-d1,copy:this.testState.storage.kv.get('second_copy') ?? null,
            newest:this.testState.storage.kv.get('second_copy_newest') ?? null});
        }
        return super.fetch(request);
      }
    }
    export default {fetch(request,env) {return env.COORDINATOR.get(env.COORDINATOR.idFromName('inbox-v1')).fetch(request)}};
  `,
  });
  const main = {
    name: 'mail-hero-second-copy-test',
    script,
    d1Databases: { DB: 'second-copy-db' },
    r2Buckets: ['MAIL_STORE', 'BACKUP_STORE'],
    durableObjects: { COORDINATOR: { className: 'TestCoordinator', useSQLite: true } },
    bindings: {
      RECEIVE_ADDRESS: 'inbox@example.invalid',
      ACCESS_OWNER: 'owner@example.invalid',
      ACCESS_ISSUER: 'https://example.cloudflareaccess.com',
      ACCESS_AUDIENCE: 'synthetic',
      CREDENTIAL_KEY: 'a'.repeat(64),
      WEBHOOK_ALLOWED_HOSTS: 'consumer.example.invalid',
      FORCE_SEND_PAUSED: 'true',
      NATIVE_BACKUP_ENABLED: 'false',
    },
    ...(copies
      ? { serviceBindings: { BACKUP_COPIES: { name: 'storage', entrypoint: 'BackupObjects', props: PROPS } } }
      : {}),
    outboundService() {
      throw new Error('the second copy must not contact any external service');
    },
  };
  const mf = createMiniflare({
    d1Persist: join(temporary, 'd1'),
    r2Persist: join(temporary, 'r2'),
    durableObjectsPersist: join(temporary, 'do'),
    workers: [
      main,
      ...(copies ? [{ name: 'storage', compatibilityDate: '2026-12-16', script: FAKE_BACKUP_OBJECTS_SCRIPT }] : []),
    ],
  });
  await mf.ready;
  const db = await migrateD1(await mf.getD1Database('DB'));
  async function call(path, body) {
    const response = await mf.dispatchFetch(`http://localhost${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.ok(response.ok, `synthetic route ${path}: ${response.status} ${await response.clone().text()}`);
    return response.status === 204 ? null : response.json();
  }
  async function storage(path) {
    const worker = await mf.getWorker('storage');
    return worker.fetch(`http://storage.internal${path}`);
  }
  return {
    call,
    db,
    storage,
    bucket: (name) => mf.getR2Bucket(name),
    async close() {
      await mf.dispose();
      await rm(temporary, { recursive: true, force: true });
    },
  };
}

/** One synthetic message: raw, parsed body, a stored attachment and a frozen payload, indexed in D1. */
async function seed(h) {
  const bucket = await h.bucket('MAIL_STORE'),
    id = randomUUID(),
    now = new Date().toISOString();
  const rawKey = `raw/${id}.eml`,
    parsedKey = `parsed/${id}/fixture/message.json`,
    attachmentKey = `parsed/${id}/fixture/attachment-1`;
  const raw = Buffer.from(`synthetic raw ${id}`),
    attachment = Buffer.from(`synthetic attachment ${id}`);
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
  await bucket.put(rawKey, raw, {
    customMetadata: { raw_size: String(raw.length), mode: 'archive' },
    httpMetadata: { contentType: 'message/rfc822' },
  });
  await bucket.put(parsedKey, parsed, { httpMetadata: { contentType: 'application/json' } });
  await bucket.put(attachmentKey, attachment);
  await h.db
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
    )
    .run();
  const endpoint = randomUUID(),
    revision = randomUUID(),
    eventID = randomUUID(),
    payloadKey = `payload/${eventID}.json`;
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
  await bucket.put(payloadKey, payload);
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
  await h.db
    .prepare(
      `INSERT INTO deliveries(event_id,message_id,endpoint_revision_id,generation,payload_key,payload_sha256,payload_size_bytes,state,next_attempt_at,created_at)
    VALUES(?,?,?,1,?,?,?,'delivered',?,?)`,
    )
    .bind(eventID, id, revision, payloadKey, hash(payload), payload.length, now, now)
    .run();
  return [rawKey, parsedKey, attachmentKey, payloadKey];
}

/** Runs a snapshot to completion, checking that no copy call is made while it runs; answers its manifest. */
async function snapshot(h) {
  await h.call('/backup/native/run', { version: 2, request_id: randomUUID() });
  const before = (await state(h)).calls.length;
  for (let index = 0; index < 100; index++) {
    const tick = await h.call('/test/tick');
    if (tick.phase === 'complete') {
      assert.equal((await state(h)).calls.length, before, 'no copy call while a snapshot runs');
      assert.ok(
        tick.newest.prefix.includes((await h.call('/backup/native/status')).backup_id),
        'the newest is the snapshot that completed',
      );
      const manifest = await (await h.bucket('BACKUP_STORE')).get(tick.newest.prefix + 'manifest.json');
      const bytes = new Uint8Array(await manifest.arrayBuffer());
      return { prefix: tick.newest.prefix, bytes, manifest: JSON.parse(Buffer.from(bytes).toString('utf8')) };
    }
    assert.notEqual(tick.phase, 'failed', JSON.stringify(tick));
  }
  assert.fail('the snapshot did not complete');
}

/** Ticks until the copy of `prefix` completed; answers the calls it made. Each tick that took a step made no D1 query. */
async function copy(h, prefix) {
  const before = (await state(h)).calls.length;
  for (let index = 0; index < 200; index++) {
    const tick = await h.call('/test/tick');
    assert.equal(tick.d1_calls, 0, 'a copy step makes no D1 query');
    assert.equal(tick.copy?.failed ?? null, null, JSON.stringify(tick.copy));
    if (tick.copy?.copied?.prefix === prefix && !tick.copy.job) return (await state(h)).calls.slice(before);
  }
  assert.fail('the copy did not complete');
}

async function state(h) {
  return (await h.storage('/state')).json();
}

const objectFiles = (files) => files.filter((file) => file.kind === 'object');
const otherKeys = (snap) =>
  snap.manifest.files.filter((file) => file.kind !== 'object').map((file) => snap.prefix + file.path);
const keysOf = (calls, method) => calls.filter((call) => call.method === method).map((call) => call.key);

/** The retention keeps one snapshot a UTC day, and the snapshots of a test have to share one: a test that starts in the
 * day's last minute waits for the next day. */
async function clearOfMidnight() {
  const left = 86_400_000 - (Date.now() % 86_400_000);
  if (left < 60_000) await delay(left);
}

test(
  'second copy: object files once under objects/, then the snapshot and its manifest; only new ones later; restorable',
  { timeout: 240000 },
  async () => {
    await clearOfMidnight();
    const h = await harness(),
      temporary = await mkdtemp(join(tmpdir(), 'mailhero-second-copy-restore-'));
    try {
      const first = await seed(h);
      const one = await snapshot(h);
      // The tick after it starts the copy's job, which calls nothing; a snapshot started then holds it: none of its ticks
      // makes a copy call (snapshot checks). It completes the same UTC day, so the retention removes the first, and the
      // job is left for the newer snapshot without a failure.
      const started = await h.call('/test/tick');
      assert.equal(started.copy.job.prefix, one.prefix);
      assert.deepEqual((await state(h)).calls, []);
      const two = await snapshot(h);
      assert.equal(await (await h.bucket('BACKUP_STORE')).head(one.prefix + 'manifest.json'), null);
      // A job due while the copy's step is due too (a deliver job for the synthetic event, delivered already): that Alarm
      // runs the job, a D1 read that finds nothing to send, and makes no copy call; the next one takes the copy's step,
      // which leaves the first snapshot's job for the second.
      const eventID = first[3].slice('payload/'.length, -'.json'.length);
      await h.call('/enqueue', { type: 'deliver', eventID });
      assert.equal((await h.call('/status')).pending, 1);
      const business = await h.call('/test/tick');
      assert.ok(business.d1_calls > 0, 'the due job ran');
      assert.equal((await h.call('/status')).pending, 0);
      assert.deepEqual((await state(h)).calls, [], 'no copy call in an Alarm with a due job');
      assert.deepEqual([business.copy.job.prefix, business.copy.job.steps], [one.prefix, 0]);
      const step = await h.call('/test/tick');
      assert.equal(step.d1_calls, 0, 'a copy step makes no D1 query');
      assert.deepEqual([step.copy.job.prefix, step.copy.job.steps], [two.prefix, 0]);
      const calls = await copy(h, two.prefix);
      // The empty namespace is listed once; object files first, under objects/, then the snapshot's files, the manifest last.
      assert.deepEqual(keysOf(calls, 'list'), ['objects/']);
      assert.deepEqual(keysOf(calls, 'stat'), []);
      const created = keysOf(calls, 'create');
      assert.equal(objectFiles(two.manifest.files).length, first.length);
      assert.deepEqual(
        created.slice(0, first.length).sort(),
        objectFiles(two.manifest.files)
          .map((file) => file.path)
          .sort(),
      );
      assert.deepEqual(created.slice(first.length), [...otherKeys(two), two.prefix + 'manifest.json']);
      let fake = await state(h);
      assert.ok(
        fake.calls.every((call) => JSON.stringify(call.props) === JSON.stringify(PROPS)),
        "every call carries the binding's props",
      );
      const backup = await h.bucket('BACKUP_STORE');
      for (const file of two.manifest.files) {
        const key = file.kind === 'object' ? file.path : two.prefix + file.path;
        const copied = Buffer.from(await (await h.storage(`/object?key=${encodeURIComponent(key)}`)).arrayBuffer());
        assert.equal(hash(copied), file.sha256, key);
        assert.deepEqual(copied, Buffer.from(await (await backup.get(fileKey(two.prefix, file))).arrayBuffer()));
      }
      const status = await h.call('/ops/status');
      assert.equal(status.second_copy.status, 'ok');
      assert.equal(status.second_copy.code, null);

      // A new message and snapshot. The retention keeps one snapshot a UTC day, and here every one has the same day:
      // the last copy's manifest is put back, as yesterday's would still be there. Only the four new object files are
      // created, by that manifest: no listing, and no metadata read but the job's check of the last complete copy (its
      // manifest and at most three files it names, all there).
      const second = await seed(h);
      const three = await snapshot(h);
      await backup.put(two.prefix + 'manifest.json', two.bytes);
      const later = await copy(h, three.prefix);
      assert.deepEqual(keysOf(later, 'list'), []);
      assert.equal(keysOf(later, 'stat')[0], two.prefix + 'manifest.json');
      assert.ok(keysOf(later, 'stat').length <= 4, 'the check reads at most four files');
      const newPaths = objectFiles(three.manifest.files)
        .filter((file) => second.includes(file.object_key))
        .map((file) => file.path);
      assert.equal(newPaths.length, second.length);
      assert.deepEqual(
        keysOf(later, 'create').sort(),
        [...newPaths, ...otherKeys(three), three.prefix + 'manifest.json'].sort(),
      );
      assert.equal(keysOf(later, 'create').at(-1), three.prefix + 'manifest.json');

      // The last copy's manifest gone from BACKUP_STORE (the retention removed it): the next copy lists the namespace
      // once and still creates only the new object files.
      const third = await seed(h);
      const four = await snapshot(h);
      assert.equal(await backup.head(three.prefix + 'manifest.json'), null);
      const last = await copy(h, four.prefix);
      assert.deepEqual(keysOf(last, 'list'), ['objects/']);
      assert.equal(keysOf(last, 'create').filter((key) => key.startsWith('objects/')).length, third.length);
      fake = await state(h);
      assert.equal(
        fake.objects.filter((object) => object.key.startsWith('objects/')).length,
        first.length + second.length + third.length,
      );

      // What the namespace holds is the whole snapshot: a bundle assembled from it (its directory, and its object files
      // from objects/) with a receipt whose marker is the copied manifest's restores, paused.
      const bundle = join(temporary, 'download'),
        entries = [];
      await mkdir(bundle, { mode: 0o700 });
      const manifestBytes = Buffer.from(
        await (await h.storage(`/object?key=${encodeURIComponent(four.prefix + 'manifest.json')}`)).arrayBuffer(),
      );
      const manifest = JSON.parse(manifestBytes.toString('utf8'));
      for (const file of [...manifest.files, { path: 'manifest.json', kind: 'manifest' }]) {
        const key = file.kind === 'object' ? file.path : four.prefix + file.path;
        const bytes = Buffer.from(await (await h.storage(`/object?key=${encodeURIComponent(key)}`)).arrayBuffer());
        const path = 'snapshot/' + file.path,
          destination = join(bundle, path);
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
        await writeFile(destination, bytes, { mode: 0o600 });
        entries.push({ key: four.prefix + file.path, path, bytes: bytes.length, sha256: hash(bytes) });
      }
      const marker = {
        version: 2,
        backup_id: manifest.backup_id,
        key: four.prefix + 'manifest.json',
        sha256: hash(manifestBytes),
        manifest_sha256: hash(manifestBytes),
        created_at: manifest.created_at,
        verified_at: manifest.created_at,
        size_bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
        object_count: entries.length,
        proof: 'native_readback_verified',
      };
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
      const recovered = JSON.parse(
        execFileSync(
          python,
          [
            join(ROOT, '../deploy/backup/native_backup.py'),
            'restore',
            '--bundle',
            bundle,
            '--receipt-sha256',
            hash(receipt),
            '--latest-deletions',
            journalPath,
            '--destination',
            join(temporary, 'restored'),
          ],
          { encoding: 'utf8' },
        ),
      );
      assert.equal(recovered.state, 'isolated_requires_reconciliation');
      assert.equal(recovered.activation_allowed, false);
    } finally {
      await h.close();
      await rm(temporary, { recursive: true, force: true });
    }
  },
);

test(
  'second copy: without the binding nothing is copied and the status says not_configured',
  { timeout: 120000 },
  async () => {
    const h = await harness({ copies: false });
    try {
      await seed(h);
      await h.call('/backup/native/run', { version: 2, request_id: randomUUID() });
      let tick;
      for (let index = 0; index < 100 && tick?.phase !== 'complete'; index++) tick = await h.call('/test/tick');
      assert.equal(tick.phase, 'complete');
      tick = await h.call('/test/tick');
      assert.equal(tick.copy, null, 'no copy state without the binding');
      assert.equal((await h.call('/ops/status')).second_copy.status, 'not_configured');
    } finally {
      await h.close();
    }
  },
);
