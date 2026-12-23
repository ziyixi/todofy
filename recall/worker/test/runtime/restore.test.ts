// The way back from the archive (../../../docs/design.md §7.3) in workerd: a recall records, archives and is lost; a new
// one connected to the same fake Dropbox folder becomes that feed, and holds the same visits, pages, sites, documents,
// deletions, finds the pages by their texts, opens a text and a picture from the archive, leaves account settings
// to the new account, and goes on writing the same archive without touching what was there. Then what it recorded
// before and while the records came back, a Dropbox that fails on the way, lines and texts that do not read, a second
// folder in between, and an archive that is not the lost one's.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { SettingsSchema } from '@ziyixi/proto/recall/ui/v1/status_pb';
import { DRILL_FIRST_MS, RESTORE_SEQ_GAP } from '../../src/limits.ts';
import { batch, DEVICE, document, page, uuid, visit, WEBP, type ChangePage } from './data.ts';
import { FakeDropbox } from './fake-dropbox.ts';
import { DAY, HOUR, MINUTE, op, SECOND, sha256, startHarness, T0, type Harness, type StepResult } from './harness.ts';

const GUIDE = 'https://docs.example.com/guide/alarms';
const NEWS = 'https://news.example.org/2026/中文搜索';
const DOOMED = 'https://old.example.net/page';
const LONG = 'https://notes.example.net/long';
const PHONE = { device_id: 'aaaaaaaa-0000-4000-8000-000000000002', label: '手机', mobile: true };
/** The old recall's second day, and the time it is lost. */
const NEXT = T0 + DAY;
const LOST = NEXT + 6 * HOUR;
/** The new recall starts here. */
const NEW = LOST + 2 * DAY;

const text = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes);
const span = (start: number, seconds: number) => [[start, start + seconds * SECOND]] as const;
const status = (h: Harness) => h.api.getServiceStatus({ name: 'serviceStatus' });
const found = async (h: Harness, query: string) =>
  (await h.api.searchPages({ query })).results.map(({ title }) => title).sort();

const start = (dropbox: () => FakeDropbox, bindings: Record<string, string | undefined> = {}): Promise<Harness> =>
  startHarness({ bindings, outbound: (request) => dropbox().handle(request) });
/** A new recall has no token but those its owner makes, for this account. */
const NO_SECRETS = { INGEST_TOKEN_SHA256: undefined, EXPORT_TOKEN_SHA256: undefined };

async function connect(h: Harness, dropbox: FakeDropbox): Promise<void> {
  const { authorizeUrl } = await h.api.connectDropboxBackup({
    name: 'dropboxBackup',
    appKey: dropbox.appKey,
    requestId: op(),
  });
  expect((await h.fetch(`/api/dropbox/callback${dropbox.approve(authorizeUrl).query}`)).headers.get('location')).toBe(
    '/settings?dropbox=connected',
  );
}

async function upload(
  h: Harness,
  items: unknown[],
  sentMs: number,
  { token, device }: { token?: string; device?: Partial<typeof DEVICE> & { mobile?: boolean } } = {},
): Promise<void> {
  const response = await h.upload(
    batch(items, { sentMs, ...(device === undefined ? {} : { device }) }),
    token === undefined ? {} : { token },
  );
  expect(response.status, await response.clone().text()).toBe(200);
  expect(await response.json()).toMatchObject({ accepted_count: items.length });
}

/** Runs alarm passes, a second apart, until one leaves no work; answers the last and how many there were. */
async function settle(h: Harness, from: number): Promise<{ readonly last: StepResult; readonly passes: number }> {
  for (let passes = 1; passes < 60; passes++) {
    const last = await h.step(from + passes * SECOND);
    if (last.archive !== 'more') return { last, passes };
  }
  throw new Error('the passes do not end');
}

/** Everything the records are, by what identifies them; only what a restore cannot know is left out. */
async function records(h: Harness): Promise<Record<string, unknown[]>> {
  const pages = `SELECT p.id, p.url, p.url_truncated, p.title, p.host_key, p.first_visit_ms, p.last_visit_ms, p.visit_count,
    p.focus_seconds, p.document_count, p.latest_document, p.latest_capture_ms, p.latest_text_document, p.latest_text_sha256, p.text_indexed FROM pages p ORDER BY p.id`;
  const live = 'JOIN pages p ON p.rowid = r.page_rowid ORDER BY r.id';
  return {
    pages: await h.sql(pages),
    sites: await h.sql(`SELECT * FROM sites ORDER BY host`),
    visits: await h.sql(
      `SELECT r.id, r.seq, p.id AS page, r.device_id, r.device_label, r.url, r.title, r.start_ms, r.end_ms, r.focus_seconds, r.spans FROM visits r ${live}`,
    ),
    documents: await h.sql(
      `SELECT r.id, r.seq, p.id AS page, r.visit, r.device_id, r.capture_ms, r.url, r.title, r.description, r.blob_path, r.sha256, r.stored_bytes,
       r.text_bytes, r.truncated, r.screenshot_path, r.screenshot_sha256, r.screenshot_bytes, r.screenshot_width FROM documents r ${live}`,
    ),
    tombstones: await h.sql(`SELECT * FROM tombstones ORDER BY id`),
    counters: await h.sql(
      `SELECT key, value FROM meta WHERE key IN ('feed_id', 'page_count', 'visit_count', 'document_count', 'indexed_text_bytes') ORDER BY key`,
    ),
  };
}

interface Lost {
  readonly files: ReadonlyMap<string, Uint8Array<ArrayBuffer>>;
  readonly records: Record<string, unknown[]>;
  readonly feed: string;
  readonly head: number;
  /** The token of the browser's extension, and the phone's own. */
  readonly browser: string;
  readonly phone: string;
}

/** Two days of a recall: what it wrote to `dropbox`, and what it held when it was lost. */
async function lostRecall(dropbox: FakeDropbox): Promise<Lost> {
  const h = await start(() => dropbox, NO_SECRETS);
  try {
    await connect(h, dropbox);
    const { token: browser } = await h.api.regenerateMachineToken({ name: 'machineTokens/ingest', requestId: op() });
    const { token: phone, name: phoneToken } = await h.api.createMachineToken({
      machineToken: { label: '手机' },
      requestId: op(),
    });
    await h.api.updateSettings({
      settings: create(SettingsSchema, {
        name: 'settings',
        denylistPatterns: ['private.example.com'],
        siteOnlyPatterns: ['bank.example.org'],
        textRetentionDays: 30,
      }),
      updateMask: { paths: ['denylist_patterns', 'site_only_patterns', 'text_retention_days'] },
      requestId: op(),
    });
    const night = T0 + 21 * HOUR;
    await upload(
      h,
      [
        await visit({ id: uuid(1), url: GUIDE, title: 'Alarm 指南', spans: span(T0 - 10 * MINUTE, 300) }),
        await document({
          id: uuid(2),
          visitId: uuid(1),
          url: GUIDE,
          title: 'Alarm 指南',
          description: '一篇合成的说明',
          captureMs: T0 - 9 * MINUTE,
          text: '合成正文：持久对象的闹钟，旧的一版 keyword-quartz。',
          screenshot: WEBP,
        }),
        await visit({
          id: uuid(3),
          url: 'https://bank.example.org/account/synthetic',
          title: '私人',
          spans: span(T0 - 4 * MINUTE, 30),
        }),
        await visit({ id: uuid(4), url: DOOMED, title: '旧闻', spans: span(T0 - 3 * MINUTE, 60) }),
        await document({
          id: uuid(5),
          visitId: uuid(4),
          url: DOOMED,
          captureMs: T0 - 2.5 * MINUTE,
          text: '要删除的 keyword-quokka。',
        }),
      ],
      T0,
      { token: browser },
    );
    await h.clock(night);
    await upload(h, [await visit({ id: uuid(6), url: LONG, title: '还开着', spans: span(night - HOUR, 600) })], night, {
      token: browser,
    });
    expect(await h.step(night + MINUTE)).toMatchObject({ archive: 'done' });
    // The next day: the open visit grows (its record moves to the new day's file), a second device, a newer text of a
    // page, a picture alone, and a deletion.
    await h.clock(NEXT);
    await upload(
      h,
      [
        await visit({
          id: uuid(6),
          revision: 7,
          url: LONG,
          title: '读完了 ✓',
          spans: [...span(night - HOUR, 600), ...span(night, 1200)],
        }),
        await document({
          id: uuid(7),
          visitId: uuid(6),
          url: LONG,
          title: '读完了 ✓',
          captureMs: night + MINUTE,
          text: '',
          screenshot: WEBP,
        }),
      ],
      NEXT,
      { token: browser },
    );
    await upload(
      h,
      [
        await visit({ id: uuid(8), url: NEWS, title: '用 FTS5 做中文搜索', spans: span(NEXT - HOUR, 90) }),
        await document({
          id: uuid(9),
          visitId: uuid(8),
          url: NEWS,
          title: '用 FTS5 做中文搜索',
          captureMs: NEXT - HOUR + MINUTE,
          text: '全文检索用二元分词处理中文。',
        }),
        await visit({ id: uuid(10), url: GUIDE, title: 'Alarm 指南（新版）', spans: span(NEXT - 30 * MINUTE, 45) }),
        await document({
          id: uuid(11),
          visitId: uuid(10),
          url: GUIDE,
          title: 'Alarm 指南（新版）',
          captureMs: NEXT - 29 * MINUTE,
          text: '合成正文：新的一版 keyword-zephyr。',
        }),
      ],
      NEXT,
      { token: phone, device: PHONE },
    );
    expect(await h.step(NEXT + HOUR)).toMatchObject({ archive: 'done' });
    const { pageId } = await page(DOOMED);
    await h.api.deletePage({ name: `pages/${pageId}`, requestId: op() });
    await h.api.deleteMachineToken({ name: phoneToken, requestId: op() });
    expect(await h.step(LOST)).toMatchObject({ archive: 'done' });
    const feed = (await h.sql<{ value: string }>(`SELECT value FROM meta WHERE key = 'feed_id'`))[0]?.value ?? '';
    const { headSeq } = await status(h);
    return { files: new Map(dropbox.files), records: await records(h), feed, head: headSeq, browser, phone };
  } finally {
    await h.dispose();
  }
}

describe('a new recall connected to the archive of a lost one', () => {
  const dropbox = new FakeDropbox();
  let lost: Lost;
  let h: Harness;
  beforeAll(async () => {
    lost = await lostRecall(dropbox);
    h = await start(() => dropbox, NO_SECRETS);
    await h.clock(NEW);
  });
  afterAll(async () => {
    await h.dispose();
  });

  it('checks the v1 archive before adopting its feed and keeps settings local', async () => {
    expect((await h.upload(batch([], { sentMs: NEW }), { token: lost.browser })).status).toBe(503);
    await connect(h, dropbox);
    dropbox.calls.length = 0;
    expect(await h.step(NEW)).toMatchObject({ archive: 'more', next: NEW + SECOND });
    expect(dropbox.calls.map((call) => [call.endpoint, call.path])).toEqual([
      ['/2/files/download', '/state.json'],
      ['/2/files/download', '/VERSION'],
    ]);
    expect((await status(h)).dropboxBackup).toMatchObject({ connected: true, errorCode: 'archive_restoring' });
    expect((await h.opsStatus())['counters']).toMatchObject({ restoring: 1, restore_unread: 0 });
    expect(lost.files.has('/settings.json')).toBe(false);
    expect(await h.api.getSettings({ name: 'settings' })).toMatchObject({
      denylistPatterns: [],
      siteOnlyPatterns: [],
      textRetentionDays: 7,
    });
  });

  it('holds the same records, writes nothing over the archive, and says nothing private', async () => {
    dropbox.calls.length = 0;
    const { last } = await settle(h, NEW);
    expect(last).toMatchObject({ archive: 'done', code: 'ok' });
    expect(await records(h)).toEqual(lost.records);
    // The feed continues above everything the lost one had handed out.
    const uploads = dropbox.callsTo('/2/files/upload').map(({ path }) => path);
    expect(uploads).toEqual(['/state.json']);
    for (const [path, bytes] of lost.files)
      if (path !== '/state.json') expect(text(dropbox.files.get(path)), path).toBe(text(bytes));
    expect(JSON.parse(text(dropbox.files.get('/state.json')))).toMatchObject({
      feed_id: lost.feed,
      synced_seq: lost.head + RESTORE_SEQ_GAP,
    });
    const shown = await status(h);
    expect(shown.dropboxBackup).toMatchObject({ errorCode: '', pendingCount: 0 });
    expect(lost.records['visits']).toHaveLength(5);
    expect(shown).toMatchObject({ archivedTextCount: 4, documentCount: 4, visitCount: 5, recentErrorCodes: [] });
    expect(shown.oldestIndexedTextTime).toBeUndefined();
    expect(shown.devices.map(({ deviceId, label, mobile }) => [deviceId, label, mobile]).sort()).toEqual([
      [DEVICE.device_id, DEVICE.label, false],
      // v1 records a device label but no device type. Its next upload supplies that.
      [PHONE.device_id, PHONE.label, false],
    ]);
    expect((await h.opsStatus())['counters']).toMatchObject({ restoring: 0, restore_unread: 0 });
    expect(h.logs.join('\n')).not.toMatch(/example|指南|keyword/u);
  });

  it('finds pages by their words, and opens a text and a picture from the archive', async () => {
    expect(await found(h, 'keyword-zephyr')).toEqual(['Alarm 指南（新版）']);
    expect(await found(h, '二元分词')).toEqual(['用 FTS5 做中文搜索']);
    // As before: a page is found by its latest text, a deleted one never.
    expect(await found(h, 'keyword-quartz')).toEqual([]);
    expect(await found(h, 'keyword-quokka')).toEqual([]);
    const { pageId } = await page(GUIDE);
    const opened = await h.api.getDocument({ name: `pages/${pageId}/documents/${uuid(2)}` });
    expect(opened).toMatchObject({ text: '合成正文：持久对象的闹钟，旧的一版 keyword-quartz。', contentError: '' });
    expect(Object.values(opened)).toContain(WEBP);
  });

  it('goes on where the lost one stopped: the open visit grows, a new text comes, and only their day is written', async () => {
    const now = NEW + HOUR;
    await h.clock(now);
    const head = (await status(h)).headSeq;
    expect((await h.upload(batch([], { sentMs: now }), { token: lost.browser })).status).toBe(503);
    const { token } = await h.api.regenerateMachineToken({ name: 'machineTokens/ingest', requestId: op() });
    const earlier = {
      id: uuid(2),
      visitId: uuid(1),
      url: GUIDE,
      title: 'Alarm 指南',
      captureMs: T0 - 9 * MINUTE,
      screenshot: WEBP,
    };
    const oldText = '合成正文：持久对象的闹钟，旧的一版 keyword-quartz。';
    // A non-indexed archived text has a gzip digest. An exact replay is harmless, different bytes of the same length conflict.
    await upload(h, [await document({ ...earlier, text: oldText })], now, { token });
    const revised = await document({ ...earlier, text: oldText.replace('quartz', 'cobalt') });
    const conflict = await h.upload(batch([revised], { sentMs: now }), { token });
    expect(await conflict.json()).toMatchObject({
      accepted_count: 0,
      rejected: [{ id: uuid(2), reason: 'id_conflict' }],
    });
    await upload(
      h,
      [
        await visit({ id: uuid(6), revision: 8, url: LONG, title: '又读了一遍', spans: span(now - HOUR, 1800) }),
        // Sent again: the lost recall had taken both, its answer never came back.
        await visit({ id: uuid(20), url: GUIDE, title: 'Alarm 指南（新版）', spans: span(now - 10 * MINUTE, 60) }),
        await document({
          id: uuid(9),
          visitId: uuid(8),
          url: NEWS,
          title: '用 FTS5 做中文搜索',
          captureMs: NEXT - HOUR + MINUTE,
          text: '全文检索用二元分词处理中文。',
        }),
        await document({
          id: uuid(21),
          visitId: uuid(20),
          url: GUIDE,
          title: 'Alarm 指南（新版）',
          captureMs: now - 9 * MINUTE,
          text: '重建之后的 keyword-basalt。',
        }),
      ],
      now,
      { token },
    );
    dropbox.calls.length = 0;
    expect((await settle(h, now)).last).toMatchObject({ archive: 'done' });
    expect(dropbox.callsTo('/2/files/upload').map(({ path }) => path)).toEqual([
      `/blobs/2026/10/${uuid(21)}.txt.gz`,
      `/changes/${new Date(now).toISOString().slice(0, 10).replaceAll('-', '/')}.jsonl`,
      '/state.json',
    ]);
    expect(await found(h, 'keyword-basalt')).toEqual(['Alarm 指南（新版）']);
    expect(await h.sql(`SELECT revision, title, focus_seconds FROM visits WHERE id = ?`, uuid(6))).toEqual([
      { revision: 8, title: '又读了一遍', focus_seconds: 1800 },
    ]);
    expect((await status(h)).headSeq).toBe(head + 3);
  });

  it('passes the monthly read-back over the days and blobs that came back', async () => {
    dropbox.calls.length = 0;
    expect(await h.step(NEW + HOUR + DRILL_FIRST_MS + MINUTE)).toMatchObject({ archive: 'done', drill: 'ok' });
    expect(dropbox.callsTo('/2/files/download').some(({ path }) => path?.startsWith('/blobs/'))).toBe(true);
  });
});

describe('a new recall that has records of its own', () => {
  const dropbox = new FakeDropbox();
  let lost: Lost;
  beforeAll(async () => {
    lost = await lostRecall(dropbox);
  });

  it.each([7, 14])('never grants access from archive metadata or relaxes a local %i-day window', async (window) => {
    const folder = new FakeDropbox();
    for (const [path, bytes] of lost.files) folder.files.set(path, bytes);
    const secret = { digest: sha256(lost.browser), created_ms: T0, previous: null, previous_until_ms: null };
    const named = { id: uuid(55), label: 'stale', digest: sha256(lost.phone), created_ms: T0 };
    folder.files.set(
      '/settings.json',
      new TextEncoder().encode(
        JSON.stringify({
          version: 'recall-settings-v1',
          meta: {
            token_ingest: JSON.stringify(secret),
            token_export: JSON.stringify(secret),
            token_label_ingest: 'stale',
            token_devices: JSON.stringify([named]),
            denylist: '[]',
            denylist_site_only: '[]',
            text_retention_days: 'off',
            feed_id: uuid(57),
            seq: '1',
            archive_seq: '1',
          },
          patterns: [],
          siteOnly: [],
          days: null,
          mobile: [false, {}, 'not-an-id'],
        }),
      ),
    );
    const h = await start(() => folder, NO_SECRETS);
    try {
      await h.clock(NEW);
      const { token } = await h.api.regenerateMachineToken({ name: 'machineTokens/ingest', requestId: op() });
      await h.api.updateSettings({
        settings: create(SettingsSchema, {
          name: 'settings',
          denylistPatterns: ['hidden.example.net'],
          siteOnlyPatterns: ['bank.example.com'],
          textRetentionDays: window,
        }),
        updateMask: { paths: ['denylist_patterns', 'site_only_patterns', 'text_retention_days'] },
        requestId: op(),
      });
      await connect(h, folder);
      expect((await settle(h, NEW)).last.archive).toBe('done');
      expect((await h.upload(batch([], { sentMs: NEW }), { token })).status).toBe(200);
      for (const old of [lost.browser, lost.phone])
        expect((await h.upload(batch([], { sentMs: NEW }), { token: old })).status).toBe(401);
      expect((await h.changes('?after=0', lost.browser)).status).toBe(503);
      expect(await h.sql("SELECT key FROM meta WHERE key LIKE 'token_%' ORDER BY key")).toEqual([
        { key: 'token_ingest' },
      ]);
      expect(await h.api.getSettings({ name: 'settings' })).toMatchObject({
        denylistPatterns: ['hidden.example.net'],
        siteOnlyPatterns: ['bank.example.com'],
        textRetentionDays: window,
      });
      expect((await status(h)).headSeq).toBeGreaterThan(lost.head);
      expect(folder.calls.some(({ path }) => path === '/settings.json')).toBe(false);
    } finally {
      await h.dispose();
    }
  });

  it('recovers v1 with only the original archive files', async () => {
    const folder = new FakeDropbox();
    for (const [path, bytes] of lost.files) folder.files.set(path, bytes);
    const h = await start(() => folder, NO_SECRETS);
    try {
      await h.clock(NEW);
      await connect(h, folder);
      expect((await settle(h, NEW)).last.archive).toBe('done');
      expect(await found(h, '二元分词')).toEqual(['用 FTS5 做中文搜索']);
      expect(JSON.parse(text(folder.files.get('/state.json')))).toMatchObject({ feed_id: lost.feed });
      expect([...folder.files.keys()].sort()).toEqual([...lost.files.keys()].sort());
      expect((await h.upload(batch([], { sentMs: NEW }), { token: lost.phone })).status).toBe(503);
    } finally {
      await h.dispose();
    }
  });

  it('never overwrites an incompatible archive version', async () => {
    const folder = new FakeDropbox();
    for (const [path, bytes] of lost.files) folder.files.set(path, bytes);
    folder.files.set('/VERSION', new TextEncoder().encode('different-format\n'));
    const h = await start(() => folder, NO_SECRETS);
    try {
      await h.clock(NEW);
      await connect(h, folder);
      expect((await h.step(NEW)).archive).toBe('retry');
      expect((await status(h)).dropboxBackup?.errorCode).toBe('dropbox_other_feed');
      expect(folder.callsTo('/2/files/upload')).toHaveLength(0);
      expect((await status(h)).visitCount).toBe(0);
    } finally {
      await h.dispose();
    }
  });

  it('keeps them, numbered above the archive, with uploads and a deletion while the older ones come back', async () => {
    const h = await start(() => dropbox);
    try {
      await h.clock(NEW);
      const { token: own } = await h.api.regenerateMachineToken({ name: 'machineTokens/ingest', requestId: op() });
      await upload(
        h,
        [
          // The page and the visit the lost recall knew, further on; and a page of its own.
          await visit({ id: uuid(6), revision: 9, url: LONG, title: '重建后', spans: span(NEW - HOUR, 2400) }),
          await visit({ id: uuid(30), url: 'https://example.com/own', title: '自己的', spans: span(NEW - MINUTE, 20) }),
        ],
        NEW,
      );
      await connect(h, dropbox);
      expect(await h.step(NEW)).toMatchObject({ archive: 'more' });
      // The records are not back yet: a page is read again, another is deleted for the second time.
      await upload(
        h,
        [
          await visit({ id: uuid(31), url: GUIDE, title: 'Alarm 指南（重读）', spans: span(NEW - 2 * MINUTE, 40) }),
          await visit({ id: uuid(32), url: NEWS, title: '用 FTS5 做中文搜索', spans: span(NEW - 2 * MINUTE, 40) }),
        ],
        NEW,
        { token: own },
      );
      const news = `pages/${(await page(NEWS)).pageId}`;
      await h.api.deletePage({ name: news, requestId: op() });
      expect((await settle(h, NEW)).last).toMatchObject({ archive: 'done', code: 'ok' });
      const { pageId } = await page(GUIDE);
      expect(await h.api.getPage({ name: `pages/${pageId}` })).toMatchObject({
        title: 'Alarm 指南（重读）',
        visitCount: 3,
        documentCount: 2,
      });
      expect(await found(h, 'keyword-zephyr')).toEqual(['Alarm 指南（重读）']);
      expect(await found(h, '二元分词')).toEqual([]);
      expect(await h.sql(`SELECT revision, focus_seconds FROM visits WHERE id = ?`, uuid(6))).toEqual([
        { revision: 9, focus_seconds: 2400 },
      ]);
      // Local authorization remains valid. The old phone must be authorized again.
      expect((await h.upload(batch([], { sentMs: NEW }), { token: own })).status).toBe(200);
      expect((await h.upload(batch([], { sentMs: NEW }), { token: lost.phone })).status).toBe(401);
      const changes = await (await h.changes('?after=0&limit=500')).json<ChangePage>();
      expect(changes.feed_id).toBe(lost.feed);
      const seqs = new Map(changes.changes.map(({ id, seq }) => [id, seq]));
      expect(seqs.get(`visits/${uuid(1)}`)).toBeLessThanOrEqual(lost.head);
      expect(seqs.get(`visits/${uuid(30)}`)).toBe(lost.head + RESTORE_SEQ_GAP + 2);
      expect(new Set(seqs.values()).size).toBe(changes.changes.length);
      // What a reader of the archive gets now is what this recall holds.
      const today = `/changes/${new Date(NEW).toISOString().slice(0, 10).replaceAll('-', '/')}.jsonl`;
      expect(text(dropbox.files.get(today)).trimEnd().split('\n')).toHaveLength(4);
    } finally {
      await h.dispose();
    }
  });
});

describe('a restore that meets trouble', () => {
  it('keeps the same site time range as its surviving visits after deleting either end', async () => {
    const h = await startHarness();
    try {
      await h.clock(NEW);
      const urls = ['first', 'kept', 'last'].map((path) => 'https://notes.example.net/' + path);
      await upload(
        h,
        await Promise.all(
          urls.map((url, index) =>
            visit({
              id: uuid(100 + index),
              url,
              spans: span(NEW - (3 - index) * MINUTE, 20),
            }),
          ),
        ),
        NEW,
      );
      for (const path of ['first', 'last']) {
        const { pageId } = await page('https://notes.example.net/' + path);
        await h.api.deletePage({ name: 'pages/' + pageId, requestId: op() });
      }
      const site = await h.api.getSite({ name: 'sites/notes.example.net' });
      const kept = await h.api.getPage({ name: 'pages/' + (await page('https://notes.example.net/kept')).pageId });
      expect(site).toMatchObject({
        visitCount: 1,
        focusSeconds: 20,
        firstVisitTime: kept.firstVisitTime,
        lastVisitTime: kept.lastVisitTime,
      });
    } finally {
      await h.dispose();
    }
  });

  it('goes on after Dropbox fails, and past lines and texts that do not read', async () => {
    const dropbox = new FakeDropbox();
    const lost = await lostRecall(dropbox);
    const day = '/changes/2026/10/10.jsonl';
    const broken = `${text(dropbox.files.get(day))}{"seq":\n{"seq":900,"id":"stars/${uuid(40)}","kind":"star","event_time":"2026-10-10T01:00:00Z","blobs":[]}\n`;
    dropbox.files.set(day, new TextEncoder().encode(broken));
    dropbox.files.delete(`/blobs/2026/10/${uuid(9)}.txt.gz`);
    const h = await start(() => dropbox, NO_SECRETS);
    try {
      await h.clock(NEW);
      await connect(h, dropbox);
      await h.step(NEW);
      dropbox.failNext('/2/files/download', () => new Response('', { status: 503 }));
      expect(await h.step(NEW + SECOND)).toMatchObject({ archive: 'retry', next: NEW + SECOND + MINUTE });
      expect((await status(h)).dropboxBackup?.errorCode).toBe('dropbox_unavailable');
      expect((await settle(h, NEW + 2 * MINUTE)).last).toMatchObject({ archive: 'done' });
      const { visits, documents } = await records(h);
      expect([visits, documents]).toEqual([lost.records['visits'], lost.records['documents']]);
      expect((await h.opsStatus())['counters']).toMatchObject({ restoring: 0, restore_unread: 3 });
      expect((await status(h)).recentErrorCodes).toContain('archive_unread');
      expect(await found(h, 'keyword-zephyr')).toEqual(['Alarm 指南（新版）']);
      // The page is still there by its title; its text says that the archive lacks it.
      expect(await found(h, 'FTS5')).toEqual(['用 FTS5 做中文搜索']);
      const { pageId } = await page(NEWS);
      expect(await h.api.getDocument({ name: `pages/${pageId}/documents/${uuid(9)}` })).toMatchObject({
        text: '',
        contentError: 'archive_missing',
      });
    } finally {
      await h.dispose();
    }
  });

  it('waits for the folder it reads from when the owner connects another one in between', async () => {
    const first = new FakeDropbox();
    const lost = await lostRecall(first);
    let dropbox = first;
    const h = await start(() => dropbox, NO_SECRETS);
    try {
      await h.clock(NEW);
      await connect(h, dropbox);
      expect(await h.step(NEW)).toMatchObject({ archive: 'more' });
      await h.api.disconnectDropboxBackup({ name: 'dropboxBackup', requestId: op() });
      dropbox = new FakeDropbox('otherappkey2');
      await connect(h, dropbox);
      expect(await h.step(NEW + MINUTE)).toMatchObject({ archive: 'retry' });
      expect((await status(h)).dropboxBackup?.errorCode).toBe('restore_other_folder');
      expect(dropbox.files.size).toBe(0);
      await h.api.disconnectDropboxBackup({ name: 'dropboxBackup', requestId: op() });
      dropbox = first;
      await connect(h, dropbox);
      expect((await settle(h, NEW + HOUR)).last).toMatchObject({ archive: 'done' });
      expect(await records(h)).toEqual(lost.records);
    } finally {
      await h.dispose();
    }
  });

  it('leaves an archive alone that went on after this recall began', async () => {
    const dropbox = new FakeDropbox();
    const lost = await lostRecall(dropbox);
    const h = await start(() => dropbox);
    try {
      // It got its first upload while the other recall was still writing.
      await h.clock(NEXT);
      await upload(
        h,
        [await visit({ id: uuid(50), url: GUIDE, title: '自己的', spans: span(NEXT - MINUTE, 20) })],
        NEXT,
      );
      await h.clock(NEW);
      await connect(h, dropbox);
      expect(await h.step(NEW)).toMatchObject({ archive: 'retry' });
      expect((await status(h)).dropboxBackup?.errorCode).toBe('dropbox_other_feed');
      expect([...dropbox.files.keys()]).toEqual([...lost.files.keys()]);
      expect((await status(h)).visitCount).toBe(1);
    } finally {
      await h.dispose();
    }
  });
});
