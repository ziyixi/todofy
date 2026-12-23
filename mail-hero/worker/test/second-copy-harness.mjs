// What the tests of the second copy and of the restore from it share (native-second-copy-runtime.test.mjs,
// native-restore-runtime.test.mjs): the real coordinator, D1 and both R2 buckets in workerd with a fake Storage
// BackupObjects (@ziyixi/backup-copy/testing) behind a real service binding, and synthetic mail.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FAKE_BACKUP_OBJECTS_SCRIPT } from '@ziyixi/backup-copy/testing';
import { buildWorker, createMiniflare, migrateD1 } from './runtime-harness.mjs';
import { canonicalJSON } from '../src/backup.ts';

export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const PROPS = { app: 'mail-hero', namespace: 'mail-hero-copies' };

// The test object records each setAlarm without arming it, and only /test/tick runs the Alarm: it brings a running
// snapshot's, the copy job's and a restore's next step to now first, so each call is one Alarm invocation. /test/refuse
// makes Storage reject every call with a reason (null: no more); /test/unbind is the release without the binding.
// `files` is what the namespace holds before the coordinator's first Alarm, for a test of the restore; without it the
// harness answers once the coordinator has looked into the empty namespace and takes mail.
export async function harness({ copies = true, files, rejectFirstPut = false } = {}) {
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
        const storageApp={refuse:null};
        const copies=env.BACKUP_COPIES&&!storage.kv.get('test_unbound')?new Proxy(env.BACKUP_COPIES,{get(target,name){
          return(...args)=>storageApp.refuse?Promise.reject(new Error(storageApp.refuse)):target[name](...args);
        }}):undefined;
        let rejectPut=${JSON.stringify(rejectFirstPut)};
        const mail=rejectPut?new Proxy(env.MAIL_STORE,{get(target,name){
          if(name==='put'&&rejectPut){rejectPut=false;return ()=>Promise.reject(new Error('R2 refused before reading'));}
          const value=target[name];return typeof value==='function'?value.bind(target):value;
        }}):env.MAIL_STORE;
        super(state,{...env,DB:database,BACKUP_COPIES:copies,MAIL_STORE:mail});
        this.testState={state,storage,storageApp};this.metrics=metrics;
      }
      async fetch(request) {
        const path=new URL(request.url).pathname;
        if(path==='/test/refuse') {this.testState.storageApp.refuse=await request.json();return Response.json({});}
        if(path==='/test/unbind'||path==='/test/restart') {
          if(path==='/test/unbind')this.testState.storage.kv.put('test_unbound',true);
          await this.testState.storage.sync();
          this.testState.state.abort('restart');
        }
        if(path==='/test/tick') {
          const restore=this.testState.storage.kv.get('restore');
          if(restore) {restore.next_at=Date.now();this.testState.storage.kv.put('restore',restore);}
          const row=this.testState.storage.sql.exec('SELECT value FROM native_backup_control WHERE id=1').toArray()[0];
          if(row) {const run=JSON.parse(row.value);if(!['idle','complete','failed'].includes(run.phase)){run.next_at=Date.now();this.testState.storage.sql.exec('UPDATE native_backup_control SET value=? WHERE id=1',JSON.stringify(run));}}
          const copy=this.testState.storage.kv.get('second_copy');
          if(copy?.job){copy.job.next_at=Date.now();this.testState.storage.kv.put('second_copy',copy);}
          const d1=this.metrics.d1_calls;
          const beforeControl=this.testState.storage.sql.exec('SELECT value FROM control WHERE id=1').one().value;
          await this.alarm();
          const afterControl=this.testState.storage.sql.exec('SELECT value FROM control WHERE id=1').one().value;
          const native=JSON.parse(this.testState.storage.sql.exec('SELECT value FROM native_backup_control WHERE id=1').one().value);
          return Response.json({phase:native.phase,d1_calls:this.metrics.d1_calls-d1,maintenance_ran:beforeControl!==afterControl,
            copy:this.testState.storage.kv.get('second_copy') ?? null,
            newest:this.testState.storage.kv.get('second_copy_newest') ?? null,restore:this.testState.storage.kv.get('restore') ?? null});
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
  async function storage(path, init) {
    const worker = await mf.getWorker('storage');
    return worker.fetch(`http://storage.internal${path}`, init);
  }
  for (const [key, body] of files ?? [])
    await storage(`/preload?key=${encodeURIComponent(key)}`, { method: 'POST', body });
  if (copies && files === undefined) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await call('/test/tick')).restore?.phase === 'done') break;
      if (attempt === 99) assert.fail('an empty namespace never opened');
    }
    await storage('/reset');
  }
  return {
    call,
    db,
    storage,
    dispatch: (path, init) => mf.dispatchFetch(`http://localhost${path}`, init),
    bucket: (name) => mf.getR2Bucket(name),
    async close() {
      await mf.dispose();
      await rm(temporary, { recursive: true, force: true });
    },
  };
}

/** One synthetic message: raw, parsed body, a stored attachment and a frozen payload, indexed in D1. */
export async function seed(h) {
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
export async function snapshot(h) {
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

/** Ticks until the copy of `prefix` completed; answers the calls it made. Each copy tick makes no D1 query. */
export async function copy(h, prefix) {
  const before = (await state(h)).calls.length;
  let copyTicks = 0;
  for (let index = 0; index < 200; index++) {
    const tick = await h.call('/test/tick');
    // Chained maintenance phases (1 s apart) may become due on slower runners while copy() is ticking; skip them
    // here because copyStep() yields the Alarm to due maintenance, while strictly enforcing 0 D1 calls on copy ticks.
    if (!tick.maintenance_ran) {
      assert.equal(tick.d1_calls, 0, 'a copy step makes no D1 query');
      copyTicks += 1;
    }
    assert.equal(tick.copy?.failed ?? null, null, JSON.stringify(tick.copy));
    if (tick.copy?.copied?.prefix === prefix && !tick.copy.job) {
      assert.ok(copyTicks > 0, 'the copy took at least one copy step');
      return (await state(h)).calls.slice(before);
    }
  }
  assert.fail('the copy did not complete');
}

export async function state(h) {
  return (await h.storage('/state')).json();
}
