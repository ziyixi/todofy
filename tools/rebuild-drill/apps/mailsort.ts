/** Mailsort: the four labels, every decision with what it did in Gmail, and the owner's prompt. */
import { MailsortUiService } from '@ziyixi/proto/mailsort/ui/v2/mailsort_ui_service_pb';
import { LedgerEntry_State } from '@ziyixi/proto/mailsort/ui/v2/review_pb';
import { Mode } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { expect } from 'vitest';
import { FakeGmail } from '../../../mailsort/worker/test/fakes/fake-gmail.ts';
import { MAILS, message, type SyntheticMail } from '../../../mailsort/worker/test/fakes/fixtures.ts';
import { taken, statusOf, type AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';
import type { Service } from '../src/outside.ts';

const HOUR = 60 * 60_000;
const MODEL = 'gemini-3.5-flash-lite';
const gmail = new FakeGmail();
gmail.grants.set('synthetic-refresh-token', 'https://www.googleapis.com/auth/gmail.modify');

const google = async (request: Request): Promise<Response> =>
  gmail.handle(request.method, new URL(request.url), request.headers, await request.text());

/** A model that sorts each mail by the first letter of its ID's last pair, so every queue gets some. */
async function model(request: Request): Promise<Response> {
  const { contents } = (await request.json()) as { contents: { parts: { text: string }[] }[] };
  const { emails } = JSON.parse(contents[0]?.parts[0]?.text ?? '{}') as { emails: { id: string }[] };
  const items = emails.map(({ id }) => ({
    id,
    bucket: `P${String(1 + (Number.parseInt(id.slice(-1), 16) % 4))}`,
    reason: '合成理由。',
  }));
  return Response.json({
    modelVersion: MODEL,
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ items }) }] } }],
    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4, totalTokenCount: 16 },
  });
}

const outside: Record<string, Service> = {
  'https://gmail.googleapis.com': google,
  'https://oauth2.googleapis.com': google,
  'https://generativelanguage.googleapis.com': model,
};

const owner = (account: Cloud) => account.client('mailsort', MailsortUiService);
const arrives = (account: Cloud, mail: SyntheticMail): void => {
  gmail.clock = () => account.now;
  gmail.deliver(message({ ...mail, receivedAt: account.now }));
};
const labelsOf = ({ id }: SyntheticMail) =>
  [...(gmail.messages.get(id)?.labelIds ?? [])].map((label) => gmail.labels.get(label)?.name ?? '');
/** The requests that changed a mail's labels. */
const modified = () => gmail.calls.filter(({ method, url }) => method === 'POST' && url.includes('/messages/')).length;

/** The decisions, once there are `count` of them and Gmail has what each asked for: an entry is written before that. */
async function sorted(account: Cloud, count: number) {
  for (const end = account.now + 6 * HOUR; account.now < end; await account.pass(HOUR / 3)) {
    const { ledgerEntries } = await owner(account).listLedgerEntries({});
    const underWay = ledgerEntries.some(({ state }) => state === LedgerEntry_State.INTENDED);
    if (ledgerEntries.length === count && !underWay) return ledgerEntries;
  }
  throw new Error(`Mailsort did not sort ${String(count)} mails within six hours`);
}

const FIRST = [MAILS.newsletterEn, MAILS.newsletterZh, MAILS.receiptZh, MAILS.unsure, MAILS.bankEn];
let written = 0;

export const mailsort: AppRebuild = {
  name: 'mailsort',
  // A daily prune can already have removed the old account's day-old request receipts before the snapshot.
  lost: (before) => ({
    'MailsortState meta': 'new poll times and a fresh mailbox history cursor after the restore',
    'MailsortState usage': 'the mailbox keeps polling and recording daily calls',
    'MailsortState kv:own_restore_drill': 'monthly scratch checks belong to the account that ran them',
    ...(before.has('MailsortState requests')
      ? { 'MailsortState requests': 'receipts expire after a day, before the next account finishes its checks' }
      : {}),
  }),
  namespace: 'mailsort-copies',
  outside,
  async fill(account) {
    gmail.clock = () => account.now;
    const requestId = crypto.randomUUID();
    await taken(account, () => owner(account).initializePriorities({ requestId }));
    await owner(account).updateSettings({
      settings: { name: 'settings', mode: Mode.LIVE, classificationModel: MODEL },
      updateMask: { paths: ['mode', 'classification_model'] },
      requestId: crypto.randomUUID(),
    });
    await owner(account).updateClassificationPrompt({
      classificationPrompt: { name: 'classificationPrompt', personalRules: '合成规则：账单归 P1。' },
      updateMask: { paths: ['personal_rules'] },
      requestId: crypto.randomUUID(),
    });
    // The mailbox's labels are made and its history starts before the first mail comes.
    await account.pass(HOUR);
    for (const mail of FIRST) arrives(account, mail);
    const [entry] = await sorted(account, FIRST.length);
    if (entry === undefined) throw new Error('no mail was sorted');
    await owner(account).undoLedgerEntry({ name: entry.name, requestId: crypto.randomUUID() });
    await account.advance(2000);
    written = modified();
  },
  restored: async (account) => {
    const { modes } = await statusOf(account, 'mailsort');
    return modes['live'] === true && (await owner(account).listLedgerEntries({})).ledgerEntries.length === FIRST.length;
  },
  works: async (account) => {
    expect((await owner(account).getClassificationPrompt({ name: 'classificationPrompt' })).personalRules).toBe(
      '合成规则：账单归 P1。',
    );
    // Nothing it did before the rebuild is done to the mailbox again.
    expect(modified()).toBe(written);
  },
  afterSnapshot: async (account) => {
    arrives(account, MAILS.travelZh);
    await sorted(account, FIRST.length + 1);
    expect(labelsOf(MAILS.travelZh).filter((name) => /^P[1-4]$/u.test(name))).toHaveLength(1);
  },
};
