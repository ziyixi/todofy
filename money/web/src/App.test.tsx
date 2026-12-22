import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { ErrorCode } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import { timestampFromDate } from '@ziyixi/proto/protobuf/wkt';
import { ledgerAnswer, NOW, serve, show } from './test/world.tsx';

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
});

/** The page with the invented ledger, read and drawn. */
async function open(more?: Parameters<typeof serve>[0]) {
  const calls = serve(more);
  show();
  await screen.findByRole('heading', { name: '今年到现在，钱从哪来、去了哪' });
  return calls;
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

  it('leaves out the net worth while it knows none, and names only the months it has', async () => {
    serve({
      '/api/v1/ledger': () => ledgerAnswer({ startDay: '2026-12-01' }),
      '/api/v1/ledger:queryNetWorth': () => ({}),
    });
    show();
    expect(await screen.findByRole('heading', { name: '12 月（到 21 日），钱从哪来、去了哪' })).toBeVisible();
    expect(screen.queryByRole('heading', { name: /净资产/ })).toBeNull();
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

  it('starts from an empty ledger with the import, and says so when a login ran out', async () => {
    serve({ '/api/v1/ledger': () => ledgerAnswer({ startDay: '', endDay: '', transactionCount: 0 }) });
    const { unmount } = show();
    expect(await screen.findByText('还没有账')).toBeVisible();
    unmount();
    const details = [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'UNAUTHORIZED', domain: 'money' }];
    const error = { code: 401, message: '', status: 'UNAUTHENTICATED', details };
    serve({ '/api/v1/ledger': () => Response.json({ error }, { status: 401 }) });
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

  async function choose(text: string) {
    const calls = await open({ '/api/v1/ledger:import': () => ledgerAnswer() });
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

  it('says what is wrong with a file it cannot read', async () => {
    await choose('a,b\n1,2');
    expect(await screen.findByRole('alert')).toHaveTextContent('这个文件里没有这些列');
    expect(screen.getByRole('button', { name: '开始导入' })).toBeDisabled();
  });
});
