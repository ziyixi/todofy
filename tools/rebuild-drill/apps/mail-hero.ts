/**
 * Mail Hero: mails, their files and their deliveries in every state. The service the mails go to is outside the account
 * and lives on, so it is the witness of what a restored Mail Hero sends: what it had taken must never come again, and
 * what still waited comes once, as the same event.
 */
import { createHash, randomUUID } from 'node:crypto';
import { Delivery_State } from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import { Endpoint_AuthType } from '@ziyixi/proto/mailhero/ui/v2/endpoint_pb';
import { MailHeroUiService } from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import { ReceiveMode } from '@ziyixi/proto/mailhero/ui/v2/message_pb';
import { expect } from 'vitest';
import { statusOf, type AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';

const MINUTE = 60_000;
const HOOKS = 'https://hooks.example.com';
const PICTURE = Buffer.from(Array.from({ length: 5000 }, (_, index) => (index * 7) % 256));
const LONG = 'Ein langer Text über Äpfel, 一封很长的信。\r\n'.repeat(900);

const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const api = (account: Cloud) => account.client('mail-hero', MailHeroUiService);

/** A request the outside service got: from which account, for which event, with which bytes and credential. */
interface Seen {
  readonly account: 'old' | 'new';
  readonly canary: boolean;
  readonly path: string;
  readonly event: string;
  readonly body: string;
  readonly credential: string;
}
const seen: Seen[] = [];
let account: Seen['account'] = 'old';
/** `/flaky` answers 503 until it is healed. */
let healed = false;

async function hooks(request: Request): Promise<Response> {
  const path = new URL(request.url).pathname;
  const bytes = new Uint8Array(await request.arrayBuffer());
  const payload = JSON.parse(new TextDecoder().decode(bytes)) as { canary?: unknown };
  seen.push({
    account,
    canary: payload.canary !== undefined,
    path,
    event: request.headers.get('idempotency-key') ?? '',
    body: sha256(bytes),
    credential: sha256(request.headers.get('authorization') ?? ''),
  });
  if (path === '/refuses') return new Response('no', { status: 400 });
  return new Response(null, { status: path === '/flaky' && !healed ? 503 : 204 });
}

const encoded = (text: string): string => `=?utf-8?B?${Buffer.from(text).toString('base64')}?=`;

function raw(subject: string, body: readonly string[]): string {
  return [
    `From: ${encoded('Zoë Müller 张三')} <sender@example.net>`,
    'To: inbox@example.com',
    `Subject: ${encoded(subject)}`,
    `Message-ID: <${sha256(subject).slice(0, 16)}@example.net>`,
    'Date: Mon, 21 Dec 2026 10:00:00 +0000',
    ...body,
    '',
  ].join('\r\n');
}
const plain = (text: string): string[] => [
  'Content-Type: text/plain; charset=utf-8',
  'Content-Transfer-Encoding: 8bit',
  '',
  text,
];
const base64 = (bytes: Buffer): string => bytes.toString('base64').replace(/.{76}/gu, '$&\r\n');
const attachment = (name: string, type: string, bytes: Buffer): string[] => [
  '--mixed',
  `Content-Type: ${type}; name="${encoded(name)}"`,
  `Content-Disposition: attachment; filename="${encoded(name)}"`,
  'Content-Transfer-Encoding: base64',
  '',
  base64(bytes),
];
const RICH = [
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary=mixed',
  '',
  '--mixed',
  'Content-Type: text/html; charset=utf-8',
  'Content-Transfer-Encoding: 8bit',
  '',
  '<h1>Rechnung</h1><p>金额：<b>12 €</b></p>',
  ...attachment('照片.png', 'image/png', PICTURE),
  ...attachment('notes.csv', 'text/csv', Buffer.from('name,wert\r\nÄpfel,3\r\n')),
  '--mixed--',
];

const receive = async (to: Cloud, mail: string): Promise<void> => {
  const message = { from: 'sender@example.net', to: 'inbox@example.com', raw: Buffer.from(mail).toString('base64') };
  expect(await to.call({ worker: 'mail-hero', entrypoint: 'ServiceTestControl' }, 'receiveMail', message)).toBeNull();
};

const deliveries = async (from: Cloud) => (await api(from).listDeliveries({ pageSize: 100 })).deliveries;
const messages = async (from: Cloud) => (await api(from).listMessages({ pageSize: 100 })).messages;
const messageOf = async (from: Cloud, subject: string) => {
  const found = (await messages(from)).find((message) => message.subject === subject);
  if (found === undefined) throw new Error(`no mail ${subject}`);
  return found;
};
const deliveryOf = async (from: Cloud, subject: string) =>
  (await deliveries(from)).find((delivery) => delivery.subject === subject);

/** Lets the account work until the newest delivery of the mail is in `state`. */
const reached = (at: Cloud, subject: string, state: Delivery_State): Promise<void> =>
  at.until(
    `${subject}: state ${String(state)}`,
    async () => (await deliveryOf(at, subject))?.state === state,
    5 * MINUTE,
  );

const createEndpoint = async (at: Cloud, path: string, authType: Endpoint_AuthType, credential: string) =>
  (
    await api(at).createEndpoint({
      endpoint: { displayName: `Ziel ${path} 目标`, uri: `${HOOKS}${path}`, authType, credential, ratePerMinute: 30 },
      requestId: randomUUID(),
    })
  ).name;

async function pause(at: Cloud, name: string, paused: boolean): Promise<void> {
  const { etag } = await api(at).getEndpoint({ name });
  await api(at).updateEndpoint({ endpoint: { name, etag, paused }, updateMask: { paths: ['paused', 'etag'] } });
}

async function forwardTo(at: Cloud, currentEndpoint: string): Promise<void> {
  const { etag } = await api(at).getSettings({ name: 'settings' });
  await api(at).updateSettings({
    settings: { name: 'settings', etag, mode: ReceiveMode.FORWARD, currentEndpoint },
    updateMask: { paths: ['mode', 'current_endpoint', 'etag'] },
  });
}

/** Content for a year, originals for a quarter. */
async function keepFor(at: Cloud): Promise<void> {
  const policy = {
    rawRetentionDays: 90,
    contentRetentionDays: 365,
    ledgerRetentionDays: 730,
    resolvedRetentionDays: 400,
  };
  const { etag, confirmationToken } = await api(at).previewRetentionPolicy({ name: 'settings', ...policy });
  await api(at).updateSettings({
    settings: { name: 'settings', etag, ...policy },
    updateMask: {
      paths: [
        'raw_retention_days',
        'content_retention_days',
        'ledger_retention_days',
        'resolved_retention_days',
        'etag',
      ],
    },
    retentionConfirmation: confirmationToken,
  });
}

const parsed = (at: Cloud, count: number): Promise<void> =>
  at.until(
    `${String(count)} mails are read`,
    async () => (await messages(at)).filter(({ snippet }) => snippet !== '').length >= count,
    5 * MINUTE,
  );

const BEARER = 'x'.repeat(40);
/** Preserve each event, including a resend with the same subject. */
interface Frozen {
  readonly subject: string;
  readonly name: string;
  readonly state: Delivery_State;
  readonly attemptCount: number;
  readonly bodySha256: string;
}
const frozen: Frozen[] = [];
/** Held back by a paused target when the account ends: one never tried, one that failed once. */
const HELD = ['wartet 等待', 'later'];

/** Mail Hero takes mail: it knows that there is nothing to restore, or it is restored. */
const open = async (at: Cloud): Promise<boolean> => !(await statusOf(at, 'mail-hero')).modes['maintenance'];

async function fill(at: Cloud): Promise<void> {
  await at.until('Mail Hero takes mail', () => open(at), MINUTE);
  await receive(at, raw('archived only', plain('Kept, sent to nobody.')));
  await receive(at, raw('sent by hand', plain('First kept, then sent.')));
  await receive(at, raw('cleared', plain('Its content is deleted.')));
  await parsed(at, 3);
  const consumer = await createEndpoint(at, '/mail', Endpoint_AuthType.BEARER, BEARER);
  const refuses = await createEndpoint(at, '/refuses', Endpoint_AuthType.BASIC, 'user:old');
  const { etag } = await api(at).getEndpoint({ name: refuses });
  await api(at).rotateEndpointCredential({ name: refuses, credential: 'user:geheim', etag });
  const flaky = await createEndpoint(at, '/flaky', Endpoint_AuthType.BEARER, BEARER);
  await keepFor(at);

  const cleared = await messageOf(at, 'cleared');
  await api(at).clearMessageContent({ name: cleared.name, etag: cleared.etag, requestId: randomUUID() });
  const archived = await messageOf(at, 'archived only');
  await api(at).updateMessage({
    message: { name: archived.name, etag: archived.etag, read: true },
    updateMask: { paths: ['read', 'etag'] },
  });
  const { name } = await messageOf(at, 'sent by hand');
  await api(at).sendMessage({ name, endpoint: consumer, requestId: randomUUID() });
  await reached(at, 'sent by hand', Delivery_State.DELIVERED);

  await forwardTo(at, consumer);
  await receive(at, raw('Rechnung 发票', RICH));
  await receive(at, raw('long', plain(LONG)));
  await receive(at, raw('long', plain(LONG)));
  await reached(at, 'Rechnung 发票', Delivery_State.DELIVERED);
  await reached(at, 'long', Delivery_State.DELIVERED);
  const long = await deliveryOf(at, 'long');
  await api(at).resendDelivery({
    name: long?.name ?? '',
    endpoint: consumer,
    messageEtag: (await messageOf(at, 'long')).etag,
    requestId: randomUUID(),
  });
  await reached(at, 'long', Delivery_State.DELIVERED);

  await forwardTo(at, refuses);
  await receive(at, raw('refused', plain('The target does not take it.')));
  await reached(at, 'refused', Delivery_State.FAILED);

  await forwardTo(at, flaky);
  await receive(at, raw('later', plain('The target is down.')));
  await reached(at, 'later', Delivery_State.RETRY_WAIT);
  await pause(at, flaky, true);
  await receive(at, raw('wartet 等待', plain('The target is paused.')));
  await receive(at, raw('cancelled', plain('The owner stops it.')));
  await reached(at, 'cancelled', Delivery_State.PENDING);
  await reached(at, 'wartet 等待', Delivery_State.PENDING);
  await api(at).cancelDelivery({ name: (await deliveryOf(at, 'cancelled'))?.name ?? '', requestId: randomUUID() });
  await forwardTo(at, consumer);

  for (const { subject, name: delivery, state, attemptCount } of await deliveries(at)) {
    const { bodySha256 } = await api(at).getDeliveryPayload({ name: `${delivery}/payload` });
    frozen.push({ subject, name: delivery, state, attemptCount, bodySha256 });
  }
}

/** A snapshot is complete with its manifest; a day has one, made at 04:17 UTC, unless the owner asks for more. */
function newest(keys: readonly string[]): { readonly backup: string; readonly time: number } | undefined {
  const manifest = keys
    .filter((key) => /^snapshots-v2\/[^/]+\/[^/]+\/manifest\.json$/u.test(key))
    .sort()
    .at(-1);
  if (manifest === undefined) return undefined;
  const backup = manifest.slice(0, -'manifest.json'.length);
  return { backup, time: Date.parse(`${backup.split('/')[1] ?? ''}T04:17:00Z`) };
}

async function sameDeliveries(at: Cloud): Promise<void> {
  const now = await deliveries(at);
  expect(now).toHaveLength(frozen.length);
  for (const was of frozen) {
    const { subject } = was;
    const found = now.find(({ name }) => name === was.name);
    expect(found, subject).toMatchObject({ subject, state: was.state, attemptCount: was.attemptCount });
    const { body, bodySha256 } = await api(at).getDeliveryPayload({ name: `${was.name}/payload` });
    expect([bodySha256, sha256(body)], subject).toEqual([was.bodySha256, was.bodySha256]);
  }
}

async function sameFiles(at: Cloud): Promise<void> {
  const rich = await messageOf(at, 'Rechnung 发票');
  const { html, attachments } = await api(at).getMessageContent({ name: `${rich.name}/content` });
  expect(html).toContain('金额：<b>12 €</b>');
  const picture = attachments.find(({ filename }) => filename === '照片.png');
  const download = await at.fetch('mail-hero', picture?.downloadUri ?? '');
  expect(sha256(new Uint8Array(await download.arrayBuffer()))).toBe(sha256(PICTURE));
  const original = await at.fetch('mail-hero', rich.rawDownloadUri);
  expect(await original.text()).toBe(raw('Rechnung 发票', RICH));
  const { messages: found } = await api(at).listMessages({ filter: 'Äpfel' });
  expect(found.map(({ subject }) => subject)).toContain('long');
}

const CLOCK = "the time of a last run or look; every row is there, with the new account's own times";
const LEDGER = 'counted again from the files that came back; a file that is deleted has no row any more';
const COPYING = 'how far the lost account was with its snapshots and their copies';
const lost = {
  'DB app_settings': CLOCK,
  'DB maintenance': CLOCK,
  'DB alerts': CLOCK,
  'MailCoordinator control': CLOCK,
  'MailCoordinator ops_job_runs': CLOCK,
  'MailCoordinator intake_clock': 'since when this account waits for mail',
  'MailCoordinator ingest_uploads': 'uploads that are over: the message, its receipt and its file say the same',
  'MailCoordinator capacity_allocations': LEDGER,
  'MailCoordinator capacity_totals': LEDGER,
  'MailCoordinator capacity_bootstrap': LEDGER,
  BACKUP_STORE: "the snapshots themselves; the new account takes its own, and the lost one's stay in Dropbox",
  'MailCoordinator backup_control': COPYING,
  'MailCoordinator backup_blocks': COPYING,
  'MailCoordinator native_backup_control': COPYING,
  'MailCoordinator kv:second_copy_newest': COPYING,
  'MailCoordinator kv:second_copy_retention': COPYING,
};

export const mailHero: AppRebuild = {
  name: 'mail-hero',
  namespace: 'mail-hero-copies',
  bucket: 'BACKUP_STORE',
  vars: { NATIVE_BACKUP_ENABLED: 'true', WEBHOOK_ALLOWED_HOSTS: 'hooks.example.com' },
  outside: { [HOOKS]: hooks },
  newest,
  lost,
  fill,
  async beforeJump(at) {
    // A native backup has a 30-minute lease. Two 20-minute jumps while R2 is still writing would expire it.
    await at.until(
      'Mail Hero releases the backup lease',
      async () => !(await statusOf(at, 'mail-hero')).modes['backup_active'],
      30 * MINUTE,
    );
  },
  end: async () => {
    account = 'new';
    return Promise.resolve();
  },
  async early(at) {
    expect((await statusOf(at, 'mail-hero')).modes['maintenance']).toBe(true);
    await expect(receive(at, raw('before restore', plain('Not accepted.')))).rejects.toThrow('scheduler_unavailable');
    expect(await messages(at)).toHaveLength(0);
  },
  restored: async (at) => (await open(at)) && (await messages(at)).length > 0,
  async works(at) {
    await sameDeliveries(at);
    await sameFiles(at);
    // Whatever the old account had sent, and whatever a paused target holds, stayed where it was.
    const oldIds = new Set(seen.filter((item) => item.account === 'old').map((item) => item.event));
    const arrived = seen.filter((item) => item.account === 'new');
    expect(arrived.map((item) => ({ canary: item.canary, replayed: oldIds.has(item.event) }))).toEqual([]);
  },
  async afterSnapshot(at) {
    // Only after comparing the restored rows may the two waiting events change state.
    const { endpoints } = await api(at).listEndpoints({});
    // A wake runs the next maintenance phase. Resume when the coordinator is waiting for repair, after
    // lifecycle and alerts, so the next pass must pick up both events. A full repair cycle is ten minutes.
    await at.until(
      'the coordinator is waiting for the next repair',
      async () => {
        const [phase] = await at.sql('mail-hero', "SELECT value FROM maintenance WHERE id='maintenance_phase'");
        if (phase?.['value'] !== 'repair') return false;
        const alarm = await at.call({ worker: 'mail-hero', object: 'inbox-v1' }, 'serviceTestAlarm');
        return typeof alarm === 'number' && alarm > at.now + 1000;
      },
      10 * MINUTE,
    );
    expect(seen.filter(({ account }) => account === 'new')).toHaveLength(0);
    healed = true;
    await pause(at, endpoints.find(({ paused }) => paused)?.name ?? '', false);
    for (const subject of HELD) await reached(at, subject, Delivery_State.DELIVERED);
    const sent = seen.filter((request) => request.account === 'new');
    const held = frozen.filter(({ subject }) => HELD.includes(subject));
    expect(held).toHaveLength(2);
    expect(sent).toHaveLength(held.length);
    for (const { name, bodySha256 } of held)
      expect(sent).toContainEqual({
        account: 'new',
        canary: false,
        path: '/flaky',
        event: name.slice('deliveries/'.length),
        body: bodySha256,
        credential: sha256(`Bearer ${BEARER}`),
      });
    const tried = seen.find((request) => request.account === 'old' && request.path === '/flaky');
    expect(sent).toContainEqual({ ...tried, account: 'new' });

    // New mail goes the usual way, as an event of its own.
    const events = new Set(seen.map(({ event }) => event));
    await receive(at, raw('after the rebuild', plain('New mail.')));
    await reached(at, 'after the rebuild', Delivery_State.DELIVERED);
    expect(seen.filter((request) => request.account === 'new')).toHaveLength(held.length + 1);
    expect(events).not.toContain(seen.at(-1)?.event);
    expect(seen.at(-1)).toMatchObject({ path: '/mail', credential: sha256(`Bearer ${BEARER}`) });
  },
};
