// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { create, type MessageInitShape } from '@ziyixi/proto/protobuf';
import { Code } from '@ziyixi/proto/rpc-status';
import {
  Attachment_OmittedReason,
  Attachment_StorageState,
  Message_ParseState,
  MessageContentSchema,
  ReceiveMode,
  type MessageSchema,
} from '@ziyixi/proto/mailhero/ui/v2/message_pb';
import { Delivery_State } from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import { AnnotateMessagesResponseSchema } from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import { timestamp } from '../api/client';
import { installFakeServer, rpcError, type FakeServer } from '../test/fakeServer';
import { delivery, endpoint, ENDPOINT_ID, first, MESSAGE_ID, message, renderAt, settings } from '../test/fixtures';
import MessagePage from './MessagePage';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function open(
  fields: MessageInitShape<typeof MessageSchema>,
  body: MessageInitShape<typeof MessageContentSchema> = { text: 'Synthetic retained text' },
  search = '',
): FakeServer {
  const fake = installFakeServer({
    messages: [message({ subject: 'Synthetic body policy', ...fields })],
    settings: settings({ mode: ReceiveMode.ARCHIVE, sendPaused: true }),
  });
  fake.state.contents.set(
    `messages/${MESSAGE_ID}/content`,
    create(MessageContentSchema, { name: `messages/${MESSAGE_ID}/content`, ...body }),
  );
  renderAt(<MessagePage />, `/messages/${MESSAGE_ID}${search}`, '/messages/:id');
  return fake;
}

it('lets a link of the HTML open in a tab of its own, and nothing else', async () => {
  const link = '<a href="https://example.test/verify" target="_blank" rel="noopener noreferrer">Verify</a>';
  open({}, { html: link });
  fireEvent.click(await screen.findByRole('tab', { name: '安全 HTML' }));
  const frame = screen.getByTitle<HTMLIFrameElement>('邮件安全 HTML 预览');
  // No allow-scripts, allow-forms or allow-same-origin, and the frame still loads nothing.
  expect(frame.getAttribute('sandbox')?.split(' ')).toEqual(['allow-popups', 'allow-popups-to-escape-sandbox']);
  expect(frame.getAttribute('srcdoc')).toContain("default-src 'none'; img-src 'none'");
  expect(frame.getAttribute('srcdoc')).toContain(link);
  expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
});

it('goes back to the inbox as it was left', async () => {
  open({}, undefined, '?q=%E7%A7%9F%E7%BA%A6&range=all');
  const back = await screen.findByRole('link', { name: /返回收件箱/ });
  expect(back.getAttribute('href')).toBe('/inbox?q=%E7%A7%9F%E7%BA%A6&range=all');
});

it('says at the foot of the screen how an action ended, a refusal too', async () => {
  const fake = open({});
  fake.fail.updateMessage = rpcError(Code.UNAVAILABLE, 'UNAVAILABLE');
  fireEvent.click(await screen.findByRole('button', { name: /标记为已读/ }));
  const refused = await screen.findByText('服务端拒绝：UNAVAILABLE');
  expect(refused.closest('.pc-toast')?.getAttribute('data-tone')).toBe('danger');
  delete fake.fail.updateMessage;
  await waitFor(() =>
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /标记为已读/ }).disabled).toBe(false),
  );
  fireEvent.click(screen.getByRole('button', { name: /标记为已读/ }));
  expect((await screen.findByText('已标记为已读。')).closest('.pc-toast')).toBeTruthy();
});

describe('a letter that is read', () => {
  /** Lets the reads and the timers of `ms` run (the clock is the test's). */
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  let hidden = false;
  beforeEach(() => {
    vi.useFakeTimers();
    hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  /** The Worker's part: a message is marked as asked. */
  function letter(read = false) {
    const fake = open({ etag: '5', read });
    fake.answer.updateMessage = (request) => {
      fake.state.messages = [message({ etag: '6', read: request.message?.read })];
      return first(fake.state.messages);
    };
    return fake;
  }

  it('is marked once its page has been in sight for a moment, and stays unread when the owner says so', async () => {
    const fake = letter();
    await pass(1000);
    expect(fake.callsOf('updateMessage')).toEqual([]);
    await pass(2000);
    expect(fake.callsOf('updateMessage')).toHaveLength(1);
    expect(fake.callsOf('updateMessage')[0]).toMatchObject({
      message: { name: `messages/${MESSAGE_ID}`, read: true, etag: '5' },
      updateMask: { paths: ['read', 'etag'] },
    });
    fireEvent.click(screen.getByRole('button', { name: /标记为未读/ }));
    await pass(10_000);
    expect(fake.callsOf('updateMessage').map((call) => (call['message'] as { read: boolean }).read)).toEqual([
      true,
      false,
    ]);
    expect(screen.getByRole('button', { name: /标记为已读/ })).toBeTruthy();
  });

  it('waits for a tab that is hidden, and asks nothing for a letter read before', async () => {
    hidden = true;
    const fake = letter();
    await pass(10_000);
    expect(fake.callsOf('updateMessage')).toEqual([]);
    hidden = false;
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    await pass(3000);
    expect(fake.callsOf('updateMessage')).toHaveLength(1);
    cleanup();
    const before = letter(true);
    await pass(10_000);
    expect(before.callsOf('updateMessage')).toEqual([]);
  });
});

it('makes incomplete body and omitted attachment visible without a broken download link', async () => {
  open(
    {},
    {
      text: 'Synthetic retained text',
      textTruncated: true,
      originalTextBytes: 2_000_000,
      htmlOmitted: true,
      omittedAttachmentCount: 2,
      warnings: ['html_omitted', 'attachment_copies_omitted'],
      attachments: [
        {
          partId: '1.1',
          filename: 'large.bin',
          mimeType: 'application/octet-stream',
          sizeBytes: 3_000_000,
          storageState: Attachment_StorageState.OMITTED,
          omittedReason: Attachment_OmittedReason.SIZE_LIMIT,
        },
        {
          partId: '1.2',
          filename: 'small.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 10,
          storageState: Attachment_StorageState.STORED,
          downloadUri: `/api/v2/messages/${MESSAGE_ID}/attachments/1.2`,
        },
      ],
    },
  );
  await screen.findByText('Synthetic retained text');
  expect(screen.getByText(/正文不完整：原始纯文本/)).toBeTruthy();
  expect(screen.getByText(/另有 2 个附件未列出/)).toBeTruthy();
  expect(screen.getByText('large.bin').closest('a')).toBeNull();
  expect(screen.getByText(/单个附件超过 2 MiB/)).toBeTruthy();
  expect(screen.getByText('small.pdf').closest('a')?.getAttribute('href')).toBe(
    `/api/v2/messages/${MESSAGE_ID}/attachments/1.2`,
  );
  expect(screen.getByRole('link', { name: /下载原件/ }).getAttribute('href')).toBe(
    `/api/v2/messages/${MESSAGE_ID}/raw`,
  );
  fireEvent.click(screen.getByRole('tab', { name: '安全 HTML' }));
  expect(screen.getByText('HTML 预览已省略')).toBeTruthy();
});

it('raw expiry removes download and reparse but preserves the retained body', async () => {
  open({
    parseState: Message_ParseState.FAILED,
    parseError: 'synthetic_error',
    rawExpireTime: timestamp('2026-09-26T00:00:00Z'),
    rawDownloadUri: '',
  });
  await screen.findByText('Synthetic retained text');
  expect(screen.queryByRole('link', { name: '下载原件' })).toBeNull();
  expect(screen.queryByRole('button', { name: /重新解析/ })).toBeNull();
  expect(screen.getByText(/原件已按保留策略过期/)).toBeTruthy();
  expect(screen.getByText(/处理未完成：synthetic_error/)).toBeTruthy();
});

it.each([
  [Message_ParseState.PENDING, '（主题待解析）', '发件人待解析', '正文尚未解析'],
  [Message_ParseState.PARSING, '（正在解析主题）', '正在解析发件人', '正在提取正文'],
  [Message_ParseState.FAILED, '（主题解析未完成）', '发件人解析未完成', '正文解析未完成'],
] as const)('distinguishes parse state %s from a parsed empty email', async (parseState, subject, sender, body) => {
  open({ parseState, subject: '', sender: '' }, {});
  await screen.findByRole('heading', { level: 1, name: subject });
  expect(screen.getAllByText(sender)).toHaveLength(2);
  expect(screen.getByRole('heading', { name: body })).toBeTruthy();
  expect(screen.getByText('自动投递需等待邮件解析成功。')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /发送到目标/ })).toBeNull();
  expect(screen.queryByText('（无主题）')).toBeNull();
  expect(screen.queryByText('未知发件人')).toBeNull();
  expect(screen.queryByText('没有纯文本正文')).toBeNull();
  expect(screen.queryByText('没有附件。')).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: '安全 HTML' }));
  expect(screen.getByRole('heading', { name: body })).toBeTruthy();
  expect(screen.queryByText('没有 HTML 正文')).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: '邮件头' }));
  expect(screen.getByRole('heading', { name: '邮件头尚未解析' })).toBeTruthy();
});

it('preserves the genuine subjectless and empty-body states after parsing succeeds', async () => {
  open({ subject: '' }, {});
  await screen.findByRole('heading', { level: 1, name: '（无主题）' });
  expect(screen.getByRole('heading', { name: '没有纯文本正文' })).toBeTruthy();
  expect(screen.getByText('没有附件。')).toBeTruthy();
  expect(screen.queryByText('自动投递需等待邮件解析成功。')).toBeNull();
});

it('shows needs-review warnings as plain text, and marks read, sends and deletes with the etag and a request ID', async () => {
  const fake = open(
    { etag: '5' },
    { text: 'Synthetic retained text', needsReview: true, warnings: ['attached_or_opaque_message', 'a_future_code'] },
  );
  fake.state.endpoints = [endpoint()];
  await screen.findByText('Synthetic retained text');
  expect(screen.getByText('这封邮件需要人工检查。')).toBeTruthy();
  expect(screen.getByText(/邮件包含嵌套邮件/)).toBeTruthy();
  expect(screen.getByText('a_future_code')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /标记为已读/ }));
  await waitFor(() => expect(fake.callsOf('updateMessage')).toHaveLength(1));
  expect(fake.callsOf('updateMessage')[0]).toMatchObject({
    message: { name: `messages/${MESSAGE_ID}`, read: true, etag: '5' },
    updateMask: { paths: ['read', 'etag'] },
  });
  fireEvent.click(first(screen.getAllByRole('button', { name: /发送到/ })));
  fireEvent.click(await screen.findByRole('button', { name: '确认发送' }));
  await waitFor(() => expect(fake.callsOf('sendMessage')).toHaveLength(1));
  expect(fake.callsOf('sendMessage')[0]).toMatchObject({
    name: `messages/${MESSAGE_ID}`,
    endpoint: `endpoints/${ENDPOINT_ID}`,
  });
  expect(fake.firstCallOf('sendMessage')['requestId']).toMatch(/^[0-9a-f-]{36}$/);
  fireEvent.click(screen.getByRole('button', { name: /删除邮件内容/ }));
  fireEvent.click(await screen.findByRole('button', { name: '永久删除内容' }));
  await waitFor(() => expect(fake.callsOf('clearMessageContent')).toHaveLength(1));
  expect(fake.callsOf('clearMessageContent')[0]).toMatchObject({ name: `messages/${MESSAGE_ID}`, etag: '5' });
});

it("links to the newest delivery, the one whose state it shows, and shows Todofy's sentence", async () => {
  const fake = installFakeServer({
    messages: [message()],
    settings: settings(),
    // Newest first, as the API lists them: the resend was delivered after the first event failed.
    deliveries: [
      delivery({ name: 'deliveries/resent' }),
      delivery({ name: 'deliveries/original', state: Delivery_State.FAILED, effectiveState: Delivery_State.FAILED }),
    ],
    notes: create(AnnotateMessagesResponseSchema, {
      notes: [{ message: `messages/${MESSAGE_ID}`, brief: '合成的一句话。' }],
      briefsKnown: true,
    }),
  });
  renderAt(<MessagePage />, `/messages/${MESSAGE_ID}`, '/messages/:id');
  expect((await screen.findByRole('link', { name: /查看投递详情/ })).getAttribute('href')).toBe('/deliveries/resent');
  expect(await screen.findByText('合成的一句话。')).toBeTruthy();
  expect(fake.firstCallOf('annotateMessages')).toMatchObject({ names: [`messages/${MESSAGE_ID}`] });
});
