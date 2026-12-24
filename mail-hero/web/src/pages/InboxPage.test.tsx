// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useLocation } from 'react-router';
import { create } from '@ziyixi/proto/protobuf';
import { Delivery_State } from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import {
  AnnotateMessagesResponseSchema,
  ListMessagesResponseSchema,
  SummarizeMessagesResponseSchema,
} from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import { Message_DeliveryState, Message_ParseState, MessageNote_Tier } from '@ziyixi/proto/mailhero/ui/v2/message_pb';
import { timestamp } from '../api/client';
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
/** The page's address, shown beside it. */
function Address() {
  const { pathname, search } = useLocation();
  return <output data-testid="address">{pathname + search}</output>;
}
const address = () => screen.getByTestId('address').textContent ?? '';
const withAddress = (
  <>
    <InboxPage />
    <Address />
  </>
);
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
        {
          message: `messages/${MESSAGE_ID}`,
          tier: MessageNote_Tier.P1,
          brief: '合成合同周四前回复。',
          taskId: 'task-1',
        },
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
  const task = within(reader()).getByRole('link', { name: '已经在 Tasks 里' });
  expect(task.getAttribute('href')).toMatch(/^https:\/\/tasks\..*\/\?task=task-1$/);
  expect(
    within(reader())
      .getByRole('link', { name: /原文、附件和投递记录/ })
      .getAttribute('href'),
  ).toBe(`/messages/${MESSAGE_ID}`);
  // The notes are asked for beside the list, by the same page of it.
  const { filter, pageSize, pageToken } = fake.firstCallOf('listMessages');
  expect(fake.firstCallOf('annotateMessagePage')).toMatchObject({ filter, pageSize, pageToken });
  fireEvent.click(invoice);
  await within(reader()).findByRole('heading', { name: 'Synthetic invoice' });
  expect(invoice.getAttribute('aria-current')).toBe('true');
});

describe('the time it reads', () => {
  const NOW = new Date(2026, 8, 28, 15);
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const at = (day: number, hour: number) => timestamp(new Date(2026, 8, day, hour).toISOString());
  /** Three letters of the last days and one from early August, before the last thirty days. */
  function inbox(route: string) {
    const fake = installFakeServer({ overview: overview(), settings: settings() });
    fake.state.messages = [at(28, 9), at(28, 8), at(26, 20)].map((receiveTime, index) =>
      message({ name: `messages/${index}`, receiveTime }),
    );
    fake.answer.summarizeMessages = ({ hoursStartTime }) =>
      create(
        SummarizeMessagesResponseSchema,
        hoursStartTime === undefined
          ? {
              startTime: timestamp(new Date(2026, 7, 3, 7).toISOString()),
              days: [
                { day: '2026-08-03', messageCount: 1 },
                { day: '2026-09-26', messageCount: 1 },
                { day: '2026-09-28', messageCount: 2 },
              ],
            }
          : { hours: [{ startTime: at(28, 9), messageCount: 131 }] },
      );
    renderAt(withAddress, route);
    return fake;
  }
  const iso = (month: number, day: number) => new Date(2026, month - 1, day).toISOString();
  const lastFilter = (fake: FakeServer) => fake.callsOf('listMessages').at(-1)?.['filter'];

  it('reads the new local day when a first page returns after midnight', async () => {
    const fake = inbox('/inbox');
    await waitFor(() => expect(lastFilter(fake)).toContain('receive_time < "' + iso(9, 29) + '"'));
    vi.setSystemTime(new Date(2026, 8, 29, 9));
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(lastFilter(fake)).toContain('receive_time < "' + iso(9, 30) + '"'));
  });

  it('opens on the last thirty days over a chart of all of them, and a press reads another time', async () => {
    const fake = inbox('/inbox');
    expect(await screen.findByText(/3 封，全部时间里有 4 封/)).toBeTruthy();
    expect(lastFilter(fake)).toBe(`receive_time >= "${iso(8, 30)}" AND receive_time < "${iso(9, 29)}"`);
    // The chart counts under the same search, whatever the time: it says when the others came.
    expect(fake.firstCallOf('summarizeMessages')).toMatchObject({ filter: '' });
    fireEvent.click(screen.getByRole('button', { name: '今天' }));
    await waitFor(() =>
      expect(lastFilter(fake)).toBe(`receive_time >= "${iso(9, 28)}" AND receive_time < "${iso(9, 29)}"`),
    );
    fireEvent.click(screen.getByRole('button', { name: '全部' }));
    await waitFor(() => expect(lastFilter(fake)).toBe(''));
  });

  it('reads a later page again on another day, and leads back from it to the first', async () => {
    /** As the Worker does: a page's token belongs to the filter it was made for. */
    const visit = (route: string) => {
      const fake = inbox(route);
      fake.answer.listMessages = ({ filter, pageToken }) => {
        const next = `after synthetic-c in ${filter}`;
        if (pageToken !== '' && pageToken !== next) throw new Error('another filter');
        return create(ListMessagesResponseSchema, {
          messages: [
            pageToken === ''
              ? message({ name: 'messages/0', subject: 'Synthetic newest' })
              : message({ name: 'messages/1', subject: 'Synthetic older' }),
          ],
          nextPageToken: next,
        });
      };
      return fake;
    };
    visit('/inbox');
    fireEvent.click(await screen.findByRole('button', { name: /下一页/ }));
    expect(await screen.findByRole('button', { name: /Synthetic older/ })).toBeTruthy();
    const saved = address();
    cleanup();
    // The tab is restored the next day, then 刷新 is pressed.
    vi.setSystemTime(new Date(2026, 8, 29, 9));
    const fake = visit(saved);
    expect(await screen.findByRole('button', { name: /Synthetic older/ })).toBeTruthy();
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: '刷新' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(fake.callsOf('listMessages').length).toBeGreaterThan(1));
    expect(screen.queryByText('无法加载内容')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /上一页/ }));
    expect(await screen.findByRole('button', { name: /Synthetic newest/ })).toBeTruthy();
    expect(address()).toBe('/inbox');
    // The first page is of today again.
    expect(lastFilter(fake)).toBe(`receive_time >= "${iso(8, 31)}" AND receive_time < "${iso(9, 30)}"`);
  });

  it('opens on the first page when an address names a page without its time', async () => {
    const fake = inbox('/inbox?page=synthetic-token');
    await screen.findByText(/3 封，全部时间里有 4 封/);
    expect(fake.callsOf('listMessages').map((call) => call['pageToken'])).toEqual(['']);
  });

  it('has the hours of a short stretch counted for it, however many letters the page holds', async () => {
    const fake = inbox('/inbox?q=shop&range=2026-09-28T08_2026-09-28T09');
    expect(await screen.findByText(/^131 封，/)).toBeTruthy();
    expect(fake.callsOf('summarizeMessages')).toContainEqual(
      expect.objectContaining({ filter: '"shop"', hoursStartTime: at(28, 8), hoursEndTime: at(28, 10) }),
    );
  });

  it('looks through everything for a search, and says when the matches came', async () => {
    const fake = inbox('/inbox?q=shop');
    expect(await screen.findByRole('heading', { name: '符合条件的来信' })).toBeTruthy();
    expect(lastFilter(fake)).toBe('"shop"');
    expect(fake.firstCallOf('summarizeMessages')).toMatchObject({ filter: '"shop"' });
  });

  it('offers the whole time where a stretch has no letter', async () => {
    const fake = inbox('/inbox?range=2026-09-01_2026-09-02');
    fake.answer.listMessages = () => ({
      $typeName: 'mailhero.ui.v2.ListMessagesResponse',
      messages: [],
      nextPageToken: '',
    });
    fireEvent.click(await screen.findByRole('button', { name: '看全部时间' }));
    await waitFor(() => expect(lastFilter(fake)).toBe(''));
  });
});

it('opens a letter with the search and time of the list, for the way back', async () => {
  const letter = `/messages/${MESSAGE_ID}`;
  open(Message_ParseState.READY, `/inbox?q=lease&range=all&selected=${MESSAGE_ID}`);
  const more = await screen.findByRole('link', { name: /原文、附件和投递记录/ });
  expect(more.getAttribute('href')).toBe(`${letter}?q=lease&range=all&selected=${MESSAGE_ID}`);
  cleanup();
  // A phone opens a letter as its own page: the way back must not open it again.
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
  installFakeServer({ messages: [message()], overview: overview(), settings: settings() });
  renderAt(withAddress, '/inbox?q=lease&range=all');
  fireEvent.click(await screen.findByRole('button', { name: /Synthetic subject/ }));
  expect(address()).toBe(`${letter}?q=lease&range=all`);
  cleanup();
  renderAt(withAddress, `/inbox?q=lease&selected=${MESSAGE_ID}`);
  await waitFor(() => expect(address()).toBe(`${letter}?q=lease`));
});

it('marks the letter the owner picked as read, not the one that stands open by itself', async () => {
  vi.useFakeTimers();
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  try {
    const picked = message({ name: `messages/${OTHER_ID}`, subject: 'Synthetic picked' });
    const fake = installFakeServer({ messages: [message(), picked], overview: overview(), settings: settings() });
    fake.answer.updateMessage = () => message({ name: picked.name, subject: picked.subject, read: true });
    renderAt(<InboxPage />, '/inbox');
    await pass(100);
    expect(within(reader()).getByRole('heading', { name: 'Synthetic subject' })).toBeTruthy();
    await pass(10_000);
    expect(fake.callsOf('updateMessage')).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: /Synthetic picked/ }));
    await pass(100);
    await pass(3000);
    expect(fake.callsOf('updateMessage')).toMatchObject([
      { message: { name: picked.name, read: true, etag: '1' }, updateMask: { paths: ['read', 'etag'] } },
    ]);
  } finally {
    vi.useRealTimers();
  }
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
  fireEvent.click(await screen.findByRole('button', { name: /下一页/ }));
  await waitFor(() => expect(fake.callsOf('listMessages').at(-1)).toMatchObject({ pageToken: 'page-2' }));
  fireEvent.click(await screen.findByRole('button', { name: '清除筛选' }));
  await waitFor(() => expect(fake.callsOf('listMessages').at(-1)?.['filter']).toMatch(/^receive_time >= "[^"]+" AND/));
  expect(fake.callsOf('listMessages').at(-1)).toMatchObject({ pageToken: '' });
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
  expect(await screen.findByText('暂不投递')).toBeTruthy();
  expect(fake.callsOf('listDeliveries')[0]).toMatchObject({
    filter: `message = "messages/${MESSAGE_ID}"`,
    pageSize: 1,
  });
});

it('keeps the letters in one list when the notes cannot be read', async () => {
  const fake = open(Message_ParseState.READY, '/inbox');
  fake.answer.annotateMessagePage = () => {
    throw new Error('synthetic');
  };
  expect(await screen.findByRole('button', { name: /（无主题）/ })).toBeTruthy();
  expect(screen.queryByRole('region', { name: '没有分级' })).toBeNull();
});
