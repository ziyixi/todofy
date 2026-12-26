import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { AccountKind, ErrorCode, LedgerTransaction_Kind as Kind } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import {
  CommitBalanceImportResponseSchema,
  PreviewBalanceImportResponseSchema,
  QueryAccountBalancesResponseSchema,
  QueryAccountHoldingsResponseSchema,
  StageBalanceImportResponseSchema,
} from '@ziyixi/proto/money/ui/v1/money_ui_service_pb';
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromDate } from '@ziyixi/proto/protobuf/wkt';
import { toWire } from '@ziyixi/proto/wire-json';
import { SAMPLE_ROWS } from './test/sample.ts';
import { detailKey, restoredDetail, type View } from './model/views.ts';
import { monthOf } from './model/months.ts';
import { answerRows, at, ledgerAnswer, NOW, serve, show } from './test/world.tsx';

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
});

/** The page with the invented ledger, read and drawn. */
async function opened(more?: Parameters<typeof serve>[0]) {
  const calls = serve(more);
  const { unmount } = show();
  await screen.findByRole('heading', { name: '今年到现在，钱从哪来、去了哪' });
  return { calls, unmount };
}
const open = async (more?: Parameters<typeof serve>[0]) => (await opened(more)).calls;

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const flowTitle = (months: string) => screen.queryByRole('heading', { name: `${months}，钱从哪来、去了哪` });

/** One payment, and one that came in. */
const paid = (day: string, merchant: string, cents: number, category = '外食', parentCategory = '吃') => ({
  ...{ day, merchant, category, parentCategory },
  ...{ amountCents: cents, kind: Kind.SPENDING, account: '日常信用卡' },
});
const earned = (day: string, merchant: string, cents: number) => ({
  ...{ day, merchant, amountCents: -cents, kind: Kind.INCOME, account: '活期账户' },
});

/** A read that fails: the app is there, but something it needs is not. */
const failing = () => Response.json({ error: { code: 503, message: '', status: 'UNAVAILABLE' } }, { status: 503 });

/** What the app answers when it says no. */
function refused(code: number, status: string, reason: string) {
  const details = [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'money' }];
  return Response.json({ error: { code, message: '', status, details } }, { status: code });
}

/** jsdom has no layout: the detail window's opening is all that shows a click arrived. */
const detail = () => within(screen.getByRole('dialog'));

describe('the page', () => {
  it('sums the chosen months and shows where the money went', async () => {
    await open();
    expect(screen.getByRole('button', { name: /^住，\$31,/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^存下来，/ })).toBeInTheDocument();
    expect(screen.getByText('存下的比例').parentElement).toHaveTextContent(/\d\d%/);
  });

  it('follows a month, and compares it with the same month a year before', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: /^8 月，收入/ }));
    expect(screen.getByRole('heading', { name: '8 月，钱从哪来、去了哪' })).toBeVisible();
    expect(screen.getByRole('heading', { name: /^比去年同期多花 \$/ })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '上个月' }));
    expect(screen.getByRole('heading', { name: /^比上个月多花 \$/ })).toBeVisible();
  });

  it('keeps an explicit comparison in the month link across a reload without a new entry', async () => {
    const { unmount } = await opened();
    const before = history.length;
    fireEvent.click(button(/^8 月，收入/));
    fireEvent.click(button('上个月'));
    expect(location.hash).toBe('#2026-08/2026-08?compare=before');
    expect(history.length).toBe(before);
    unmount();
    show();
    expect(await screen.findByRole('heading', { name: /^比上个月多花 \$/ })).toBeVisible();
    fireEvent.click(button('去年同期'));
    expect(location.hash).toBe('#2026-08/2026-08?compare=year');
  });

  it('reads the year before when asked for it, and has nothing to compare it with', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: '‹ 早一年' }));
    expect(await screen.findByRole('heading', { name: '2025 年 1 月到 12 月，钱从哪来、去了哪' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '花得最多的地方' })).toBeVisible();
    expect(screen.getByText(/^账从 2025\/1\/1 开始，还不能和去年同期比/)).toBeVisible();
    expect(screen.getByRole('button', { name: '‹ 早一年' })).toBeDisabled();
  });

  it('compares with the months before while the ledger does not reach back a year', async () => {
    await open({ '/api/v1/ledger': () => ledgerAnswer({ startDay: '2026-01-01' }) });
    expect(screen.queryByRole('group', { name: '和哪一段比' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '近 3 个月' }));
    expect(screen.getByRole('heading', { name: /^比前 3 个月/ })).toBeVisible();
  });

  it('reads the rows again when past days were replaced by as many rows', async () => {
    let [updateTime, cents] = ['2026-12-21T16:21:30Z', 40_000];
    const rows = () => [earned('2026-12-01', 'Example Employer', 500_000), paid('2026-12-03', '小店', cents)];
    await open({
      '/api/v1/ledger': () => ledgerAnswer({ transactionCount: 2, updateTime: at(updateTime) }),
      '/api/v1/transactions:search': (url) => answerRows(rows())(url),
    });
    const spent = () => screen.getByText('花掉').parentElement;
    expect(spent()).toHaveTextContent('$400');
    [updateTime, cents] = ['2026-12-21T16:30:00Z', 30_000];
    // Back on the page, which reads the ledger again but not its rows; 刷新 reads all there is.
    fireEvent(window, new Event('visibilitychange'));
    await waitFor(() => expect(spent()).toHaveTextContent('$300'));
  });

  it('keeps the numbers it has, and says so, when the rows of a new hand-over cannot be read', async () => {
    let [updateTime, broken] = ['2026-12-21T16:21:30Z', false];
    const rows = [earned('2026-12-01', 'Example Employer', 500_000), paid('2026-12-03', '小店', 40_000)];
    await open({
      '/api/v1/ledger': () => ledgerAnswer({ transactionCount: 2, updateTime: at(updateTime) }),
      '/api/v1/transactions:search': (url) => (broken ? failing() : answerRows(rows)(url)),
    });
    [updateTime, broken] = ['2026-12-21T16:30:00Z', true];
    fireEvent(window, new Event('visibilitychange'));
    expect(await screen.findByText(/^刚交来的账没读到：.*。下面还是原来的账$/)).toBeVisible();
    expect(screen.getByText('花掉').parentElement).toHaveTextContent('$400');
  });

  it('leaves out the net worth while it knows none, and names only the months it has', async () => {
    serve({
      '/api/v1/ledger': () => ledgerAnswer({ startDay: '2026-12-01' }),
      '/api/v1/ledger:queryNetWorth': () => ({}),
    });
    show();
    expect(await screen.findByRole('heading', { name: '12 月（到 21 日），钱从哪来、去了哪' })).toBeVisible();
    await waitFor(() => expect(screen.queryByRole('heading', { name: /净资产/ })).toBeNull());
  });

  it('Back closes a named detail on the same month URL without recording the name', async () => {
    await open();
    fireEvent.click(button(/^8 月，收入/));
    const address = location.href;
    const before = history.length;
    fireEvent.click(button(/^吃，\$/));
    expect(detail().getByRole('heading', { level: 2, name: '吃' })).toBeVisible();
    expect(location.href).toBe(address);
    expect(history.length).toBe(before + 1);
    expect(JSON.stringify(history.state)).not.toContain('吃');
    history.back();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(location.href).toBe(address);
    expect(flowTitle('8 月')).toBeVisible();
  });

  it('Forward restores a stable aggregate in the same entry, then Back still closes it', async () => {
    await open();
    const address = location.href;
    fireEvent.click(button(/^存下来，/));
    const entries = history.length;
    expect(detail().getByRole('heading', { level: 2, name: '存下来的钱' })).toBeVisible();
    history.back();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    history.forward();
    await screen.findByRole('dialog');
    expect(detail().getByRole('heading', { level: 2, name: '存下来的钱' })).toBeVisible();
    expect(location.href).toBe(address);
    expect(history.length).toBe(entries);
    history.back();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(location.href).toBe(address);
  });

  it('reloads the aggregate from the current entry and clears it on Close', async () => {
    history.replaceState({ moneyDetail: 'saved' }, '', '#2026-08/2026-08?compare=before');
    serve();
    show();
    await screen.findByRole('dialog');
    expect(detail().getByRole('heading', { level: 2, name: '存下来的钱' })).toBeVisible();
    fireEvent.click(detail().getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(flowTitle('8 月')).toBeVisible();
    expect(screen.getByRole('heading', { name: /^比上个月多花 \$/ })).toBeVisible();
    expect(history.state).toMatchObject({ moneyDetail: null });
  });

  it('never records a named window and only restores known aggregates in range', () => {
    const month = monthOf('2026-08');
    const months = { from: month - 1, to: month };
    const name = '示例';
    const named: View[] = [
      { view: 'source', name, of: [name] },
      { view: 'merchant', name },
      { view: 'group', name },
      { view: 'category', name, group: name },
      { view: 'account', name },
      { view: 'place', name },
      { view: 'spent', month, group: name },
      { view: 'change', group: name },
    ];
    for (const view of named) expect(detailKey(view)).toBeNull();
    for (const key of [null, name, { view: 'merchant', name }, month - 2, month + 1, month - 0.5])
      expect(restoredDetail({ moneyDetail: key }, months)).toEqual([]);
    const aggregates: View[] = [
      { view: 'saved' },
      { view: 'all' },
      { view: 'worth', month },
      { view: 'change', group: null },
    ];
    for (const view of aggregates) expect(restoredDetail({ moneyDetail: detailKey(view) }, months)).toEqual([view]);
  });

  it('goes deeper inside one window and comes back', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: /^吃，\$/ }));
    expect(detail().getByRole('heading', { level: 2, name: '吃' })).toBeInTheDocument();
    fireEvent.click(detail().getByRole('button', { name: /^8 月/ }));
    expect(detail().getByRole('heading', { level: 2, name: '8 月 · 吃' })).toBeInTheDocument();
    fireEvent.click(detail().getByRole('button', { name: '‹ 返回' }));
    expect(detail().getByRole('heading', { level: 2, name: '吃' })).toBeInTheDocument();
    expect(detail().queryByRole('button', { name: '‹ 返回' })).toBeNull();
  });

  it('splits a change into how often and how much each time', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: /^吃，\+\$/ }));
    expect(detail().getByRole('heading', { level: 2, name: /^吃：比去年同期多 \$/ })).toBeInTheDocument();
    expect(detail().getByRole('button', { name: /^外食，次数 \d+ 变 \d+/ })).toBeInTheDocument();
  });

  it('plays the months one after another and ends on all of them', async () => {
    vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true });
    await open();
    fireEvent.click(screen.getByRole('button', { name: '逐月播放' }));
    expect(screen.getByRole('heading', { name: '1 月，钱从哪来、去了哪' })).toBeVisible();
    act(() => void vi.advanceTimersByTime(1500));
    expect(screen.getByRole('heading', { name: '2 月，钱从哪来、去了哪' })).toBeVisible();
    for (let month = 3; month <= 13; month++) act(() => void vi.advanceTimersByTime(1500));
    expect(screen.getByRole('heading', { name: '今年到现在，钱从哪来、去了哪' })).toBeVisible();
    expect(screen.getByRole('button', { name: '逐月播放' })).toBeVisible();
  });
});

describe('a choice of months', () => {
  it('says so when the ledger holds nothing in them', async () => {
    const start = '2025-07-01';
    await open({
      '/api/v1/ledger': () => ledgerAnswer({ startDay: start }),
      '/api/v1/transactions:search': answerRows(SAMPLE_ROWS.filter(({ day }) => day >= start)),
    });
    fireEvent.click(button('‹ 早一年'));
    fireEvent.click(await screen.findByRole('button', { name: /^2 月，收入 \$0/ }));
    expect(flowTitle('2025 年 2 月')).toBeVisible();
    expect(screen.getByText('这段时间没有账')).toBeVisible();
    fireEvent.click(button(/^9 月，收入/));
    expect(screen.queryByText('这段时间没有账')).toBeNull();
  });

  it.each([
    ['another choice', () => fireEvent.click(button('近 3 个月')), '10 月到 12 月'],
    ['the month it shows', () => fireEvent.click(button(/^2 月，收入/)), '2 月'],
    ['a window', () => fireEvent.click(button(/^吃，\$/)), '2 月'],
  ])('ends the playing with %s, which stays', async (_name, act_, months) => {
    vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true });
    await open();
    fireEvent.click(button('逐月播放'));
    act(() => void vi.advanceTimersByTime(1500));
    act_();
    act(() => void vi.advanceTimersByTime(4000));
    expect(flowTitle(months)).toBeInTheDocument();
    expect(screen.getByText('逐月播放')).toBeInTheDocument();
  });

  it('moves on with the ledger when it is all of the twelve months, and drops a month that is gone', async () => {
    let endDay = '2026-03-31';
    serve({ '/api/v1/ledger': () => ledgerAnswer({ endDay }) });
    show();
    await waitFor(() => expect(flowTitle('最近 12 个月')).toBeVisible());
    const refresh = async (day: string) => {
      const press = await screen.findByRole('button', { name: '刷新' });
      endDay = day;
      fireEvent.click(press);
      await screen.findByRole('button', { name: new RegExp(`^${Number(day.slice(5, 7))} 月，收入`) });
      await waitFor(() => expect(button('刷新')).toBeEnabled());
    };
    fireEvent.click(button('今年'));
    fireEvent.click(button('12 个月'));
    await refresh('2026-04-30');
    // Other months are other rows: until they are read, the page says that it is reading.
    await waitFor(() => expect(flowTitle('最近 12 个月')).toBeVisible());
    expect(button('12 个月')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(button(/^5 月，收入/));
    expect(flowTitle('2025 年 5 月')).toBeVisible();
    await refresh('2026-05-31');
    await waitFor(() => expect(flowTitle('最近 12 个月')).toBeVisible());
  });

  it('is still there after a reload, in an earlier year too', async () => {
    const { unmount } = await opened();
    fireEvent.click(button('‹ 早一年'));
    await waitFor(() => expect(flowTitle('2025 年 1 月到 12 月')).toBeVisible());
    fireEvent.click(button(/^8 月，收入/));
    expect(location.hash).toBe('#2025-08/2025-08');
    unmount();
    show();
    await waitFor(() => expect(flowTitle('2025 年 8 月')).toBeVisible());
    fireEvent.click(button('晚一年 ›'));
    await waitFor(() => expect(flowTitle('今年到现在')).toBeVisible());
    expect(location.hash).toBe('');
  });

  it('is all of the newest year when the address names months the ledger does not have', async () => {
    location.hash = '#2019-08/2019-09';
    await open();
    expect(flowTitle('今年到现在')).toBeVisible();
  });

  it('follows a visited comparison link and discards unsupported choices', async () => {
    await open();
    history.pushState(null, '', '#2026-08/2026-08?compare=before');
    fireEvent(window, new PopStateEvent('popstate'));
    expect(flowTitle('8 月')).toBeVisible();
    expect(screen.getByRole('heading', { name: /^比上个月多花 \$/ })).toBeVisible();
    history.pushState(null, '', '#2026-08/2026-08?compare=unknown');
    fireEvent(window, new PopStateEvent('popstate'));
    expect(location.hash).toBe('#2026-08/2026-08');
    expect(screen.getByRole('heading', { name: /^比去年同期多花 \$/ })).toBeVisible();
  });

  it('offers one button for the same months: in March the year is the last three', async () => {
    serve({ '/api/v1/ledger': () => ledgerAnswer({ endDay: '2026-03-15' }) });
    show();
    fireEvent.click(await screen.findByRole('button', { name: '今年' }));
    expect(button('今年')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('button', { name: '近 3 个月' })).toBeNull();
  });
});

describe('a read that fails', () => {
  it('says that a refresh did not work, over the numbers it had', async () => {
    await open();
    serve({ '/api/v1/ledger': failing });
    fireEvent.click(button('刷新'));
    expect(await screen.findByText(/^没有刷新成功：.+。下面还是原来的账$/)).toBeVisible();
    expect(flowTitle('今年到现在')).toBeVisible();
  });

  it('says so without a network too', async () => {
    await open();
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('no network')));
    fireEvent(window, new Event('offline'));
    fireEvent.click(button('刷新'));
    expect(await screen.findByText(/^没有刷新成功：网络异常/)).toBeVisible();
    fireEvent(window, new Event('online'));
  });

  it('stays with the year it shows when another one cannot be read', async () => {
    await open();
    serve({ '/api/v1/transactions:search': failing });
    fireEvent.click(button('‹ 早一年'));
    expect(await screen.findByText(/^读不到早一年的账：/)).toBeVisible();
    expect(flowTitle('今年到现在')).toBeVisible();
    serve();
    fireEvent.click(button('‹ 早一年'));
    await waitFor(() => expect(flowTitle('2025 年 1 月到 12 月')).toBeVisible());
  });

  it('shows no sums from the rows alone while the balances are being read, and says so when they cannot be', async () => {
    let answer: (response: Response) => void = () => undefined;
    const waiting = new Promise<Response>((resolve) => (answer = resolve));
    serve({ '/api/v1/ledger:queryAccountBalances': () => waiting });
    show();
    await waitFor(() => expect(screen.getByText('正在读账')).toBeVisible());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText('收入')).toBeNull();
    answer(failing());
    expect(await screen.findByText('读不到账')).toBeVisible();
  });

  it('keeps the place of a net worth that is being read or could not be read', async () => {
    let answer: (response: Response) => void = () => undefined;
    const waiting = new Promise<Response>((resolve) => (answer = resolve));
    await open({ '/api/v1/ledger:queryNetWorth': () => waiting });
    const panel = () => within(screen.getByRole('region', { name: '净资产变了多少' }));
    expect(panel().getByText('正在读')).toBeVisible();
    answer(failing());
    expect(await panel().findByText(/^净资产读不到：/)).toBeVisible();
  });
});

describe('the windows', () => {
  const december = (rows: Parameters<typeof answerRows>[0]) => ({ '/api/v1/transactions:search': answerRows(rows) });

  it('shows behind 其他收入 what its ribbon holds', async () => {
    const pays = [9_000, 800, 700, 600, 500, 40, 30].map((dollars, at) =>
      earned('2026-12-05', `来源${at + 1}`, dollars * 100),
    );
    await open(december(pays));
    fireEvent.click(button(/^其他收入，\$70/));
    expect(detail().getByText('今年到现在')).toHaveTextContent('$70');
    expect(detail().getByText('来源7')).toBeInTheDocument();
    expect(detail().queryByText('来源1')).toBeNull();
  });

  it('repeats for a shop the number that opened it, and names the longer sum', async () => {
    await open(december([paid('2025-11-03', '拉面馆', 1_100), paid('2026-02-03', '拉面馆', 2_000)]));
    fireEvent.click(button(/^吃，\$20/));
    fireEvent.click(detail().getByRole('button', { name: /^拉面馆，\$20，1 笔/ }));
    expect(detail().getByText('今年到现在')).toHaveTextContent('$20');
    expect(detail().getByText('笔数')).toHaveTextContent('1');
    expect(detail().getByText('2025 年 11 月到 2026 年 12 月')).toHaveTextContent('$31');
  });

  it('names the refund that a list leaves out', async () => {
    const rows = [
      paid('2026-12-02', '拉面馆', 100_000),
      paid('2026-12-03', '海边民宿', 32_000, '住宿', '旅行'),
      paid('2026-12-04', '航空公司', -126_000, '机票', '旅行'),
      paid('2025-12-04', '航空公司', 300_000, '机票', '旅行'),
    ];
    await open(december(rows));
    fireEvent.click(button(/^旅行的退款，\$940/));
    expect(detail().getAllByText('另有退款：航空公司 −$1,260')).toHaveLength(1);
    fireEvent.click(detail().getByRole('button', { name: '关闭' }));
    fireEvent.click(button(/^到手的钱，/));
    expect(detail().getByText('另有退款：旅行 −$940')).toBeInTheDocument();
    expect(detail().getByRole('button', { name: /^吃，\$1,000，100%/ })).toBeInTheDocument();
  });

  it('opens a category that shares the last name in the comparison', async () => {
    const names = ['一', '二', '三', '四', '五', '六', '健康', '宠物'];
    const rows = ['2025', '2026'].flatMap((year, more) =>
      names.map((name, at) => paid(`${year}-02-02`, `${name}店`, 10_000 * (9 - at) + more * 1_000, name, '')),
    );
    await open(december(rows));
    fireEvent.click(button(/^其余类别，\+\$/));
    fireEvent.click(detail().getByRole('button', { name: /^健康，次数/ }));
    expect(detail().getByRole('heading', { level: 2, name: '健康' })).toBeInTheDocument();
  });
});

describe('how the ledger stands', () => {
  /** The five steps, in the window that the line at the end of the facts opens. */
  const step = (name: string) =>
    detail()
      .getAllByRole('listitem')
      .find((item) => item.textContent.includes(name));

  it('says when it came, that it was checked and what is left out', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: /^今天 .* 收到，对上了$/ }));
    expect(step('收账')).toHaveTextContent('收到');
    expect(step('对账')).toHaveTextContent('和来源一致');
    expect(step('归类')).toHaveTextContent('1 笔不计入');
    await waitFor(() => expect(step('备份')).toHaveTextContent('今天'));
  });

  it('names a refused hand-over, a late one and the days it lacks', async () => {
    const answer = ledgerAnswer({
      stale: true,
      refusal: { refuseTime: timestampFromDate(NOW), code: ErrorCode.SPENDING_DIFFERS },
      missingRanges: [{ startDay: '2026-05-02', endDay: '2026-05-04' }],
    });
    await open({ '/api/v1/ledger': () => answer });
    fireEvent.click(screen.getByRole('button', { name: /^收账：停在今天/ }));
    expect(step('收账')).toHaveTextContent('停在今天');
    expect(step('对账')).toHaveTextContent('花费对不上');
    expect(step('日期')).toHaveTextContent('缺 2026/5/2 到 2026/5/4');
  });

  it('lists the payments without a category at a tap, and warns only when they are a real part of the month', async () => {
    const sorted = [paid('2026-12-02', '超市', 100_000), paid('2026-07-02', '超市', 100_000)];
    const rows = [...sorted, paid('2026-07-09', '不认识的店', 90_000, '', ''), paid('2026-12-09', '小摊', 400, '', '')];
    await open({ '/api/v1/transactions:search': answerRows(rows) });
    fireEvent.click(button(/^今天 .* 收到，对上了$/));
    expect(step('归类')).toHaveTextContent('2 笔没有分类');
    expect(detail().getByRole('heading', { name: '没有分类的 2 笔，在 Copilot 里选类别' })).toBeInTheDocument();
    expect(detail().getByText('不认识的店')).toBeInTheDocument();
    cleanup();
    await open({ '/api/v1/transactions:search': answerRows([...rows, paid('2026-12-10', '大店', 90_000, '', '')]) });
    fireEvent.click(button('归类：3 笔没有分类'));
    expect(detail().getByText('大店')).toBeInTheDocument();
  });

  it('says on an empty ledger that the first hand-over was refused', async () => {
    const refusal = { refuseTime: timestampFromDate(NOW), code: ErrorCode.SPENDING_DIFFERS };
    serve({ '/api/v1/ledger': () => ledgerAnswer({ startDay: '', endDay: '', transactionCount: 0, refusal }) });
    show();
    expect(await screen.findByText(/^对账：花费对不上，今天 .*没收$/)).toBeVisible();
  });

  it('starts from an empty ledger with the import, and says so when a login ran out', async () => {
    serve({ '/api/v1/ledger': () => ledgerAnswer({ startDay: '', endDay: '', transactionCount: 0 }) });
    const { unmount } = show();
    expect(await screen.findByText('还没有账')).toBeVisible();
    unmount();
    serve({ '/api/v1/ledger': () => refused(401, 'UNAUTHENTICATED', 'UNAUTHORIZED') });
    show();
    expect(await screen.findByText('登录已过期')).toBeVisible();
  });
});

describe('the import', () => {
  const CSV = [
    'date,name,amount,status,category,parent category,excluded,type,account,account mask,note',
    '2024-05-02,街角超市,45.10,posted,买菜,吃,false,regular,日常信用卡,1111,私人备注',
    '2025-02-01,重复的日子,10,posted,买菜,吃,false,regular,日常信用卡,1111,',
  ].join('\n');

  async function choose(text: string, answer: () => unknown = () => ledgerAnswer()) {
    const calls = await open({ '/api/v1/ledger:import': answer });
    fireEvent.click(screen.getByRole('button', { name: '导入历史' }));
    const file = new File([text], 'export.csv', { type: 'text/csv' });
    fireEvent.change(screen.getByLabelText('选文件'), { target: { files: [file] } });
    return calls;
  }

  it('fills only the days the ledger lacks, without the note', async () => {
    const calls = await choose(CSV);
    expect(await screen.findByText(/^会写进 1 笔/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '开始导入' }));
    await waitFor(() => expect(screen.queryByText('开始导入')).toBeNull());
    const sent = calls.filter(({ path }) => path === '/api/v1/ledger:import').map(({ body }) => body);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ start_day: '2024-05-02', end_day: '2024-12-31' });
    expect(sent[0]).toMatchObject({ transactions: [{ account: '日常信用卡', account_ending: '1111' }] });
    expect(JSON.stringify(sent)).not.toMatch(/私人备注/);
  });

  it('says that it failed when its window was closed meanwhile', async () => {
    let answer: (response: Response) => void = () => undefined;
    const calls = await choose(CSV, () => new Promise<Response>((resolve) => (answer = resolve)));
    await screen.findByText(/^会写进 1 笔/);
    fireEvent.click(button('开始导入'));
    await waitFor(() => expect(calls.map(({ path }) => path)).toContain('/api/v1/ledger:import'));
    fireEvent.click(button('关闭'));
    answer(refused(409, 'ABORTED', 'RESTORE_RUNNING'));
    expect(await screen.findByText(/^导入停在一半：.+。再导入一次会接着来$/)).toBeVisible();
  });

  it('says what is wrong with a file it cannot read', async () => {
    await choose('a,b\n1,2');
    expect(await screen.findByRole('alert')).toHaveTextContent('这个文件里没有这些列');
    expect(screen.getByRole('button', { name: '开始导入' })).toBeDisabled();
  });

  it.each([false, true])('commits the confirmed balance preview without reuploading (stale: %s)', async (stale) => {
    let version = 'b0';
    const stagedCalls: unknown[] = [];
    const calls = await open({
      '/api/v1/ledger:stageBalanceImport': (_url, body) => {
        stagedCalls.push(body);
        const input = body as { session_id: string; row_offset?: number; balances: unknown[] };
        return toWire(
          StageBalanceImportResponseSchema,
          create(StageBalanceImportResponseSchema, {
            sessionId: input.session_id,
            stagedRowCount: (input.row_offset ?? 0) + input.balances.length,
          }),
        );
      },
      '/api/v1/ledger:previewBalanceImport': (url) =>
        toWire(
          PreviewBalanceImportResponseSchema,
          create(PreviewBalanceImportResponseSchema, {
            sessionId: url.searchParams.get('session_id') ?? '',
            etag: version,
            startDay: '2026-01-01',
            endDay: '2026-12-21',
            rowCount: 3,
            accountCount: 3,
            addedCount: 2,
            changedCount: 1,
            deletedCount: version === 'b0' ? 0 : 1,
            accounts: [
              {
                account: '',
                accountEnding: '',
                kind: AccountKind.SAVINGS,
                firstDay: '2026-01-01',
                lastDay: '2026-01-01',
                rowCount: 1,
              },
              {
                account: 'Example Bank',
                accountEnding: '0001',
                kind: AccountKind.CHECKING,
                firstDay: '2026-01-01',
                lastDay: '2026-01-01',
                rowCount: 1,
              },
              {
                account: 'Example Bank',
                accountEnding: '0001',
                kind: AccountKind.LOAN,
                firstDay: '2026-01-01',
                lastDay: '2026-01-01',
                rowCount: 1,
              },
            ],
          }),
        ),
      '/api/v1/ledger:commitBalanceImport': (_url, body) => {
        if ((body as { etag: string }).etag !== version) return refused(409, 'ABORTED', 'BALANCE_IMPORT_STALE');
        return toWire(
          CommitBalanceImportResponseSchema,
          create(CommitBalanceImportResponseSchema, {
            startDay: '2026-01-01',
            endDay: '2026-12-21',
            rowCount: 3,
            addedCount: 2,
            changedCount: 1,
            deletedCount: version === 'b0' ? 0 : 1,
          }),
        );
      },
    });
    fireEvent.click(screen.getByRole('button', { name: '导入历史' }));
    fireEvent.click(screen.getByRole('tab', { name: '每日账户余额（JSON）' }));
    const payload = JSON.stringify({
      format: 'ledger-balances',
      version: 1,
      start_day: '2026-01-01',
      end_day: '2026-12-21',
      balances: [
        { date: '2026-01-01', account: '', kind: 'savings', balance: 500 },
        { date: '2026-01-01', account: 'Example Bank', account_mask: '0001', kind: 'checking', balance: 1200.5 },
        { date: '2026-01-01', account: 'Example Bank', account_mask: '0001', kind: 'loan', balance: 9500 },
      ],
    });
    const file = new File([payload], 'balances.json', { type: 'application/json' });
    fireEvent.change(screen.getByLabelText('选余额 JSON 文件'), { target: { files: [file] } });

    expect(await screen.findByText('新增 2')).toBeVisible();
    expect(screen.getByText('变更 1')).toBeVisible();
    expect(screen.getByText('删除 0')).toBeVisible();
    expect(screen.getByText('（无名称）')).toBeVisible();
    expect(screen.getByText('贷款（负债）')).toBeVisible();
    // Before confirming: commit has NOT been called yet.
    expect(calls.some(({ path }) => path === '/api/v1/ledger:commitBalanceImport')).toBe(false);

    const commits = () => calls.filter(({ path }) => path === '/api/v1/ledger:commitBalanceImport');
    if (stale) {
      version = 'b1';
      fireEvent.click(button('确认写入余额'));
      expect(await screen.findByRole('alert')).toHaveTextContent('预览后线上余额已更新，未写入');
      expect(screen.queryByRole('button', { name: '确认写入余额' })).toBeNull();
      fireEvent.click(button('刷新预览'));
      expect(await screen.findByText('删除 1')).toBeVisible();
      expect(commits()).toHaveLength(1);
      expect(commits()[0]?.body).toMatchObject({ etag: 'b0' });
    }
    fireEvent.click(button('确认写入余额'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(stagedCalls).toHaveLength(1);
    expect(commits()).toHaveLength(stale ? 2 : 1);
    expect(commits().at(-1)?.body).toMatchObject({
      etag: version,
      session_id: (stagedCalls[0] as { session_id: string }).session_id,
    });
  });

  it('rejects an invalid balances JSON file upfront with exact 1-based row number and makes zero network calls', async () => {
    const calls = await open();
    fireEvent.click(screen.getByRole('button', { name: '导入历史' }));
    fireEvent.click(screen.getByRole('tab', { name: '每日账户余额（JSON）' }));
    const bad = JSON.stringify({
      format: 'ledger-balances',
      version: 1,
      start_day: '2026-01-01',
      end_day: '2026-12-21',
      balances: [
        { date: '2026-01-01', account: 'Example Bank', kind: 'checking', balance: 100 },
        { date: '2026-01-02', account: 'Example Secret', kind: 'checking', balance: 12.345 },
      ],
    });
    const file = new File([bad], 'bad.json', { type: 'application/json' });
    fireEvent.change(screen.getByLabelText('选余额 JSON 文件'), { target: { files: [file] } });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('第 2 条：balance 最多保留两位小数');
    expect(alert.textContent).not.toMatch(/Example Secret|12\.345/);
    expect(screen.getByRole('button', { name: '确认写入余额' })).toBeDisabled();
    expect(calls.some(({ path }) => path.includes('BalanceImport'))).toBe(false);
  });
});

describe('paginated account balances read path', () => {
  it('follows next_page_token across multiple QueryAccountBalances pages', async () => {
    await open({
      '/api/v1/transactions:search': answerRows([earned('2026-12-01', '公司工资', 400_000)]),
      '/api/v1/ledger:queryAccountBalances': (url) => {
        const token = url.searchParams.get('page_token') ?? '';
        if (token === '') {
          return toWire(
            QueryAccountBalancesResponseSchema,
            create(QueryAccountBalancesResponseSchema, {
              balances: [
                {
                  day: '2026-12-09',
                  account: '股票账户',
                  accountEnding: '',
                  kind: AccountKind.STOCK_PLAN,
                  balanceCents: 2_000_000,
                },
              ],
              nextPageToken: 'page-2',
            }),
          );
        }
        return toWire(
          QueryAccountBalancesResponseSchema,
          create(QueryAccountBalancesResponseSchema, {
            balances: [
              {
                day: '2026-12-10',
                account: '股票账户',
                accountEnding: '',
                kind: AccountKind.STOCK_PLAN,
                balanceCents: 2_600_000,
              },
              {
                day: '2026-12-10',
                account: '示例车贷',
                accountEnding: '0099',
                kind: AccountKind.LOAN,
                balanceCents: 1_500_000,
              },
            ],
          }),
        );
      },
    });
    // Stock vest across pages 1 -> 2 ($6,000) is counted; loan balance ($15,000) is NOT counted as income or savings.
    expect(screen.getByText('收入（含估算）').parentElement).toHaveTextContent('$10,000');
    expect(screen.queryByRole('region', { name: '待查条目' })).toBeNull();
  });
});

describe('classification rules in the UI', () => {
  it('shows stock income branch, estimated badge, and prominent 待查 drawer without distorting totals', async () => {
    const balances = toWire(
      QueryAccountBalancesResponseSchema,
      create(QueryAccountBalancesResponseSchema, {
        balances: [
          {
            day: '2026-12-09',
            account: '股票账户',
            accountEnding: '',
            kind: AccountKind.STOCK_PLAN,
            balanceCents: 2_000_000,
          },
          {
            day: '2026-12-10',
            account: '股票账户',
            accountEnding: '',
            kind: AccountKind.STOCK_PLAN,
            balanceCents: 2_500_000,
          },
          {
            day: '2026-12-14',
            account: '养老401k',
            accountEnding: '',
            kind: AccountKind.RETIREMENT_401K,
            balanceCents: 4_000_000,
          },
          {
            day: '2026-12-18',
            account: '养老401k',
            accountEnding: '',
            kind: AccountKind.RETIREMENT_401K,
            balanceCents: 4_000_000,
          },
          // Unexplained single-day jump -> 待查, excluded from income and spending
          {
            day: '2026-12-19',
            account: '养老401k',
            accountEnding: '',
            kind: AccountKind.RETIREMENT_401K,
            balanceCents: 5_200_000,
          },
        ],
      }),
    );
    await open({
      '/api/v1/transactions:search': answerRows([
        earned('2026-12-01', '公司工资', 400_000),
        paid('2026-12-03', '街角超市', 50_000),
      ]),
      '/api/v1/ledger:queryAccountBalances': () => balances,
    });
    // Income = $4,000 paycheck + $5,000 stock vest = $9,000 (the $12,000 jump is excluded!)
    expect(screen.getByText('收入（含估算）').parentElement).toHaveTextContent('$9,000');
    expect(screen.getByText('花掉').parentElement).toHaveTextContent('$500');
    expect(screen.getByRole('button', { name: /^股票收入（估算），\$5,000/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^股票账户（估算），\$5,000/ })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: '待查条目' })).toHaveTextContent('1 条');
    fireEvent.click(button('查看待查'));
    expect(detail().getByRole('heading', { level: 2, name: '待查条目' })).toBeVisible();
    expect(detail().getByText(/养老401k单日余额跳动/)).toBeVisible();
  });

  it('says of the pay alone that it is what is left after the tax', async () => {
    await open({
      '/api/v1/transactions:search': answerRows([
        earned('2026-12-01', '公司工资', 400_000),
        earned('2026-12-02', '存款利息', 10_000),
      ]),
    });
    fireEvent.click(button(/^存款利息，\$/));
    expect(detail().getByRole('heading', { level: 2, name: '存款利息' })).toBeVisible();
    expect(detail().queryByText(/^这是到手的数/)).toBeNull();
    fireEvent.click(detail().getByRole('button', { name: '关闭' }));
    fireEvent.click(button(/^公司工资，\$/));
    expect(detail().getByText(/^这是到手的数/)).toBeVisible();
  });

  it('shows the three-part income, transfers, and market view with exact holdings vesting and retirement', async () => {
    const balances = toWire(
      QueryAccountBalancesResponseSchema,
      create(QueryAccountBalancesResponseSchema, {
        balances: [
          {
            day: '2026-12-01',
            account: '示例股票计划',
            accountEnding: '0001',
            kind: AccountKind.STOCK_PLAN,
            balanceCents: 1_000_000,
          },
          {
            day: '2026-12-10',
            account: '示例股票计划',
            accountEnding: '0001',
            kind: AccountKind.STOCK_PLAN,
            balanceCents: 1_500_000,
          },
          {
            day: '2026-12-01',
            account: '示例养老401k',
            accountEnding: '0002',
            kind: AccountKind.RETIREMENT_401K,
            balanceCents: 4_000_000,
          },
          {
            day: '2026-12-15',
            account: '示例养老401k',
            accountEnding: '0002',
            kind: AccountKind.RETIREMENT_401K,
            balanceCents: 4_120_000,
          },
          {
            day: '2026-12-01',
            account: '示例国债账户',
            accountEnding: '0003',
            kind: AccountKind.INVESTMENT,
            balanceCents: 10_000_000,
          },
          {
            day: '2026-12-31',
            account: '示例国债账户',
            accountEnding: '0003',
            kind: AccountKind.INVESTMENT,
            balanceCents: 10_040_000,
          },
        ],
      }),
    );
    const holdings = toWire(
      QueryAccountHoldingsResponseSchema,
      create(QueryAccountHoldingsResponseSchema, {
        holdings: [
          {
            day: '2026-12-01',
            account: '示例股票计划',
            accountEnding: '0001',
            security: 'EXMP',
            unitsMicros: '100000000',
            priceMicros: '100000000',
          },
          {
            day: '2026-12-10',
            account: '示例股票计划',
            accountEnding: '0001',
            security: 'EXMP',
            unitsMicros: '150000000',
            priceMicros: '100000000',
          },
        ],
      }),
    );
    await open({
      '/api/v1/transactions:search': answerRows([
        earned('2026-12-01', '示例雇主工资', 400_000),
        { ...earned('2026-12-15', 'Employee Contribution', 120_000), account: '示例养老401k', accountEnding: '0002' },
        paid('2026-12-03', '街角超市', 50_000),
      ]),
      '/api/v1/ledger:queryAccountBalances': () => balances,
      '/api/v1/ledger:queryAccountHoldings': () => holdings,
    });
    const earnedPanel = screen.getByRole('heading', { name: '挣到的钱' }).closest('section');
    expect(earnedPanel).not.toBeNull();
    const earnedScope = within(earnedPanel!);
    expect(earnedScope.getByText('到手工资')).toBeInTheDocument();
    expect(earnedScope.getByText('退休存入')).toBeInTheDocument();
    expect(earnedScope.getByText('单列')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '转来转去的钱' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '账面涨跌' })).toBeInTheDocument();
    expect(screen.getByText('不算收入')).toBeInTheDocument();
    expect(earnedScope.getByText('到手工资').closest('.income-bucket')).toHaveTextContent('$4,000');
    expect(earnedScope.getByText('归属股票').closest('.income-bucket')).toHaveTextContent('$5,000');
    expect(earnedScope.getByText('利息与分红').closest('.income-bucket')).toHaveTextContent('$400');
    expect(earnedScope.getByText('退休存入').closest('.retirement-block')).toHaveTextContent('$1,200');
  });

  it('says that there is no data, not 0, for stock and 401(k) that nothing in the ledger could show', async () => {
    await open();
    const earnedPanel = screen.getByRole('heading', { name: '挣到的钱' }).closest('section')!;
    const scope = within(earnedPanel);
    expect(scope.getByText('归属股票').closest('.income-bucket')).toHaveTextContent('没有数据');
    expect(scope.getByText('退休存入').closest('.retirement-block')).toHaveTextContent('没有数据');
    expect(scope.getByText('到手工资').closest('.income-bucket')).not.toHaveTextContent('没有数据');
  });
});

describe('stale account notice', () => {
  it('stays hidden when no account is stale', async () => {
    await open();
    expect(screen.queryByRole('region', { name: '余额停更提醒' })).toBeNull();
  });

  it('lists stale accounts inline with Copilot reconnect guidance when 1–3 accounts are stale', async () => {
    await open({
      '/api/v1/ledger': () =>
        ledgerAnswer({
          staleAccounts: [
            {
              account: '券商账户',
              accountEnding: '0042',
              kind: AccountKind.INVESTMENT,
              unchangedDays: 24,
              lastChangedDay: '2026-11-27',
            },
            {
              account: '日常信用卡',
              accountEnding: '1111',
              kind: AccountKind.CREDIT,
              unchangedDays: 21,
              lastChangedDay: '2026-11-30',
            },
          ],
        }),
    });
    const bar = screen.getByRole('region', { name: '余额停更提醒' });
    expect(bar).toHaveTextContent('2 个账户余额超过 20 天未变动');
    expect(bar).toHaveTextContent('请去 Copilot 重新连接');
    expect(bar).toHaveTextContent('券商账户 ··0042');
    expect(bar).toHaveTextContent('24 天未变');
    expect(bar).toHaveTextContent('日常信用卡 ··1111');
    expect(bar).toHaveTextContent('21 天未变');
    expect(within(bar).queryByRole('button', { name: /查看全部/ })).toBeNull();
  });

  it('shows the top 3 inline and opens a full table dialog when more than 3 accounts are stale', async () => {
    await open({
      '/api/v1/ledger': () =>
        ledgerAnswer({
          staleAccounts: [
            {
              account: '账户一',
              accountEnding: '0001',
              kind: AccountKind.INVESTMENT,
              unchangedDays: 28,
              lastChangedDay: '2026-11-23',
            },
            {
              account: '账户二',
              accountEnding: '0002',
              kind: AccountKind.RETIREMENT_401K,
              unchangedDays: 25,
              lastChangedDay: '2026-11-26',
            },
            {
              account: '账户三',
              accountEnding: '0003',
              kind: AccountKind.CHECKING,
              unchangedDays: 22,
              lastChangedDay: '2026-11-29',
            },
            {
              account: '',
              accountEnding: '',
              kind: AccountKind.HSA,
              unchangedDays: 20,
              lastChangedDay: '2026-12-01',
            },
          ],
        }),
    });
    const bar = screen.getByRole('region', { name: '余额停更提醒' });
    expect(bar).toHaveTextContent('4 个账户余额超过 20 天未变动');
    expect(bar).toHaveTextContent('账户一 ··0001');
    expect(bar).not.toHaveTextContent('（无名称）');
    fireEvent.click(within(bar).getByRole('button', { name: '查看全部 4 个' }));
    expect(detail().getByRole('heading', { level: 2, name: '余额长时间未变动的账户' })).toBeVisible();
    expect(detail().getByText('（无名称）')).toBeVisible();
    expect(detail().getByText('20 天')).toBeVisible();
  });
});
