// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { create } from '@ziyixi/proto/protobuf';
import { Delivery_State } from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import { AnnotateMessagesResponseSchema } from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import { Message_DeliveryState, Message_ParseState, MessageNote_Tier } from '@ziyixi/proto/mailhero/ui/v2/message_pb';
import { installFakeServer, type FakeServer } from '../test/fakeServer';
import { content, delivery, MESSAGE_ID, message, overview, renderAt, settings } from '../test/fixtures';
import InboxPage from './InboxPage';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const OTHER_ID = '0b6b4c3e-1111-4222-8333-444455550002';

function open(parseState: Message_ParseState, route = `/inbox?selected=${MESSAGE_ID}`): FakeServer {
  const fake = installFakeServer({
    messages: [message({ subject: '', sender: '', parseState, rawDownloadUri: '' })],
    overview: overview({ messageCount: 1 }),
    settings: settings(),
  });
  renderAt(<InboxPage />, route);
  return fake;
}
const reader = () => screen.getByRole('article', { name: '打开的信' });

it('groups the letters by tier with their sentence, and opens the first beside them', async () => {
  const fake = installFakeServer({
    messages: [
      message({ name: `messages/${OTHER_ID}`, subject: 'Synthetic invoice', sender: 'Shop <shop@example.test>' }),
      message(),
    ],
    overview: overview({ messageCount: 2310 }),
    settings: settings(),
    notes: create(AnnotateMessagesResponseSchema, {
      notes: [
        { message: `messages/${OTHER_ID}`, tier: MessageNote_Tier.P4 },
        { message: `messages/${MESSAGE_ID}`, tier: MessageNote_Tier.P1, brief: '合成合同周四前回复。', hasTask: true },
      ],
      tiersKnown: true,
      briefsKnown: true,
    }),
  });
  fake.state.contents.set(`messages/${MESSAGE_ID}/content`, content({ text: 'Synthetic body' }));
  renderAt(<InboxPage />, '/inbox');
  const urgent = await screen.findByRole('region', { name: 'P1 及时看' });
  expect(within(urgent).getByRole('button', { name: /sender@example\.test.*合成合同周四前回复。/ })).toBeTruthy();
  // Without a sentence a letter stands under its subject, and its sender by name.
  const later = screen.getByRole('region', { name: 'P4 留作参考' });
  const invoice = within(later).getByRole('button', { name: /Shop.*Synthetic invoice/ });
  expect(await within(reader()).findByText('Synthetic body')).toBeTruthy();
  expect(within(reader()).getByText('合成合同周四前回复。')).toBeTruthy();
  expect(within(reader()).getByText('已经在 Tasks 里')).toBeTruthy();
  expect(
    within(reader())
      .getByRole('link', { name: /原文、附件和投递记录/ })
      .getAttribute('href'),
  ).toBe(`/messages/${MESSAGE_ID}`);
  expect(fake.firstCallOf('annotateMessages')).toMatchObject({
    names: [`messages/${OTHER_ID}`, `messages/${MESSAGE_ID}`],
  });
  fireEvent.click(invoice);
  await within(reader()).findByRole('heading', { name: 'Synthetic invoice' });
  expect(invoice.getAttribute('aria-current')).toBe('true');
  expect(screen.getByText('一共').textContent).toBe('一共 2,310 封');
});

it('unfolds the rest of a long group', async () => {
  const ids = Array.from({ length: 6 }, (_, index) => `0b6b4c3e-1111-4222-8333-44445555000${index}`);
  installFakeServer({
    messages: ids.map((id, index) => message({ name: `messages/${id}`, subject: `Synthetic ${index}` })),
    overview: overview(),
    settings: settings(),
    notes: create(AnnotateMessagesResponseSchema, {
      notes: ids.map((id) => ({ message: `messages/${id}`, tier: MessageNote_Tier.P4 })),
      tiersKnown: true,
    }),
  });
  renderAt(<InboxPage />, '/inbox');
  const group = await screen.findByRole('region', { name: 'P4 留作参考' });
  expect(within(group).queryByText('Synthetic 3')).toBeNull();
  fireEvent.click(within(group).getByRole('button', { name: '还有 3 封' }));
  expect(within(group).getByText('Synthetic 5')).toBeTruthy();
});

it.each([
  [Message_ParseState.PENDING, '（主题待解析）', '发件人待解析', '待解析'],
  [Message_ParseState.PARSING, '（正在解析主题）', '正在解析发件人', '解析中'],
  [Message_ParseState.FAILED, '（主题解析未完成）', '发件人解析未完成', '需处理'],
] as const)(
  'shows parse state %s in the list and the reader without claiming absent content',
  async (state, subject, sender, status) => {
    open(state);
    await screen.findByRole('heading', { name: subject });
    expect(await screen.findByRole('button', { name: new RegExp(`${sender}.*${status}`) })).toBeTruthy();
    expect(within(reader()).getByText(/自动投递需等待解析成功/)).toBeTruthy();
    expect(screen.queryByText('（无主题）')).toBeNull();
    expect(screen.queryByText(/未知发件人/)).toBeNull();
    expect(screen.queryByText(/暂无可显示的纯文本正文/)).toBeNull();
  },
);

it('refreshes pending placeholders to the parsed subjectless email and actual content', async () => {
  const fake = open(Message_ParseState.PENDING);
  await screen.findByRole('heading', { name: '（主题待解析）' });
  await screen.findByRole('button', { name: /（主题待解析）/ });
  fake.state.messages = [message({ subject: '', sender: 'sender@example.test', snippet: 'Synthetic parsed body' })];
  fake.state.contents.set(`messages/${MESSAGE_ID}/content`, content({ text: 'Synthetic parsed body' }));
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: '刷新' }).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await screen.findByRole('heading', { name: '（无主题）' });
  expect(within(reader()).getByText('Synthetic parsed body')).toBeTruthy();
  expect(within(reader()).getByText(/^sender@example\.test，/)).toBeTruthy();
  expect(screen.queryByText('（主题待解析）')).toBeNull();
  expect(screen.queryByText(/自动投递需等待解析成功/)).toBeNull();
});

it('sends the search box and the selects as one AIP-160 filter, and pages with the page token', async () => {
  const fake = open(
    Message_ParseState.READY,
    '/inbox?q=%E7%8B%AC%E7%AB%8B&status=retry_wait&parse_state=ready&has_attachment=true',
  );
  fake.answer.listMessages = (request) => ({
    $typeName: 'mailhero.ui.v2.ListMessagesResponse',
    messages: [message()],
    nextPageToken: request.pageToken ? '' : 'page-2',
  });
  expect(await screen.findByRole('button', { name: /Synthetic subject/ })).toBeTruthy();
  expect(fake.callsOf('listMessages')[0]).toMatchObject({
    filter: '"独立" AND delivery_state = RETRY_WAIT AND parse_state = READY AND has_attachments = true',
    pageSize: 100,
    pageToken: '',
  });
  // 今天 counts the whole inbox, which a filtered page is not.
  expect(screen.queryByText('今天')).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: /下一页/ }));
  await waitFor(() => expect(fake.callsOf('listMessages').at(-1)).toMatchObject({ pageToken: 'page-2' }));
  fireEvent.click(await screen.findByRole('button', { name: '清除筛选' }));
  await waitFor(() => expect(fake.callsOf('listMessages').at(-1)).toMatchObject({ filter: '', pageToken: '' }));
});

it("shows the open letter's delivery state as its latest delivery's effective one (a paused wait reads paused)", async () => {
  const fake = installFakeServer({
    messages: [message({ deliveryState: Message_DeliveryState.RETRY_WAIT })],
    overview: overview(),
    settings: settings(),
    deliveries: [delivery({ state: Delivery_State.RETRY_WAIT, effectiveState: Delivery_State.PAUSED })],
  });
  renderAt(<InboxPage />, `/inbox?selected=${MESSAGE_ID}`);
  await screen.findByRole('heading', { name: 'Synthetic subject' });
  // The list shows the stored state; the reader, the effective one.
  expect(await screen.findByRole('button', { name: /Synthetic subject.*等待重试/ })).toBeTruthy();
  expect(await screen.findByText('已暂停')).toBeTruthy();
  expect(fake.callsOf('listDeliveries')[0]).toMatchObject({
    filter: `message = "messages/${MESSAGE_ID}"`,
    pageSize: 1,
  });
});

it('keeps the letters in one list when the notes cannot be read', async () => {
  const fake = open(Message_ParseState.READY, '/inbox');
  fake.answer.annotateMessages = () => {
    throw new Error('synthetic');
  };
  expect(await screen.findByRole('button', { name: /（无主题）/ })).toBeTruthy();
  expect(screen.queryByRole('region', { name: '还没分级' })).toBeNull();
});
