// The workerd harness of native-backup-runner-runtime.test.mjs: a test coordinator whose Alarm the tests tick by hand,
// a synthetic message with its parsed record, attachment and frozen delivery, and a loop that ticks to a phase.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  FORGET,
  buildWorker,
  createMiniflare,
  emptyBucket,
  forget,
  migrateD1,
  resetD1,
  runtimePool,
  snapshotD1,
} from './runtime-harness.mjs';
import { BACKUP_TOKEN } from './native-backup-restore.mjs';
import { canonicalJSON } from '../src/backup.ts';
import { fileKey } from '../src/native-backup-format.ts';

export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

// The tests drive the Alarm themselves through /test/tick, one step at a time. The coordinator re-arms its Alarm about
// a second after each tick, and a real Alarm firing between two of a test's steps would run the runner on its own (on
// a slow runner it once wrote the marker between a fault injection and the check that it had not). So the test object
// records each setAlarm (counted, and answered by getAlarm) without arming it, and only /test/tick runs the Alarm.
// `platformAlarms` arms real Alarms instead, for the test of the platform Alarm alone, which then cannot tick by hand.
let bundled;
async function script() {
  bundled ??= buildWorker({
    sourcefile: 'native-runner-test.ts',
    contents: `
    import { MailCoordinator } from './src/coordinator';
    import { answerBackup } from './src/backup';
    export class TestCoordinator extends MailCoordinator {
      constructor(state,env) {
        const PLATFORM_ALARMS=env.PLATFORM_ALARMS;
        const storage=state.storage,faults={value:null};
        const metrics={rows_read:0,rows_written:0,alarm_writes:0,sql_calls:0,queries:{},d1_reads:0,d1_writes:0,d1_calls:0,r2_calls:0,max_alarm_d1_calls:0,max_alarm_r2_calls:0};
        const trackedSQL={exec(sql,...bindings) {
          const cursor=storage.sql.exec(sql,...bindings),label=sql.replace(/\\s+/g,' ').slice(0,110);
          metrics.sql_calls++;const query=metrics.queries[label] ??= {calls:0,reads:0,writes:0};query.calls++;
          let read=0,written=0;
          const record=()=>{
            const r=cursor.rowsRead,w=cursor.rowsWritten;
            metrics.rows_read+=r-read;metrics.rows_written+=w-written;query.reads+=r-read;query.writes+=w-written;read=r;written=w;
          };
          record();
          return new Proxy(cursor,{get(target,name) {
            if(name==='toArray'||name==='one')return(...args)=>{try{return target[name](...args)}finally{record()}};
            if(name===Symbol.iterator)return function*(){try{yield* target}finally{record()}};
            const value=Reflect.get(target,name,target);return typeof value==='function'?value.bind(target):value;
          }});
        }};
        const alarm={at:null};
        const trackedStorage=new Proxy(storage,{get(target,name){
          if(name==='sql')return trackedSQL;
          if(name==='setAlarm')return async(time,...args)=>{metrics.alarm_writes++;if(PLATFORM_ALARMS)return target.setAlarm(time,...args);alarm.at=Number(time)};
          if(name==='getAlarm' && !PLATFORM_ALARMS)return async()=>alarm.at;
          if(name==='deleteAlarm' && !PLATFORM_ALARMS)return async()=>{alarm.at=null};
          const value=Reflect.get(target,name,target);return typeof value==='function'?value.bind(target):value;
        }});
        // The base class takes the platform's own state only, so the tracked storage is put on it.
        Object.defineProperty(state,'storage',{value:trackedStorage});
        const bucket=new Proxy(env.BACKUP_STORE,{get(target,name) {
          if(name==='put')return async(key,...args)=>{
            metrics.r2_calls++;
            if(faults.value==='marker' && key.startsWith('verified-v2/')) {faults.value=null;throw new Error('synthetic_marker_failure')}
            if(faults.value==='checkpoint' && key.startsWith('native-work/')) {faults.value=null;throw new Error('synthetic_checkpoint_failure')}
            if(faults.value==='archive' && key.startsWith('deletion-archive/')) {faults.value=null;throw new Error('synthetic_archive_failure')}
            return target.put(key,...args);
          };
          if(name==='get')return async(key,...args)=>{
            metrics.r2_calls++;
            if(faults.value==='journal:'+key) {faults.value=null;throw new Error('synthetic_journal_unavailable')}
            const value=await target.get(key,...args);
            if(faults.value==='readback' && key.startsWith('snapshots-v2/')) {faults.value=null;return null}
            const damaged={corrupt_readback:'snapshots-v2/',corrupt_content:'content/'}[faults.value];
            if(damaged && value && key.startsWith(damaged)) {
              faults.value=null;await value.body.cancel();return {size:value.size,body:new Blob([new Uint8Array(value.size)]).stream()};
            }
            return value;
          };
          return typeof target[name]==='function'?(...args)=>{metrics.r2_calls++;return target[name](...args)}:target[name];
        }});
        const mainBucket=new Proxy(env.MAIL_STORE,{get(target,name){
          if(name==='get')return async(key,...args)=>{
            metrics.r2_calls++;
            if(faults.value==='source:'+key) {faults.value=null;throw new Error('synthetic_source_unavailable')}
            return target.get(key,...args);
          };
          return typeof target[name]==='function'?(...args)=>{metrics.r2_calls++;return target[name](...args)}:target[name];
        }});
        const statementProxy=(statement,sql)=>new Proxy(statement,{get(query,method) {
          if(method==='bind')return(...args)=>statementProxy(query.bind(...args),sql);
          if(['all','run','first'].includes(method))return async(...args)=>{
            if(method==='first' && sql.includes('SELECT s.*') && faults.value==='policy_read') {faults.value=null;throw new Error('synthetic_database_unavailable')}
            const result=await query[method==='first'?'all':method](...(method==='first'?[]:args));
            metrics.d1_calls++;metrics.d1_reads+=result.meta?.rows_read??0;metrics.d1_writes+=result.meta?.rows_written??0;
            return method==='first'?(result.results[0]===undefined?null:args.length?result.results[0][args[0]]:result.results[0]):result;
          };
          return typeof query[method]==='function'?query[method].bind(query):query[method];
        }});
        const database=new Proxy(env.DB,{get(target,name) {
          if(name==='prepare')return(sql)=>statementProxy(target.prepare(sql),sql);
          return typeof target[name]==='function'?target[name].bind(target):target[name];
        }});
        super(state,{...env,DB:database,MAIL_STORE:mainBucket,BACKUP_STORE:bucket});this.testState={storage,abort:(reason)=>state.abort(reason)};this.faults=faults;this.metrics=metrics;this.platformAlarms=PLATFORM_ALARMS;
        const finalize=this.backup.finalizeNativeMarker.bind(this.backup);
        this.backup.finalizeNativeMarker=async(id)=>{
          await finalize(id);
          if(this.faults.value==='completion_race') {
            this.faults.value=null;
            const response=await super.fetch(new Request('https://coordinator/backup/begin',{method:'POST',body:JSON.stringify({lease_seconds:300})}));
            await storage.put('test_completion_race_status',response.status);
            throw new Error('synthetic_crash_after_finalize');
          }
        };
      }
      async fetch(request) {
        const path=new URL(request.url).pathname,state=this.testState;
        ${FORGET}
        if(path==='/test/tick') {
          if(this.platformAlarms)return new Response('a manual tick would race the platform Alarm',{status:409});
          const value=this.testState.storage.sql.exec('SELECT value FROM native_backup_control WHERE id=1').toArray()[0];
          if(value) {const run=JSON.parse(value.value);run.next_at=Date.now();this.testState.storage.sql.exec('UPDATE native_backup_control SET value=? WHERE id=1',JSON.stringify(run));}
          const slots=this.testState.storage.kv.get('job:mail-hero-backup');
          if(slots)this.testState.storage.kv.put('job:mail-hero-backup',slots.map((slot)=>({...slot,next:Date.now()})));
          const d1=this.metrics.d1_calls,r2=this.metrics.r2_calls;await this.alarm();
          this.metrics.max_alarm_d1_calls=Math.max(this.metrics.max_alarm_d1_calls,this.metrics.d1_calls-d1);
          this.metrics.max_alarm_r2_calls=Math.max(this.metrics.max_alarm_r2_calls,this.metrics.r2_calls-r2);
          return super.fetch(new Request('https://coordinator/backup/status'));
        }
        if(path==='/test/fault') {this.faults.value=await request.text();return new Response(null,{status:204})}
        if(path==='/test/metrics')return Response.json(this.metrics);
        if(path==='/test/reports')return Response.json(this.nativeBackup.reports(Date.now()));
        if(path==='/test/slots')return Response.json(this.testState.storage.kv.get('job:mail-hero-backup') ?? []);
        if(path==='/test/lose-begin-checkpoint') {
          const row=this.testState.storage.sql.exec('SELECT value FROM native_backup_control WHERE id=1').one();
          const run=JSON.parse(row.value);run.phase='begin';delete run.id;delete run.prefix;delete run.date;delete run.started_at;
          this.testState.storage.sql.exec('UPDATE native_backup_control SET value=? WHERE id=1',JSON.stringify(run));
          return new Response(null,{status:204});
        }
        if(path==='/test/race') return Response.json({status:await this.testState.storage.get('test_completion_race_status')});
        if(path==='/test/expire') {
          const value=JSON.parse(this.testState.storage.sql.exec('SELECT value FROM backup_control WHERE id=1').one().value);
          value.expires_at=Date.now()-1;this.testState.storage.sql.exec('UPDATE backup_control SET value=? WHERE id=1',JSON.stringify(value));
          return new Response(null,{status:204});
        }
        return super.fetch(request);
      }
    }
    export default {async fetch(request,env) {
      const routed=await answerBackup({request,env,url:new URL(request.url)});
      return routed?routed.response:env.COORDINATOR.get(env.COORDINATOR.idFromName('inbox-v1')).fetch(request)}};
  `,
  });
  return bundled;
}
const pool = runtimePool(async (key) => {
  const temporary = await mkdtemp(join(tmpdir(), 'mailhero-native-runner-'));
  const options = {
    name: 'native-backup-runner-test',
    script: await script(),
    resourcePersistencePath: join(temporary, 'resources'),
    d1Databases: { DB: 'native-backup-runner-db' },
    d1Persist: join(temporary, 'd1'),
    r2Buckets: ['MAIL_STORE', 'BACKUP_STORE'],
    r2Persist: join(temporary, 'r2'),
    durableObjects: { COORDINATOR: { className: 'TestCoordinator', useSQLite: true } },
    durableObjectsPersist: join(temporary, 'do'),
    bindings: {
      RECEIVE_ADDRESS: 'inbox@example.invalid',
      ACCESS_OWNER: 'owner@example.invalid',
      ACCESS_ISSUER: 'https://example.cloudflareaccess.com',
      ACCESS_AUDIENCE: 'synthetic',
      CREDENTIAL_KEY: 'a'.repeat(64),
      WEBHOOK_ALLOWED_HOSTS: 'consumer.example.invalid',
      BACKUP_TOKEN,
      FORCE_SEND_PAUSED: 'true',
      NATIVE_BACKUP_ENABLED: 'true',
      ...JSON.parse(key),
    },
    outboundService() {
      throw new Error('native backup must not contact any external service');
    },
  };
  let mf, origin;
  async function start() {
    mf = createMiniflare(options);
    ({ origin } = await mf.ready);
  }
  await start();
  let db = await migrateD1(await mf.getD1Database('DB'));
  const migrated = await snapshotD1(db),
    initial = JSON.stringify(options.bindings);
  async function call(path, body) {
    const response = await mf.dispatchFetch(`http://localhost${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    assert.ok(response.ok, `synthetic route ${path}: ${response.status} ${await response.clone().text()}`);
    return response.status === 204 ? null : response.json();
  }
  return {
    call,
    raw: (path, body) =>
      mf.dispatchFetch(`http://localhost${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    get db() {
      return db;
    },
    /** Where the Worker answers HTTP: the backup API with its token, anything else the coordinator. */
    get origin() {
      return origin;
    },
    bucket: (name) => mf.getR2Bucket(name),
    async restart(bindings = {}) {
      await mf.dispose();
      Object.assign(options.bindings, bindings);
      await start();
      db = await mf.getD1Database('DB');
    },
    async reset() {
      if (JSON.stringify(options.bindings) !== initial) await this.restart(JSON.parse(initial));
      await forget((path) => mf.dispatchFetch('http://localhost' + path, { method: 'POST' }));
      const buckets = await Promise.all(options.r2Buckets.map((name) => mf.getR2Bucket(name)));
      await Promise.all([resetD1(db, migrated), ...buckets.map(emptyBucket)]);
    },
    async close() {
      await mf.dispose();
      await rm(temporary, { recursive: true, force: true });
    },
  };
});

/** A harness as new; `close()` gives it back for the next test. */
export async function harness(extra = {}, { platformAlarms = false } = {}) {
  const key = JSON.stringify({ ...extra, PLATFORM_ALARMS: platformAlarms });
  const started = await pool.take(key);
  // `db` is a getter, which a restart moves on.
  return Object.create(started, { close: { value: () => pool.give(key, started) } });
}

export async function seed(h, { missingAttachment = false, large = false, rawSize } = {}) {
  const bucket = await h.bucket('MAIL_STORE'),
    id = crypto.randomUUID(),
    now = new Date().toISOString();
  const rawKey = `raw/${id}.eml`,
    parsedKey = `parsed/${id}/fixture/message.json`,
    attachmentKey = `parsed/${id}/fixture/attachment-1`;
  const raw = Buffer.alloc(rawSize ?? (large ? 2 * 1024 * 1024 + 123 : 127), 0x61),
    attachment = Buffer.from('synthetic attachment');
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
        { part_id: '2', filename: 'omitted.txt', size: 3, storage_status: 'omitted', omitted_reason: 'size_limit' },
      ],
    }),
  );
  await bucket.put(rawKey, raw, {
    customMetadata: { raw_size: String(raw.length), mode: 'archive' },
    httpMetadata: { contentType: 'message/rfc822' },
  });
  await bucket.put(parsedKey, parsed, { httpMetadata: { contentType: 'application/json' } });
  if (!missingAttachment) await bucket.put(attachmentKey, attachment);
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
  const endpoint = crypto.randomUUID(),
    revision = crypto.randomUUID(),
    eventID = crypto.randomUUID(),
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
    VALUES(?,?,?,1,?,?,?,'pending',?,?)`,
    )
    .bind(eventID, id, revision, payloadKey, hash(payload), payload.length, now, now)
    .run();
  return { id, rawKey, raw, parsedKey, attachmentKey, payloadKey, payload, eventID };
}

/** The manifest of a verified snapshot, and the key its bucket holds each of its files at (`keyOf`). */
export async function snapshotOf(h, backupID) {
  const bucket = await h.bucket('BACKUP_STORE'),
    marker = await (await bucket.get(`verified-v2/${backupID}.json`)).json(),
    prefix = marker.key.slice(0, -'manifest.json'.length);
  const manifest = await (await bucket.get(marker.key)).json();
  return { marker, prefix, manifest, keyOf: (file) => fileKey(prefix, file) };
}

export async function advance(h, wanted, limit = 100) {
  let latest;
  for (let index = 0; index < limit; index++) {
    const value = await h.call('/test/tick');
    latest = value;
    if (wanted(value)) return value;
    assert.ok(!['cleanup', 'failed'].includes(value.native.phase), JSON.stringify(value));
  }
  assert.fail('native backup did not reach the requested durable phase: ' + JSON.stringify(latest));
}
