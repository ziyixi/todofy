/** Saved captures use real SQLite/R2; the normal pipeline still owns business rules. All pages are synthetic. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createHttpClient } from '@ziyixi/proto/http-client';
import { fromWire } from '@ziyixi/proto/wire-json';
import { SnapshotSchema, SnapshotImageSchema } from '@ziyixi/proto/watch/ui/v1/snapshot_pb';
import { WatchUiService, WatchEvent_Kind } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import { Change_State } from '@ziyixi/proto/watch/ui/v1/change_pb';
import { NumberTrigger_Direction, Watch_NotifyPolicy, WatchHealth_Outcome } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { page } from '../fake-sites.ts';
import { HOUR, MINUTE, op, startHarness, T0, type Harness } from './harness.ts';

let mf: Miniflare;
let persistence: string;
let h: Harness;
const JPEG = [
  0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 2, 0, 3, 1, 1, 0x11, 0, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0, 0xff, 0xd9,
];
const HTML =
  '<html><head><title>Synthetic evidence</title><meta name="description" content="Synthetic metadata"></head><body><h1>Version 123</h1><a href="/details">Details</a></body></html>';

beforeAll(async () => {
  persistence = await mkdtemp(join(tmpdir(), 'watch-evidence-'));
  // The single race hook changes the Watch setting after an actual R2 put, without a production test hook.
  const bundle = await build({
    ...(process.env.TEST_SRCDIR ? { nodePaths: [`${process.cwd()}/node_modules`] } : {}),
    stdin: {
      resolveDir: process.cwd(),
      contents: `
    import { DurableObject } from 'cloudflare:workers';
    import { Store } from './src/store.ts';
    import { saveEvidence, latestEvidence, readEvidence, readEvidenceImage, cleanEvidence } from './src/evidence.ts';
    import { extractCapture } from './src/evidence-extract.ts';
    import { encodeSnapshot } from './src/snapshot.ts';
    import { obtain } from './src/obtain.ts';
    import { PreviewCache, preview } from './src/preview.ts';
    import { runCheck } from './src/pipeline.ts';
    import { checkHash, readConfig, readHash, settingsWire } from './src/config.ts';
    import { HostLocks } from './src/host-locks.ts';
    import { create } from '@ziyixi/proto/protobuf';
    import { WatchSchema, Watch_Fetcher } from '@ziyixi/proto/watch/ui/v1/watch_pb';
    import { SnapshotSchema, SnapshotImageSchema } from '@ziyixi/proto/watch/ui/v1/snapshot_pb';
    import { toWire } from '@ziyixi/proto/wire-json';
    export class EvidenceProbe extends DurableObject {
      constructor(ctx, env) {
        super(ctx, env);
        this.store = new Store(ctx.storage.sql);
        ctx.blockConcurrencyWhile(async () => {
          this.store.migrate();
          this.store.run("INSERT OR IGNORE INTO watches (id,settings,host,read_hash,check_hash,state,etag,create_time,update_time) VALUES ('synthetic','{}','synthetic.example.com','read-one','check-one','active','1',0,0)");
        });
      }
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === '/read') return Response.json(toWire(SnapshotSchema, await readEvidence(this.store, this.env.EVIDENCE_STORE, url.searchParams.get('name'))));
        if (url.pathname === '/image') return Response.json(toWire(SnapshotImageSchema, await readEvidenceImage(this.store, this.env.EVIDENCE_STORE, url.searchParams.get('name'))));
        if (url.pathname === '/preview-cache') {
          const input = await request.json();
          const config = readConfig(create(WatchSchema,{displayName:'Synthetic preview',uri:'https://synthetic.example.com/page'}),{selectorOk:()=>true,browserEnabled:true});
          if (typeof config === 'string') throw new Error('synthetic_config_invalid');
          const body = new TextEncoder().encode(input.html);
          const extracted = await extractCapture({body,contentType:'text/html',finalUrl:config.uri});
          const evidence = {...extracted,markdown:'UNMASKED_READING_MARKER'+'m'.repeat(64*1024),
            screenshot:{bytes:new Uint8Array(64*1024).fill(127),width:1280,height:960,mimeType:'image/jpeg'}};
          const cache = new PreviewCache(this.store);
          await cache.put(config,{at:input.now,obtained:{kind:'answer',status:200,finalUrl:config.uri,redirects:0,
            robotsAllowed:true,fetched:true,fetchedAt:input.now,contentType:'text/html',etag:'stable',lastModified:null,body,evidence}});
          const row = this.store.one('SELECT meta FROM previews WHERE key=?',PreviewCache.key(config));
          const cached = await cache.get(config,input.now+1000);
          const response = await preview({store:this.store,browser:null,hosts:new HostLocks(),timeoutMs:1000,now:()=>input.now+1000,
            fetch:async()=>{throw new Error('unexpected_synthetic_fetch')},sleep:async()=>undefined},cache,config,false,null);
          return Response.json({hasEvidence:Object.hasOwn(JSON.parse(row.meta),'evidence'),metadataBytes:new TextEncoder().encode(row.meta).length,
            containsReadingText:row.meta.includes('UNMASKED_READING_MARKER'),
            cachedBody:new TextDecoder().decode(cached.obtained.body),cached:response.fetch.cached,
            extractedLines:response.extractedLines,failure:response.failure});
        }
        if (url.pathname === '/session') {
          const input = await request.json();
          const config = readConfig(create(WatchSchema,{displayName:'Synthetic session',uri:input.uri,fetcher:Watch_Fetcher.BROWSER}),{selectorOk:()=>true,browserEnabled:true});
          if (typeof config === 'string') throw new Error('synthetic_config_invalid');
          const browser = { render:async request => {
            this.store.setMeta('synthetic_launches',String(Number(this.store.getMeta('synthetic_launches') ?? 0)+1));
            const target = new URL(request.url);
            const refusal = await request.gate.enter(target,0,null);
            if (refusal) return {kind:'refused',refusal,browserMs:1000};
            request.gate.leave(target,200,new Headers());
            return {kind:'rendered',status:200,html:new TextEncoder().encode('<p>Synthetic rendered page</p>'),browserMs:1000,finalUrl:request.url};
          }};
          const result = await obtain({store:this.store,browser,hosts:new HostLocks(),timeoutMs:1000,now:()=>input.now,
            fetch:async () => new Response(null,{status:404})},config,{requests:40,used:0,bytes:0},null);
          return Response.json({result,launches:Number(this.store.getMeta('synthetic_launches') ?? 0),ledger:this.store.ledger(new Date(input.now).toISOString().slice(0,10))});
        }
        if (url.pathname === '/check') {
          // One ordinary check with the private bucket working, or failing every write.
          const input = await request.json();
          const watch = create(WatchSchema,{displayName:'Synthetic check',uri:'https://check.example.com/page',checkIntervalMinutes:60,stability:{skipConfirmation:true}});
          const config = readConfig(watch,{selectorOk:()=>true,browserEnabled:false});
          if (typeof config === 'string') throw new Error('synthetic_config_invalid');
          if (!this.store.watch('check')) this.store.insertWatch({id:'check',settings:JSON.stringify(settingsWire(watch)),host:config.host,
            read_hash:await readHash(config),check_hash:await checkHash(config),state:'active',pause_reason:null,etag:'1',create_time:input.now,
            update_time:input.now,shadow_end:null,next_check_at:input.now,check_requested:0,last_fetch_at:null,last_check_at:null,
            last_success_at:null,last_outcome:null,last_failure:null,last_http_status:0,failures:0,failure_start:null,masked_count:0,
            http_etag:null,http_last_modified:null,raw_sha:null,raw_check_hash:null,seen_sha:null,seen_check_hash:null,
            seen_snapshot_id:null,baseline_id:null,baseline_read_hash:null,pending_change:null});
          const outage = { put: async () => { throw new Error('synthetic_r2_outage'); } };
          const outcome = await runCheck({store:this.store,browser:null,hosts:new HostLocks(),timeoutMs:1000,now:()=>input.now,judge:null,
            transact:fn => this.ctx.storage.transactionSync(fn), evidenceStore:input.outage ? outage : this.env.EVIDENCE_STORE,
            fetch:async req => new URL(req.url).pathname === '/robots.txt' ? new Response('',{status:404})
              : new Response(input.html,{headers:{'content-type':'text/html'}})},'check',input.now,{requests:40,used:0,bytes:0});
          const row = this.store.watch('check');
          return Response.json({outcome,failure:row.last_failure,latest:latestEvidence(this.store,'check'),
            changes:this.store.all("SELECT before_evidence,after_evidence FROM changes WHERE watch_id='check' ORDER BY id")});
        }
        if (url.pathname !== '/capture') return new Response(null, {status:404});
        const input = await request.json();
        const extracted = await extractCapture({ body:new TextEncoder().encode(input.html), contentType:'text/html', finalUrl:'https://synthetic.example.com/page' });
        const document = { ...extracted,
          errors:input.imageError ? [...extracted.errors,input.imageError] : extracted.errors,
          screenshot:input.image ? {bytes:Uint8Array.from(input.image),width:3,height:2,mimeType:'image/jpeg'} : null };
        let edited = false;
        const bucket = input.editDuringPut || input.pauseDuringPut ? { put:async (...args) => {
          const object = await this.env.EVIDENCE_STORE.put(...args);
          if (!edited) {
            edited = true;
            this.store.run(input.pauseDuringPut ? "UPDATE watches SET state='paused',pause_reason='owner',next_check_at=NULL WHERE id='synthetic'" : "UPDATE watches SET read_hash='read-two' WHERE id='synthetic'");
          }
          return object;
        }} : this.env.EVIDENCE_STORE;
        const pair = await saveEvidence(this.store, bucket, { id: 'synthetic', read_hash: 'read-one' }, input.now, document);
        if (input.pinBaseline && pair) {
          const normalized = await encodeSnapshot({lines:['Synthetic baseline'],keys:['Synthetic baseline'],number:null,availability:null,truncated:false});
          const id = this.store.insertSnapshot('synthetic',input.now,'synthetic',normalized,pair.after);
          this.store.updateWatch('synthetic',{baseline_id:id});
        }
        await cleanEvidence(this.store, this.env.EVIDENCE_STORE);
        const counts = this.store.one('SELECT count(*) AS captures FROM evidence_snapshots');
        return Response.json({ pair, latest:latestEvidence(this.store,'synthetic'), state:this.store.watch('synthetic').state, ...counts,
          evidenceEvents:this.store.watchEvents(0,100).length });
      }
    }
    export default {fetch(request,env) { return env.PROBE.getByName(new URL(request.url).searchParams.get('fixture')).fetch(request); }};
  `,
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2024',
    write: false,
    mainFields: ['browser', 'module', 'main'],
    external: ['cloudflare:workers', 'node:buffer', 'node:fs', 'node:path'],
    logLevel: 'silent',
  });
  const script = bundle.outputFiles[0]?.text;
  if (!script) throw new Error('Missing evidence persistence probe bundle');
  mf = new Miniflare(
    convertV4MiniflareOptions({
      resourcePersistencePath: persistence,
      workers: [
        {
          name: 'evidence-probe',
          modules: true,
          script,
          compatibilityDate: '2026-12-16',
          compatibilityFlags: ['nodejs_compat'],
          durableObjects: { PROBE: { className: 'EvidenceProbe', useSQLite: true, unsafePreventEviction: true } },
          r2Buckets: ['EVIDENCE_STORE'],
          outboundService: () => new Response('synthetic_only', { status: 502 }),
        },
      ],
    }),
  );
  await mf.ready;
  h = await startHarness({ evidence: true });
});
afterAll(async () => {
  await Promise.all([mf.dispose(), h.dispose()]);
  await rm(persistence, { recursive: true, force: true });
});

interface CaptureResult {
  pair: { before: string; after: string } | null;
  latest: string;
  state: string;
  captures: number;
  evidenceEvents: number;
}
async function capture(
  fixture: string,
  now: number,
  input: {
    html?: string;
    image?: number[];
    imageError?: string;
    editDuringPut?: boolean;
    pauseDuringPut?: boolean;
    pinBaseline?: boolean;
  } = {},
) {
  const response = await mf.dispatchFetch(`https://probe.invalid/capture?fixture=${fixture}`, {
    method: 'POST',
    body: JSON.stringify({ html: HTML, now, ...input }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as CaptureResult;
}
async function read(fixture: string, name: string) {
  const response = await mf.dispatchFetch(
    `https://probe.invalid/read?fixture=${fixture}&name=${encodeURIComponent(name)}`,
  );
  expect(response.status).toBe(200);
  return fromWire(SnapshotSchema, (await response.json()) as Record<string, unknown>, { strict: true }).message;
}
async function image(fixture: string, name: string) {
  const response = await mf.dispatchFetch(
    `https://probe.invalid/image?fixture=${fixture}&name=${encodeURIComponent(`${name}/image`)}`,
  );
  expect(response.status).toBe(200);
  return fromWire(SnapshotImageSchema, (await response.json()) as Record<string, unknown>, { strict: true }).message;
}

describe('real SQLite and R2 capture storage', () => {
  it('keeps rich capture payloads out of SQLite preview metadata while reusing the cached page', async () => {
    const html = HTML.replace(
      'Details</a>',
      'Details about this synthetic item, including its stable release notes and complete descriptive preview text.</a>',
    );
    const response = await mf.dispatchFetch('https://probe.invalid/preview-cache?fixture=preview-cache', {
      method: 'POST',
      body: JSON.stringify({ now: T0, html }),
    });
    expect(response.status).toBe(200);
    const cached = (await response.json()) as {
      hasEvidence: boolean;
      metadataBytes: number;
      containsReadingText: boolean;
      cachedBody: string;
      cached: boolean;
      extractedLines: string[];
      failure: number;
    };
    expect(cached.hasEvidence).toBe(false);
    expect(cached.metadataBytes).toBeLessThan(2048);
    expect(cached.containsReadingText).toBe(false);
    expect(cached.cachedBody).toBe(html);
    expect(cached.cached).toBe(true);
    expect(cached.failure).toBe(0);
    expect(cached.extractedLines).toContain('Version 123');
  });

  it('defers a different-host session until the existing 20-second slot without exhausting the day', async () => {
    const session = async (now: number, uri: string) => {
      const response = await mf.dispatchFetch('https://probe.invalid/session?fixture=session-spacing', {
        method: 'POST',
        body: JSON.stringify({ now, uri }),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as {
        result: { kind: string; until?: number; fetched: boolean };
        launches: number;
        ledger: { browser_ms: number; browser_exhausted: number };
      };
    };
    const first = await session(T0, 'https://first-session.example.com/page');
    expect(first).toMatchObject({
      result: { kind: 'answer' },
      launches: 1,
      ledger: { browser_ms: 1000, browser_exhausted: 0 },
    });
    const second = await session(T0 + 19_999, 'https://second-session.example.com/page');
    expect(second).toMatchObject({
      result: { kind: 'deferred', until: T0 + 20_000, fetched: false },
      launches: 1,
      ledger: { browser_ms: 1000, browser_exhausted: 0 },
    });
    const ready = await session(T0 + 20_000, 'https://second-session.example.com/page');
    expect(ready).toMatchObject({
      result: { kind: 'answer' },
      launches: 2,
      ledger: { browser_ms: 2000, browser_exhausted: 0 },
    });
  });

  it('reads captured Markdown, metadata and exact JPEG bytes, and reuses unchanged content', async () => {
    const saved = await capture('reuse', T0, { image: JPEG });
    const snapshot = await read('reuse', saved.latest);
    expect(snapshot).toMatchObject({
      title: 'Synthetic evidence',
      contentAvailable: true,
      contentTruncated: false,
      imageAvailable: true,
      imageWidth: 3,
      imageHeight: 2,
      imageMimeType: 'image/jpeg',
    });
    expect(snapshot.markdown).toContain('# Version 123');
    expect(snapshot.links).toContainEqual(
      expect.objectContaining({ text: 'Details', url: 'https://synthetic.example.com/details' }),
    );
    expect(snapshot.metadata).toContainEqual(
      expect.objectContaining({ name: 'description', content: 'Synthetic metadata' }),
    );
    const screenshot = await image('reuse', saved.latest);
    expect(screenshot.available).toBe(true);
    expect(Array.from(atob(screenshot.jpegBase64), (char) => char.charCodeAt(0))).toEqual(JPEG);
    const bucket = await mf.getR2Bucket('EVIDENCE_STORE');
    const objects = (await bucket.list()).objects.map((object) => object.key).sort();
    const repeated = await capture('reuse', T0 + HOUR, { image: JPEG });
    expect(repeated).toMatchObject({
      pair: { before: saved.latest, after: saved.latest },
      captures: 1,
      evidenceEvents: 0,
    });
    expect((await bucket.list()).objects.map((object) => object.key).sort()).toEqual(objects);
  });

  it('keeps an image-only change as a distinct capture and evidence event', async () => {
    const before = await capture('image-change', T0, { image: JPEG });
    const changedImage = [...JPEG];
    changedImage[25] = 1;
    const after = await capture('image-change', T0 + HOUR, { image: changedImage });
    expect(after).toMatchObject({
      pair: { before: before.latest, after: after.latest },
      captures: 2,
      evidenceEvents: 1,
    });
    expect(after.latest).not.toBe(before.latest);
    const first = await read('image-change', before.latest);
    const second = await read('image-change', after.latest);
    expect(second.markdown).toBe(first.markdown);
    expect(second.contentSha256).toBe(first.contentSha256);
    expect(second.imageSha256).not.toBe(first.imageSha256);
    expect(
      Array.from(atob((await image('image-change', after.latest)).jpegBase64), (char) => char.charCodeAt(0)),
    ).toEqual(changedImage);
  });

  it('keeps valid text readable when no screenshot was recorded or a screenshot failed', async () => {
    for (const imageError of ['', 'screenshot_failed']) {
      const fixture = imageError || 'text-only';
      const saved = await capture(fixture, T0, imageError ? { imageError } : {});
      const snapshot = await read(fixture, saved.latest);
      expect(snapshot.contentAvailable).toBe(true);
      expect(snapshot.markdown).toContain('Version 123');
      expect(snapshot.imageAvailable).toBe(false);
      expect(snapshot.imageError).toBe(imageError || 'not_recorded');
      expect(await image(fixture, saved.latest)).toMatchObject({
        available: false,
        error: imageError || 'not_recorded',
        jpegBase64: '',
      });
    }
  });

  it('keeps a missing image explicit while its stored text remains readable', async () => {
    const old = await capture('missing-image', T0, { image: JPEG });
    const snapshot = await read('missing-image', old.latest);
    const bucket = await mf.getR2Bucket('EVIDENCE_STORE');
    await bucket.delete(`images/${snapshot.imageSha256}.jpg`);
    expect(await image('missing-image', old.latest)).toMatchObject({
      available: false,
      error: 'unavailable',
      jpegBase64: '',
    });
    expect((await read('missing-image', old.latest)).contentAvailable).toBe(true);
  });

  it('physically removes expired documents and unshared JPEGs while keeping the latest shared image', async () => {
    const uniqueImage = [...JPEG];
    uniqueImage[25] = 2;
    const oldest = await capture('retention', T0, { image: uniqueImage });
    const oldestSnapshot = await read('retention', oldest.latest);
    const firstShared = await capture('retention', T0 + HOUR, {
      html: HTML.replace('Version 123', 'Version 1'),
      image: JPEG,
    });
    let latest = firstShared;
    for (let version = 2; version <= 21; version++)
      latest = await capture('retention', T0 + version * HOUR, {
        html: HTML.replace('Version 123', `Version ${String(version)}`),
        image: JPEG,
      });
    // Each capture finishes cleanEvidence after saveEvidence returns, at a serialized storage boundary.
    expect(latest.captures).toBe(20);
    expect(await read('retention', oldest.latest)).toMatchObject({ contentAvailable: false, contentError: 'expired' });
    expect(await image('retention', oldest.latest)).toMatchObject({
      available: false,
      error: 'expired',
      jpegBase64: '',
    });
    const bucket = await mf.getR2Bucket('EVIDENCE_STORE');
    const documentKey = (name: string) => `captures/synthetic/${name.split('/').at(-1) ?? ''}.json`;
    expect(await bucket.get(documentKey(oldest.latest))).toBeNull();
    expect(await bucket.get(documentKey(firstShared.latest))).toBeNull();
    expect(await bucket.get(`images/${oldestSnapshot.imageSha256}.jpg`)).toBeNull();
    const current = await read('retention', latest.latest);
    expect(current.contentAvailable).toBe(true);
    expect(current.markdown).toContain('Version 21');
    expect(await bucket.get(documentKey(latest.latest))).not.toBeNull();
    expect(await bucket.get(`images/${current.imageSha256}.jpg`)).not.toBeNull();
    expect((await image('retention', latest.latest)).available).toBe(true);
  });

  it('pins a referenced rule baseline beyond the capture window while collecting unreferenced evidence', async () => {
    const pinnedImage = [...JPEG];
    pinnedImage[25] = 3;
    const unusedImage = [...JPEG];
    unusedImage[25] = 4;
    const pinned = await capture('pinned-baseline', T0, { image: pinnedImage, pinBaseline: true });
    const pinnedSnapshot = await read('pinned-baseline', pinned.latest);
    const unused = await capture('pinned-baseline', T0 + HOUR, {
      html: HTML.replace('Version 123', 'Version 1'),
      image: unusedImage,
    });
    const unusedSnapshot = await read('pinned-baseline', unused.latest);
    let latest = unused;
    for (let version = 2; version <= 22; version++)
      latest = await capture('pinned-baseline', T0 + version * HOUR, {
        html: HTML.replace('Version 123', `Version ${String(version)}`),
        image: JPEG,
      });
    expect(latest.captures).toBe(21);
    expect(await read('pinned-baseline', pinned.latest)).toMatchObject({
      contentAvailable: true,
      markdown: pinnedSnapshot.markdown,
    });
    expect((await image('pinned-baseline', pinned.latest)).available).toBe(true);
    expect(await read('pinned-baseline', unused.latest)).toMatchObject({
      contentAvailable: false,
      contentError: 'expired',
    });
    const bucket = await mf.getR2Bucket('EVIDENCE_STORE');
    const documentKey = (name: string) => `captures/synthetic/${name.split('/').at(-1) ?? ''}.json`;
    expect(await bucket.get(documentKey(pinned.latest))).not.toBeNull();
    expect(await bucket.get(`images/${pinnedSnapshot.imageSha256}.jpg`)).not.toBeNull();
    expect(await bucket.get(documentKey(unused.latest))).toBeNull();
    expect(await bucket.get(`images/${unusedSnapshot.imageSha256}.jpg`)).toBeNull();
  });

  it('compares captures by title and masked Markdown, not link queries, metadata or relative times', async () => {
    const html =
      '<html><head><title>Synthetic evidence</title><meta name="description" content="First"></head><body><h1>Version 123</h1>' +
      '<p>Updated 3 minutes ago</p><a href="/details?session=one">Details</a><img src="/chart.png?sig=one" alt="Chart"></body></html>';
    const first = await capture('noise', T0, { html });
    const noisy = html
      .replace('First', 'Second')
      .replace('3 minutes', '5 minutes')
      .replace('session=one', 'session=two')
      .replace('sig=one', 'sig=two');
    expect(await capture('noise', T0 + HOUR, { html: noisy })).toMatchObject({
      pair: { before: first.latest, after: first.latest },
      captures: 1,
      evidenceEvents: 0,
    });
    const changed = await capture('noise', T0 + 2 * HOUR, { html: noisy.replace('Version 123', 'Version 124') });
    expect(changed).toMatchObject({
      pair: { before: first.latest, after: changed.latest },
      captures: 2,
      evidenceEvents: 1,
    });
    // What is stored stays unmasked: the comparison alone ignores the noise.
    expect((await read('noise', changed.latest)).markdown).toContain('session=two');
  });

  it('keeps checking the ordinary rules when the private bucket fails, leaving that check without capture refs', async () => {
    const check = async (now: number, html: string, outage = false) => {
      const response = await mf.dispatchFetch('https://probe.invalid/check?fixture=outage', {
        method: 'POST',
        body: JSON.stringify({ now, html, outage }),
      });
      expect(response.status, await response.clone().text()).toBe(200);
      return (await response.json()) as {
        outcome: string;
        failure: string | null;
        latest: string;
        changes: { before_evidence: string; after_evidence: string }[];
      };
    };
    const first = await check(T0, page('Synthetic release', '<h1>Version 1</h1><p>Registration is closed.</p>'));
    expect(first).toMatchObject({ outcome: 'unchanged', failure: null });
    const changed = await check(
      T0 + 2 * HOUR,
      page('Synthetic release', '<h1>Version 2</h1><p>Registration is closed.</p>'),
      true,
    );
    expect(changed).toMatchObject({ outcome: 'changed', failure: null, latest: first.latest });
    expect(changed.changes).toEqual([{ before_evidence: first.latest, after_evidence: '' }]);
  });

  it('keeps an owner settings edit during R2 upload from accepting a stale capture', async () => {
    const before = await capture('edit-during-put', T0, { image: JPEG });
    const rejected = await capture('edit-during-put', T0 + HOUR, {
      html: HTML.replace('Version 123', 'Version 124'),
      image: JPEG,
      editDuringPut: true,
    });
    expect(rejected).toMatchObject({ pair: null, latest: before.latest, evidenceEvents: 0 });
    expect((await read('edit-during-put', before.latest)).markdown).toContain('Version 123');
  });

  it('preserves an owner pause made during an evidence upload', async () => {
    await capture('pause-during-put', T0, { image: JPEG });
    const paused = await capture('pause-during-put', T0 + HOUR, {
      html: HTML.replace('Version 123', 'Version 124'),
      image: JPEG,
      pauseDuringPut: true,
    });
    expect(paused.state).toBe('paused');
  });
});

describe('normal Watch pipeline evidence feed', () => {
  it('retains page evidence even when a typed business rule suppresses a change', async () => {
    const client = createHttpClient(WatchUiService, (call) =>
      h.serviceFetch(call.url, {
        method: call.httpMethod,
        ...(call.body === undefined ? {} : { body: call.body, headers: { 'content-type': 'application/json' } }),
      }),
    );
    const uri = 'https://suppressed-evidence.example.com/page';
    h.sites.html(uri, page('Synthetic release', '<h1>Version 1</h1><p>Registration is closed.</p>'));
    await client.createWatch({
      requestId: op(),
      watchId: 'suppressed-evidence',
      watch: {
        displayName: 'Synthetic release',
        uri,
        notifyPolicy: Watch_NotifyPolicy.NONE,
        checkIntervalMinutes: 60,
        source: { html: { includeSelectors: ['main'] } },
        trigger: { textAppears: { text: 'Registration is open' } },
        stability: { skipConfirmation: true },
      },
    });
    await h.run(T0);
    const first = await client.getWatch({ name: 'watches/suppressed-evidence' });
    expect(first.latestSnapshot).toMatch(/^watches\/suppressed-evidence\/snapshots\/[a-z0-9]{16}$/);
    const baseline = await client.pollWatchEvents({ baseline: true });
    h.sites.html(uri, page('Synthetic release', '<h1>Version 2</h1><p>Registration is closed.</p>'));
    await h.clock(T0 + 2 * HOUR);
    await h.run(T0 + 2 * HOUR);
    const evidence = await client.pollWatchEvents({ cursor: baseline.cursor });
    expect(evidence.events).toHaveLength(1);
    const event = evidence.events[0];
    expect(event).toMatchObject({ kind: WatchEvent_Kind.EVIDENCE_CHANGED, beforeSnapshot: first.latestSnapshot });
    expect(event?.afterSnapshot).not.toBe(first.latestSnapshot);
    const changes = await client.listChanges({ parent: first.name });
    expect(changes.changes).toHaveLength(1);
    expect(changes.changes[0]?.state).toBe(Change_State.SUPPRESSED);
    expect(changes.changes[0]?.beforeSnapshot).toBe(first.latestSnapshot);
    expect(changes.changes[0]?.afterSnapshot).toBe(event?.afterSnapshot);
    const captured = await client.getSnapshot({ name: event?.afterSnapshot ?? '' });
    expect(captured.contentAvailable).toBe(true);
    expect(captured.markdown).toContain('# Version 2');
    expect(captured.imageAvailable).toBe(false);
    expect(captured.imageError).toBe('not_recorded');
    await client.pauseWatch({ name: first.name, requestId: op() });
  });

  it('shows a number that fell with the lines and the page of the check its value before is from', async () => {
    const client = createHttpClient(WatchUiService, (call) =>
      h.serviceFetch(call.url, {
        method: call.httpMethod,
        ...(call.body === undefined ? {} : { body: call.body, headers: { 'content-type': 'application/json' } }),
      }),
    );
    const uri = 'https://fallen-rent.example.com/page';
    const name = 'watches/fallen-rent';
    const at = T0 + 10 * HOUR;
    /** The latest snapshot once the page said that rent. */
    const read = async (rent: string, hours: number) => {
      h.sites.html(uri, page('Synthetic flat', `<h1>Synthetic flat</h1><p>The rent is ${rent} yuan.</p>`));
      await h.clock(at + hours * HOUR);
      await h.run(at + hours * HOUR);
      return (await client.getWatch({ name })).latestSnapshot;
    };
    await h.clock(at);
    h.sites.html(uri, page('Synthetic flat', '<h1>Synthetic flat</h1><p>The rent is 3750 yuan.</p>'));
    await client.createWatch({
      requestId: op(),
      watchId: 'fallen-rent',
      watch: {
        displayName: 'Synthetic flat',
        uri,
        notifyPolicy: Watch_NotifyPolicy.NONE,
        checkIntervalMinutes: 60,
        source: { html: { includeSelectors: ['main'] } },
        trigger: { number: { direction: NumberTrigger_Direction.DOWN } },
        stability: { skipConfirmation: true },
      },
    });
    await read('3750', 0);
    const risen = await read('3900', 2);
    const fallen = await read('3850', 4);
    const [change] = (await client.listChanges({ parent: name })).changes;
    expect(change).toMatchObject({
      state: Change_State.CONFIRMED,
      previousValue: '3900',
      currentValue: '3850',
      beforeSnapshot: risen,
      afterSnapshot: fallen,
    });
    expect(change?.diffLines.map(({ text }) => text)).toEqual(['The rent is 3900 yuan.', 'The rent is 3850 yuan.']);
    await client.pauseWatch({ name, requestId: op() });
  });

  it('keeps a capture and its cleanup bounded with 1,000 other-watch evidence rows present', async () => {
    const now = T0 + 4 * HOUR;
    await h.clock(now);
    const uri = 'https://cleanup-evidence.example.com/page';
    h.sites.html(uri, page('Synthetic cleanup', '<p>Version 1 is available.</p>'));
    await h.api.createWatch({
      watchId: 'cleanup-rows',
      requestId: op(),
      watch: {
        displayName: 'Synthetic cleanup',
        uri,
        notifyPolicy: Watch_NotifyPolicy.NONE,
        checkIntervalMinutes: 60,
        stability: { skipConfirmation: true },
      },
    });
    await h.run(now);
    await h.sql(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<999)
      INSERT INTO evidence_snapshots (id,watch_id,created_at,sha,object_key,image_key,ready)
      SELECT printf('other%011d',i),printf('unrelated-%d',i/20),?,'synthetic',printf('captures/unrelated/%d.json',i),'',1 FROM n`,
      now,
    );
    await h.sql(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<18)
      INSERT INTO evidence_snapshots (id,watch_id,created_at,sha,object_key,image_key,ready)
      SELECT printf('%016d',i),'cleanup-rows',?,'synthetic',printf('captures/cleanup-rows/seed-%d.json',i),'',1 FROM n`,
      now - HOUR,
    );
    h.sites.html(uri, page('Synthetic cleanup', '<p>Version 2 is available.</p>'));
    await h.rows();
    const checked = await h.step(now + 2 * HOUR);
    await h.step(now + 2 * HOUR + 1000);
    const rows = await h.rows();
    console.log(
      `evidence rows: read ${String(rows.read)}, wrote ${String(rows.written)} with 1000 unrelated snapshots`,
    );
    expect(checked.outcomes?.['changed']).toBe(1);
    expect(rows.read).toBeLessThan(500);
    expect(rows.written).toBeLessThan(80);
    expect(await h.sql('SELECT count(*) AS n FROM evidence_snapshots WHERE watch_id=?', 'cleanup-rows')).toEqual([
      { n: 20 },
    ]);
    expect(await h.sql("SELECT count(*) AS n FROM evidence_snapshots WHERE watch_id LIKE 'unrelated-%'")).toEqual([
      { n: 1000 },
    ]);
  });
  it('captures an existing HTTP watch once before reusing its legacy validators', async () => {
    const now = T0 + 8 * HOUR;
    await h.clock(now);
    const id = 'legacy-validators';
    const name = `watches/${id}`;
    const uri = 'https://legacy-validators.example.com/page';
    const modified = 'Thu, 01 Oct 2026 00:00:00 GMT';
    h.sites.set(uri, (request) =>
      request.headers.get('if-none-match') === '"stable"' || request.headers.get('if-modified-since') === modified
        ? { status: 304 }
        : {
            headers: { 'content-type': 'text/html', etag: '"stable"', 'last-modified': modified },
            body: page('Synthetic legacy page', '<h1>Stable release</h1><p>Registration is closed.</p>'),
          },
    );
    await h.api.createWatch({
      watchId: id,
      requestId: op(),
      watch: {
        displayName: 'Synthetic legacy page',
        uri,
        notifyPolicy: Watch_NotifyPolicy.NONE,
        checkIntervalMinutes: 60,
        stability: { skipConfirmation: true },
      },
    });
    await h.run(now);
    // Keep the old normalized baseline/validators, with the empty evidence references of a pre-upgrade watch.
    await h.sql('DELETE FROM evidence_snapshots WHERE watch_id=?', id);
    await h.sql("UPDATE snapshots SET evidence_ref='' WHERE watch_id=?", id);
    const [original] = await h.sql<{ baseline_id: number }>('SELECT baseline_id FROM watches WHERE id=?', id);
    expect((await h.api.getWatch({ name })).latestSnapshot).toBe('');
    const client = createHttpClient(WatchUiService, (call) =>
      h.serviceFetch(call.url, {
        method: call.httpMethod,
        ...(call.body === undefined ? {} : { body: call.body, headers: { 'content-type': 'application/json' } }),
      }),
    );
    const baseline = await client.pollWatchEvents({ baseline: true });

    // Enrichment does not bypass the existing minimum spacing, even for an owner-requested check.
    await h.clock(now + 10 * MINUTE);
    await h.api.checkWatch({ name, requestId: op() });
    await h.step(now + 10 * MINUTE);
    expect(h.sites.requestsTo(uri)).toHaveLength(1);
    await h.clock(now + 2 * HOUR);
    await h.run(now + 2 * HOUR);
    const enriched = await h.api.getWatch({ name });
    expect(h.sites.requestsTo(uri).at(-1)?.headers['if-none-match']).toBeUndefined();
    expect(h.sites.requestsTo(uri).at(-1)?.headers['if-modified-since']).toBeUndefined();
    expect(enriched.latestSnapshot).toMatch(/^watches\/legacy-validators\/snapshots\/[a-z0-9]{16}$/);
    expect((await client.getSnapshot({ name: enriched.latestSnapshot })).markdown).toContain('# Stable release');
    expect(await h.sql('SELECT baseline_id FROM watches WHERE id=?', id)).toEqual([original]);
    expect(
      (await client.pollWatchEvents({ cursor: baseline.cursor })).events.filter((event) => event.watch === name),
    ).toEqual([]);

    await h.clock(now + 4 * HOUR);
    await h.run(now + 4 * HOUR);
    expect(h.sites.requestsTo(uri).at(-1)?.headers['if-none-match']).toBe('"stable"');
    expect(h.sites.requestsTo(uri).at(-1)?.headers['if-modified-since']).toBe(modified);
    const unchanged = await h.api.getWatch({ name });
    expect(unchanged.latestSnapshot).toBe(enriched.latestSnapshot);
    expect(unchanged.health?.lastOutcome).toBe(WatchHealth_Outcome.NOT_MODIFIED);
    expect((await h.api.listChanges({ parent: name })).changes).toEqual([]);

    h.sites.html(uri, page('Synthetic legacy page', '<h1>New release</h1><p>Registration is closed.</p>'), {
      etag: '"updated"',
    });
    await h.clock(now + 6 * HOUR);
    await h.run(now + 6 * HOUR);
    const changed = await h.api.getWatch({ name });
    expect(changed.latestSnapshot).not.toBe(enriched.latestSnapshot);
    const changes = (await h.api.listChanges({ parent: name })).changes;
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ beforeSnapshot: '', afterSnapshot: changed.latestSnapshot });
    expect((await client.getSnapshot({ name: changed.latestSnapshot })).markdown).toContain('# New release');
    await h.api.pauseWatch({ name, requestId: op() });
  });
});
