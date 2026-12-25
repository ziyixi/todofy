/** Google as the fake Gmail of the workerd suite (worker/test/fakes) answers for it, and one mail sorted into P2. */
import { create } from '@ziyixi/proto/protobuf';
import { MailsortUiService } from '@ziyixi/proto/mailsort/ui/v2/mailsort_ui_service_pb';
import { ClassificationProvider, Mode, SettingsSchema } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import {
  expect,
  onCall,
  reply,
  untilUtc,
  waitFor,
  type Action,
  type MockMethod,
  type RawReply,
  type RawRequest,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import type { Says } from '@ziyixi/service-test/ai';
import { emptyStore } from '@ziyixi/service-test/backup';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';
import type { classify } from '../worker/ai/classify.ts';
import { FakeGmail } from '../worker/test/fakes/fake-gmail.ts';
import { MAILS, message } from '../worker/test/fakes/fixtures.ts';

const GMAIL_HOST = 'gmail.googleapis.com';
export const GMAIL = `https://${GMAIL_HOST}`;
const TOKEN_HOST = 'oauth2.googleapis.com';
const MAIL = MAILS.newsletterEn;

/** The model finds every mail worth reading some time. */
export const P2: Says<typeof classify> = ({ input }) => {
  const { emails } = JSON.parse(input) as { emails: { id: string }[] };
  return { items: emails.map(({ id }) => ({ id, bucket: 'P2' as const, reason: 'Synthetic.' })) };
};

/** The mailbox, and how far the test has moved the Worker's clock. */
export interface Mailbox {
  readonly gmail: FakeGmail;
  /** The request that gives a mail its label. */
  readonly modify: MockMethod<RawRequest, RawReply>;
  movedMs: number;
}

/** Google, Storage and Home, all well. */
export function mailbox({ binding, mockHost }: ServiceTestContext): Mailbox {
  const modify = mockHost(GMAIL, 'POST', '/gmail/v1/users/me/messages/*');
  const set = { gmail: new FakeGmail(), modify, movedMs: 0 };
  set.gmail.clock = () => Date.now() + set.movedMs;
  set.gmail.grants.set('synthetic-refresh-token', 'https://www.googleapis.com/auth/gmail.modify');
  onCall(modify).willByDefault(google(set.gmail, GMAIL_HOST));
  for (const host of [GMAIL_HOST, TOKEN_HOST])
    for (const method of ['GET', 'POST', 'PATCH', 'DELETE'])
      onCall(mockHost(`https://${host}`, method, '/*')).willByDefault(google(set.gmail, host));
  fakeBackupCopies(binding('BACKUP_COPIES'));
  onCall(binding('SHELL')).willByDefault(reply([]));
  return set;
}

function google(gmail: FakeGmail, host: string): Action<RawRequest, RawReply> {
  return reply(async ({ method, path, query, headers, body }) => {
    const url = new URL(path, `https://${host}`);
    url.search = new URLSearchParams(query).toString();
    const answer = gmail.handle(method, url, new Headers(headers), new TextDecoder().decode(body));
    return {
      status: answer.status,
      headers: Object.fromEntries(answer.headers),
      body: new Uint8Array(await answer.arrayBuffer()),
    };
  });
}

export async function pass(service: RunningService, set: Mailbox, ms: number): Promise<void> {
  set.movedMs += ms;
  await service.advanceClock(ms);
}

/** Finish the empty backup check and the initial alarm pass before mutating priorities. */
export async function readyMailbox(service: RunningService): Promise<void> {
  await emptyStore(service);
  // The first pass follows the empty backup check. It owns the mailbox until the pass has logged its result.
  await service.advanceClock(2000);
  await service.logged(/"event":"alarm","mode":/u);
}

/**
 * The owner sets up the four labels and turns sorting on, by a provider or by one of the Router's models, a mail arrives,
 * and its hour comes.
 */
export async function mailArrives(
  service: RunningService,
  set: Mailbox,
  sorter: ClassificationProvider | { readonly model: string } = ClassificationProvider.CODEX,
): Promise<void> {
  // Start just past the 11:41 UTC daily backup so multi-hour passes do not pause Gmail for a backup step.
  await pass(service, set, untilUtc('12:00'));
  await readyMailbox(service);
  const owner = service.client(MailsortUiService);
  await owner.initializePriorities({ requestId: crypto.randomUUID() });
  const [path, chosen] =
    typeof sorter === 'object'
      ? ['classification_model', { classificationModel: sorter.model }]
      : ['classification_provider', { classificationProvider: sorter }];
  await owner.updateSettings({
    settings: create(SettingsSchema, { name: 'settings', mode: Mode.LIVE, ...chosen }),
    updateMask: { paths: ['mode', path] },
    requestId: crypto.randomUUID(),
  });
  await service.logged(/"event":"alarm","mode":"live"/);
  set.gmail.deliver(message({ ...MAIL, receivedAt: set.gmail.clock() }));
  await pass(service, set, 60 * 60_000);
}

/** The mail has its label and left the inbox, unread. */
export async function sorted(_service: RunningService, { gmail }: Mailbox): Promise<void> {
  const labels = (): (string | undefined)[] =>
    [...(gmail.messages.get(MAIL.id)?.labelIds ?? [])].map((id) => gmail.labels.get(id)?.name);
  await waitFor(() => expect(labels()).toContain('P2'), { timeout: 10_000 });
  expect(labels()).toContain('UNREAD');
  expect(labels()).not.toContain('INBOX');
}

/** The page and the owner's API answer, and the log holds no address and no text of a mail. */
export async function unharmed(service: RunningService): Promise<void> {
  const page = await service.fetch('/', { signal: AbortSignal.timeout(5000) });
  expect(await page.text()).toContain('<div id="app">');
  const { labels } = await service.client(MailsortUiService).listLabels({});
  expect(labels.map((label) => label.displayName)).toEqual(['P1', 'P2', 'P3', 'P4']);
  expect(service.output).not.toMatch(/@|weekly digest/iu);
}
