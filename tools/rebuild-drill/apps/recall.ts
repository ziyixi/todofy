/** Recall's Dropbox app folder survives both accounts. The new account still accepts fresh visits before the
 * owner reconnects it. Every visible v1 change in the old feed must have the same identity and bytes afterwards. */
import { createHash, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { RecallUiService } from '@ziyixi/proto/recall/ui/v1/recall_ui_service_pb';
import { expect } from 'vitest';
import { pageIdOf } from '../../../recall/shared/url.ts';
import { FakeDropbox } from '../../../recall/worker/test/runtime/fake-dropbox.ts';
import { statusOf, type AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';
import { DROPBOX_ORIGINS } from '../src/dropbox.ts';
import type { Service } from '../src/outside.ts';

const MINUTE = 60_000;
const folder = new FakeDropbox();
const answer: Service = async (request) => ((await folder.accepts(request)) ? folder.handle(request) : undefined);
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const snapshot = 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA';
const uploadToken = randomUUID();
const exportToken = randomUUID();
const device = randomUUID();
const api = (at: Cloud) => at.client('recall', RecallUiService);
const status = (at: Cloud) => api(at).getServiceStatus({ name: 'serviceStatus' });
const phrases = [
  '合成资料介绍月球环形山。',
  'A synthetic note about trilobites.',
  'Deleted pterodactyl.',
  'A new account awaiting connection.',
  'The next archived batch contains basalt.',
];

interface Cursor {
  readonly feed_id: string;
  readonly synced_seq: number;
  readonly update_time: string;
}

function cursor(): Cursor | undefined {
  const file = folder.files.get('/state.json');
  return file === undefined ? undefined : (JSON.parse(new TextDecoder().decode(file)) as Cursor);
}

interface Feed {
  readonly feed_id: string;
  readonly head_seq: number;
  readonly changes: readonly { readonly seq: number; readonly kind: string }[];
}

async function feed(at: Cloud): Promise<Feed> {
  const result = await at.fetch('recall', '/api/machine/v1/changes?after=0&limit=500', {
    headers: { authorization: 'Bearer ' + exportToken },
  });
  expect(result.status).toBe(200);
  return (await result.json()) as Feed;
}

async function connect(at: Cloud): Promise<void> {
  const { authorizeUrl } = await api(at).connectDropboxBackup({
    name: 'dropboxBackup',
    appKey: folder.appKey,
    requestId: randomUUID(),
  });
  const response = await at.fetch('recall', '/api/dropbox/callback' + folder.approve(authorizeUrl).query);
  expect(response.headers.get('location')).toBe('/settings?dropbox=connected');
}

/** One visit and its captured text, with a one-pixel picture on the first page. */
async function upload(at: Cloud, index: number): Promise<string> {
  const url = (index < 3 ? 'https://notes.example.org/item-' : 'https://fresh.example.net/item-') + String(index);
  const page = { url, page_id: await pageIdOf(url), title: 'Invented page ' + String(index) };
  const ago = (seconds: number) => new Date(at.now - seconds * 1000).toISOString();
  const spans = [{ start_time: ago(60), end_time: ago(10) }];
  const visit = { id: randomUUID(), revision: 1, ...page, focus_spans: spans };
  const document = {
    id: randomUUID(),
    visit_id: visit.id,
    ...page,
    description: '',
    capture_time: ago(40),
    text: phrases[index],
    ...(index === 0 ? { screenshot_webp_base64: snapshot, screenshot_width: 1, screenshot_height: 1 } : {}),
  };
  const batch = {
    version: 'recall-ingest-v1',
    batch_id: randomUUID(),
    sent_time: ago(0),
    device: { device_id: device, label: 'Synthetic device', extension_version: '2026.1010.900', queued_count: 0 },
    items: [
      { kind: 'visit', visit },
      { kind: 'document', document },
    ],
  };
  const response = await at.fetch('recall', '/api/machine/v1/batches', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + uploadToken, 'content-type': 'application/gzip' },
    body: gzipSync(JSON.stringify(batch)),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ accepted_count: 2, rejected: [] });
  return 'pages/' + page.page_id;
}

async function matches(at: Cloud, query: string): Promise<number> {
  return (await api(at).searchPages({ query })).results.length;
}

let old: Feed;
let first: string;
let retired: { name: string; token: string };
const files = new Map<string, string>();

const rebuiltIndex =
  'SQLite rebuilds its physical index over the recovered pages and the newer visit. The search and logical FTS rows are checked.';
const physicalRows =
  'Restored rows use local rowids and reconstruct commit times from the archive day. Every v1 change is compared byte for byte.';

export const recall: AppRebuild = {
  name: 'recall',
  namespace: 'recall',
  bucket: null,
  omitSamples: true,
  lost: {
    STORE: 'Restored blobs stay in the archive. The owner opens text and screenshot from there.',
    'RecallState meta':
      'Local connection, sequence ceiling, cursors and usage are new. The feed ID and settings are checked.',
    'RecallState devices':
      'The early upload supplies a new heartbeat. The original device ID and labels remain in its changes.',
    'RecallState pages': physicalRows,
    'RecallState visits': physicalRows,
    'RecallState documents': physicalRows,
    'RecallState fts_data': rebuiltIndex,
    'RecallState fts_idx': rebuiltIndex,
    'RecallState fts_docsize': rebuiltIndex,
    'RecallState usage': 'Daily read and write budgets belong to the account that spent them.',
    'RecallState requests': 'Short-lived request receipts do not give the rebuilt account authorization.',
    'RecallState archive_blobs': 'A screenshot not used for search is checked against its feed digest on opening.',
  },
  outside: Object.fromEntries(DROPBOX_ORIGINS.map((origin) => [origin, answer])),
  // These synthetic bindings are part of both test releases. Authorization never comes from the archive.
  vars: { INGEST_TOKEN_SHA256: hash(uploadToken), EXPORT_ROUTES: 'on', EXPORT_TOKEN_SHA256: hash(exportToken) },
  newest() {
    const state = cursor();
    return state === undefined ? undefined : { backup: 'state.json', time: Date.parse(state.update_time) };
  },
  async fill(at) {
    await connect(at);
    retired = await api(at).createMachineToken({
      machineToken: { label: 'Synthetic test device' },
      requestId: randomUUID(),
    });
    await api(at).updateSettings({
      settings: { name: 'settings', siteOnlyPatterns: ['bank.example.com'], textRetentionDays: 30 },
      updateMask: { paths: ['site_only_patterns', 'text_retention_days'] },
      requestId: randomUUID(),
    });
    first = await upload(at, 0);
    await upload(at, 1);
    const remove = await upload(at, 2);
    await api(at).deletePage({ name: remove, requestId: randomUUID() });
    expect(await matches(at, '环形山')).toBe(1);
    expect(await matches(at, 'trilobites')).toBe(1);
    expect(await matches(at, 'pterodactyl')).toBe(0);
  },
  async beforeSnapshot(at) {
    old = await feed(at);
    expect(old.changes.map(({ kind }) => kind)).toEqual(['visit', 'document', 'visit', 'document', 'tombstone']);
    expect(cursor()?.feed_id === old.feed_id).toBe(true);
    expect(cursor()?.synced_seq).toBe(old.head_seq);
    for (const [path, bytes] of folder.files)
      if (path.startsWith('/blobs/') || path.startsWith('/changes/')) files.set(path, hash(bytes));
    expect(files.size).toBeGreaterThanOrEqual(4);
    expect(folder.files.has('/settings.json')).toBe(false);
    // A token revoked after the latest archive must not come back with the browsing records.
    await api(at).deleteMachineToken({ name: retired.name, requestId: randomUUID() });
  },
  async early(at) {
    // Local rules apply before and after the archive is connected.
    await api(at).updateSettings({
      settings: { name: 'settings', siteOnlyPatterns: ['local.example.net'], textRetentionDays: 7 },
      updateMask: { paths: ['site_only_patterns', 'text_retention_days'] },
      requestId: randomUUID(),
    });
    await upload(at, 3);
    expect(await matches(at, 'awaiting')).toBe(1);
    expect(await matches(at, 'trilobites')).toBe(0);
  },
  restore: connect,
  async restored(at) {
    const stats = (await statusOf(at, 'recall')).counters;
    const state = await status(at);
    return stats['restoring'] === 0 && state.visitCount === 3 && state.dropboxBackup?.syncedSeq === state.headSeq;
  },
  async works(at) {
    expect((await statusOf(at, 'recall')).counters['restore_unread']).toBe(0);
    expect((await status(at)).machineTokens.some(({ name }) => name === retired.name)).toBe(false);
    const rejected = await at.fetch('recall', '/api/machine/v1/batches', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + retired.token, 'content-type': 'application/gzip' },
      body: gzipSync('{}'),
    });
    expect(rejected.status).toBe(401);
    const current = await feed(at);
    expect(current.feed_id === old.feed_id && current.feed_id === cursor()?.feed_id).toBe(true);
    expect(current.changes).toHaveLength(old.changes.length + 2);
    expect(hash(JSON.stringify(current.changes.slice(0, old.changes.length)))).toBe(hash(JSON.stringify(old.changes)));
    expect(current.changes.slice(old.changes.length).every(({ seq }) => seq > old.head_seq)).toBe(true);
    expect(await matches(at, '环形山')).toBe(1);
    expect(await matches(at, 'trilobites')).toBe(1);
    expect(await matches(at, 'pterodactyl')).toBe(0);
    expect(await matches(at, 'awaiting')).toBe(1);
    const page = await api(at).getPage({ name: first });
    expect(page).toMatchObject({ visitCount: 1, documentCount: 1, textIndexed: true });
    const opened = await api(at).getDocument({ name: page.latestDocument });
    expect(opened.text === phrases[0] && opened.screenshotWebpBase64 === snapshot).toBe(true);
    const settings = await api(at).getSettings({ name: 'settings' });
    expect(
      settings.siteOnlyPatterns.length === 1 &&
        settings.siteOnlyPatterns[0] === 'local.example.net' &&
        settings.textRetentionDays === 7,
    ).toBe(true);
    for (const [path, digest] of files) expect(hash(folder.files.get(path) ?? '')).toBe(digest);
  },
  async afterSnapshot(at) {
    const head = (await status(at)).headSeq;
    await upload(at, 4);
    expect(await matches(at, 'basalt')).toBe(1);
    await at.pass(61 * MINUTE);
    await at.until('the next archive pass', async () => cursor()?.synced_seq === head + 2, 2 * MINUTE);
    expect(cursor()?.feed_id === old.feed_id).toBe(true);
  },
};
