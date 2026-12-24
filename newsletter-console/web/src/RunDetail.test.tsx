import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { routerHref } from './RunDetail.tsx';
import { BLOCKED_RUN, READY_RUN, fixture, serve, show, world } from './test/world.tsx';

const part = (run: string, name: string): string => `#/${run}?part=${name}`;
const section = async (name: string) => within(await screen.findByRole('region', { name }));

describe('the 10-28 run (selection ran out of its frozen 150-second budget)', () => {
  it('says what stopped it in plain words, with the budget the run froze and the call in flight', async () => {
    serve(world());
    show(`#/${BLOCKED_RUN}`);
    const panel = await section('未发出：选题超出节点预算');
    expect(await panel.findByText('订阅源 部分失败 1/3：arXiv 超时')).toBeVisible();
    expect(
      await panel.findByText(
        '选题 · 超出节点预算 · 用时 161 秒（预算 150 秒，含会话关闭最多约 30 秒） · 模型回合开始 1 次、完成 0 次',
      ),
    ).toBeVisible();
    expect(panel.getByText('→ 运行停止：没有可发布内容')).toBeVisible();
    expect(panel.getByText('timeout')).toBeVisible();
  });

  it('names the direction that failed, and a feed by its ID when the sources cannot be read', async () => {
    const blocked = fixture('run-blocked-selection-timeout');
    const failure = { node_id: 'discovery', item_id: '03-world', kind: 'node_budget', error_code: 'timeout' };
    const answers = world({ [`/api/v1/${BLOCKED_RUN}`]: { ...blocked, failure } });
    delete answers['/api/v1/sourceCatalog'];
    serve(answers);
    show(`#/${BLOCKED_RUN}`);
    const panel = await section('未发出：搜集超出节点预算');
    expect(panel.getByText('搜集（世界） · 超出节点预算')).toBeVisible();
    expect(panel.getByText('订阅源 部分失败 1/3：synthetic-arxiv 超时')).toBeVisible();
  });

  it('leads from what stopped it to that model call, from whichever part is open', async () => {
    const scrolled = vi.fn();
    // jsdom has no layout, and so no scrollIntoView to spy on.
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled(this.id);
    };
    serve(world());
    show(`#/${BLOCKED_RUN}`);
    const link = await (await section('未发出：选题超出节点预算')).findByRole('link', { name: '查看这次模型调用' });
    const row = 'call-00000000-0000-4000-8000-000000007803';
    fireEvent.click(link);
    await waitFor(() => {
      expect(scrolled.mock.calls).toEqual([[row]]);
    });
    expect(window.location.hash).toBe(part(BLOCKED_RUN, 'calls'));
    fireEvent.click(link);
    expect(scrolled.mock.calls).toEqual([[row], [row]]);
    // Opened by its own tab, the part stays where the reader is.
    const parts = within(screen.getByRole('navigation', { name: '这次运行的记录' }));
    fireEvent.click(parts.getByRole('link', { name: '线索去向' }));
    await section('检索漏斗');
    fireEvent.click(parts.getByRole('link', { name: '模型调用' }));
    await section('模型调用');
    expect(scrolled).toHaveBeenCalledTimes(2);
  });

  it('draws the selection past its budget on the timeline, with a table twin', async () => {
    serve(world());
    show(`#/${BLOCKED_RUN}`);
    const timeline = await section('节点时间线');
    const rows = within(timeline.getByRole('list', { name: '节点时间线' })).getAllByRole('listitem');
    const selection = rows.find((row) => row.textContent?.includes('选题'));
    expect(selection).toHaveTextContent('161 秒 / 150 秒■超出预算');
    expect(selection?.querySelector('.bar.over')).not.toBeNull();
    expect(rows.find((row) => row.textContent?.includes('规划'))).toHaveTextContent('未开始');
    expect(timeline.getByRole('table')).toBeInTheDocument();
  });

  it('lists the model calls with their turns, the failed one without a Router answer', async () => {
    serve(world());
    show(part(BLOCKED_RUN, 'calls'));
    const calls = await section('模型调用');
    const row = (await calls.findAllByRole('row'))[1];
    expect(row).toHaveTextContent('选题');
    expect(row).toHaveTextContent('没有回答');
    expect(row).toHaveTextContent('■失败');
    expect(row).toHaveTextContent('0/1');
    expect(row).toHaveTextContent('只有会话记录');
  });

  it('says why there is no delivery, and never calls the unused mail service 正常', async () => {
    serve(world());
    show(part(BLOCKED_RUN, 'outside'));
    const delivery = await section('投递');
    expect(delivery.getByText('这次运行没有生成期刊，所以没有投递。')).toBeVisible();
    const mail = (await section('外部接口'))
      .getAllByRole('listitem')
      .find((row) => row.textContent?.includes('邮件服务'));
    expect(mail).toHaveTextContent('没有调用');
  });
});

describe('a delivered run', () => {
  it('shows one kind of record at a time under the timeline, as the address says', async () => {
    serve(world());
    show(`#/${READY_RUN}`);
    await section('检索漏斗');
    // The word 今天 has for what the feeds sent: 线索 is the number the flow counts.
    expect((await section('运行概况')).getByText('2/3 正常 · 送来 7 条')).toBeVisible();
    const parts = within(screen.getByRole('navigation', { name: '这次运行的记录' }));
    expect(parts.getByRole('link', { name: '线索去向' })).toHaveAttribute('aria-current', 'page');
    expect(parts.getByRole('link', { name: '模型调用' })).toHaveAttribute('href', part(READY_RUN, 'calls'));
    expect(screen.queryByRole('region', { name: '模型调用' })).toBeNull();
  });

  it('opens each answered call in Model Router, and its mapped nodes into their items', async () => {
    serve(world());
    show(part(READY_RUN, 'calls'));
    const calls = await section('模型调用');
    const links = await calls.findAllByRole('link', { name: '在 Model Router 中查看' });
    expect(links).toHaveLength(5);
    expect(links[0]).toHaveAttribute(
      'href',
      `${import.meta.env.VITE_MODEL_ROUTER_URL}#/requests/00000000-0000-4000-8000-000000009711`,
    );
    // A call has the ID of what it was about: a direction or a story, each by the name it has on the timeline.
    expect(calls.getByText('搜集 · AI')).toBeVisible();
    expect(calls.getByText('撰写 · 合成选题：港口？')).toBeVisible();
    const timeline = await section('节点时间线');
    fireEvent.click(timeline.getByRole('button', { name: '2/2 完成' }));
    expect(timeline.getByText('世界')).toBeVisible();
  });

  it('says what became of each story, and links the issue it sent', async () => {
    serve(world());
    show(part(READY_RUN, 'stories'));
    const stories = await section('选题');
    expect(stories.getByText('合成选题：港口')).toBeVisible();
    expect(stories.getByText('通过')).toBeVisible();
    window.location.hash = part(READY_RUN, 'outside');
    const delivery = await section('投递');
    expect(delivery.getByText('邮件服务已接收不代表已进入收件箱。')).toBeVisible();
    expect(delivery.getByRole('link', { name: '阅读这一期 →' })).toHaveAttribute(
      'href',
      '#/issues/00000000-0000-4000-8000-000000000027',
    );
  });

  it('says 上线前未记录 for a call recorded before purposes and times were', async () => {
    serve(
      world({
        [`/api/v1/${READY_RUN}/modelCalls`]: {
          model_calls: [
            {
              name: `${READY_RUN}/modelCalls/00000000-0000-4000-8000-000000007700`,
              node_id: 'selection',
              requested_model: 'gpt-6.1-sol',
              state: 'completed',
              turn_count: 1,
              completed_turn_count: 1,
              input_tokens: 100,
            },
          ],
        },
      }),
    );
    show(part(READY_RUN, 'calls'));
    const row = (await (await section('模型调用')).findAllByRole('row'))[1];
    expect(row?.textContent?.match(/上线前未记录/g)?.length).toBeGreaterThanOrEqual(3);
  });

  it('links only a Router request name, never another value', () => {
    expect(routerHref('requests/00000000-0000-4000-8000-000000009711')).toBe(
      `${import.meta.env.VITE_MODEL_ROUTER_URL}#/requests/00000000-0000-4000-8000-000000009711`,
    );
    for (const name of [
      'requests/x',
      'conversations/00000000-0000-4000-8000-000000009711',
      'javascript:alert(1)',
      '',
    ]) {
      expect(routerHref(name)).toBeNull();
    }
  });
});

describe('a run read again', () => {
  const at = `/api/v1/${READY_RUN}`;
  const refresh = async (): Promise<void> => {
    fireEvent.click(await screen.findByRole('button', { name: '刷新' }));
  };

  it('keeps the page when a later read fails', async () => {
    const answers = world();
    const requested = serve(answers);
    show(`#/${READY_RUN}`);
    await section('节点时间线');
    delete answers[at];
    await refresh();
    await waitFor(() => {
      expect(requested.filter((url) => url === at)).toHaveLength(2);
    });
    expect(await section('节点时间线')).toBeDefined();
    expect(screen.queryByText(/这次运行读不到/)).toBeNull();
  });

  it('reads the calls again when the run has ended', async () => {
    const running = { ...fixture('run-ready'), state: 'running', end_time: undefined };
    const answers = world({ [at]: running, [`${at}/modelCalls`]: {} });
    serve(answers);
    show(part(READY_RUN, 'calls'));
    const calls = await section('模型调用');
    expect(await calls.findByText('这次运行没有模型调用。')).toBeVisible();
    Object.assign(answers, world());
    await refresh();
    expect((await calls.findAllByRole('row')).length).toBeGreaterThan(1);
  });
});

describe('the retrieval funnel and must-know tracking', () => {
  it('counts each direction from its leads to the edition, with what the pool left out and why', async () => {
    serve(world());
    show(`#/${READY_RUN}`);
    const funnel = await section('检索漏斗');
    const [ai, worldRow] = within(funnel.getByRole('table')).getAllByRole('row').slice(1);
    expect(within(ai!).getByRole('rowheader')).toHaveTextContent(/^AI$/);
    const cells = (row: HTMLElement | undefined) =>
      within(row!)
        .getAllByRole('cell')
        .map((cell) => cell.textContent);
    expect(cells(ai).slice(0, 3)).toEqual(['7', '4', '3新闻 1 · 研究 2全文 2 · 摘要 1']);
    expect(cells(ai)[4]).toBe('7已见过 1 · 重复 1 · 研究名额已满 4 · 候选池已满 1');
    expect(cells(worldRow).slice(3, 7)).toEqual(['2接续 1', '0', '1', '1']);
    expect(cells(worldRow)[7]).toBe('1 分 30 秒估算 $0.0012');
    expect(funnel.queryByText(/上线前未记录/)).toBeNull();
  });

  it('follows the consensus lead and every reference event, naming what matched', async () => {
    serve(world());
    show(part(READY_RUN, 'must'));
    const must = await section('必知追踪');
    const lead = must.getByRole('link', { name: 'Harbor workers end strike after port deal' });
    expect(lead).toHaveAttribute('rel', 'noopener noreferrer');
    expect(lead.closest('li')).toHaveTextContent('3 家摘要 3 家●已刊 · 简讯');
    expect(must.getByText(/世界 · 头条源 3\/3 正常 · 窗口内 41 条，\s*29 组，3 家及以上 1 组/)).toBeVisible();
    const reference = must.getByRole('link', { name: '维基百科时事 · 10月26日（UTC）' });
    expect(reference).toHaveAttribute(
      'href',
      'https://reference.example.org/wiki/Portal:Current_events/2026_October_26',
    );
    expect(
      must.getByText('已刊 1 · 未入选 1 · 入池被丢 2 · 往期已见 1 · 种子被截 1 · 未见 1 · 未确定 1'),
    ).toBeVisible();
    const row = (text: RegExp) => must.getByText(text).closest('li');
    expect(row(/^Synthetic Cloud cuts/)).toHaveTextContent(
      '▲入池被丢Business and economy · 研究名额已满 · 匹配：Cloud GPU rental prices fall',
    );
    expect(row(/^A landslide keeps/)).toHaveTextContent(
      '○往期已见Disasters and accidents · 匹配：Landslide closes Synthetic Coast rail line',
    );
    expect(row(/^The River Delta Council/)).toHaveTextContent('匹配：合成：河口防洪闸表决推迟');
    expect(row(/^Border guards/)).toHaveTextContent('▲未见Armed conflicts and attacks');
    expect(must.getByText(/这里不说明没有漏报/)).toHaveTextContent('链接打开的是现在的版本');
    // World discovery marked the flood vote must-know; selection passed it over.
    const marked = must.getByRole('link', { name: '合成：河口防洪闸表决推迟' });
    expect(marked.closest('li')).toHaveTextContent('世界○未入选');
    expect(must.getByText(/选题按同一定义再判断，不另记结论/)).toBeVisible();
    // Reference and feed text is text: no event or match becomes a link.
    expect(must.getAllByRole('link')).toHaveLength(3);
  });

  it('says why the pool left out a candidate marked must-know', async () => {
    const ready = fixture<{ must_know_candidates: Record<string, unknown>[] }>('run-ready');
    const dropped = { ...ready.must_know_candidates[0], stage: 'dropped', drop_reason: 'history' };
    serve(world({ [`/api/v1/${READY_RUN}`]: { ...ready, must_know_candidates: [dropped] } }));
    show(part(READY_RUN, 'must'));
    const must = await section('必知追踪');
    expect(must.getByRole('link', { name: '合成：河口防洪闸表决推迟' }).closest('li')).toHaveTextContent(
      '▲入池被丢已见过',
    );
  });

  it('says when discovery marked nothing must-know', async () => {
    const ready = fixture<Record<string, unknown>>('run-ready');
    serve(world({ [`/api/v1/${READY_RUN}`]: { ...ready, must_know_candidates: undefined } }));
    show(part(READY_RUN, 'must'));
    expect((await section('必知追踪')).getByText('这次搜集没有交接标为必知的候选。')).toBeVisible();
  });

  it('says discovery has not finished instead of saying it marked nothing', async () => {
    const ready = fixture<{ nodes: Record<string, unknown>[] }>('run-ready');
    const nodes = ready.nodes.map((node) =>
      node.type === 'discovery' ? { ...node, state: 'running', end_time: undefined } : node,
    );
    serve(world({ [`/api/v1/${READY_RUN}`]: { ...ready, state: 'running', nodes, must_know_candidates: undefined } }));
    show(part(READY_RUN, 'must'));
    const must = await section('必知追踪');
    expect(must.getByText('搜集尚未完成。')).toBeVisible();
    expect(must.queryByText('这次搜集没有交接标为必知的候选。')).toBeNull();
  });

  it('says why a run has no leads to show, where the part would be blank', async () => {
    const { funnel: _, ...kept } = fixture('run-ready');
    for (const [state, words] of [
      ['ready', '这次运行没有留下线索的去向。'],
      ['running', '线索还在整理。'],
      ['queued', '还没有开始搜集。'],
    ]) {
      serve(world({ [`/api/v1/${READY_RUN}`]: { ...kept, state } }));
      show(`#/${READY_RUN}`);
      expect(await (await section('检索漏斗')).findByText(words!)).toBeVisible();
      cleanup();
    }
  });

  it('says what a run from before the funnel did not record, never zero', async () => {
    serve(world());
    show(`#/${BLOCKED_RUN}`);
    const funnel = await section('检索漏斗');
    const [ai] = within(funnel.getByRole('table')).getAllByRole('row').slice(1);
    const cells = within(ai!)
      .getAllByRole('cell')
      .map((cell) => cell.textContent);
    expect([cells[1], cells[4]]).toEqual(['未记录', '未记录']);
    expect(funnel.getByText('尝试打开与丢弃：上线前未记录。')).toBeVisible();
    window.location.hash = part(BLOCKED_RUN, 'must');
    expect((await section('必知追踪')).getByText('上线前未记录。')).toBeVisible();
  });

  it('says the reference was unavailable instead of listing nothing, and links only an http page', async () => {
    const ready = fixture<Record<string, unknown>>('run-ready');
    serve(
      world({
        [`/api/v1/${READY_RUN}`]: {
          ...ready,
          reference: {
            source_id: 'current-events',
            date: '2026-10-26',
            url: 'javascript:alert(1)',
            state: 'unavailable',
            error_code: 'http_error',
          },
        },
      }),
    );
    show(part(READY_RUN, 'must'));
    const must = await section('必知追踪');
    expect(must.getByText('参照不可用（无法访问）')).toBeVisible();
    expect(must.getByText('这次读不到参照，不能据此判断有没有漏掉大事。')).toBeVisible();
    expect(must.getByRole('heading', { name: '维基百科时事 · 10月26日（UTC）' }).querySelector('a')).toBeNull();
  });
});

it.each([
  ['running', '选题还在进行。', '本期仍在制作，尚未投递。'],
  ['queued', '排队中，等待开始选题。', '排队中，尚未投递。'],
])('does not call an in-progress edition missing or undelivered (%s)', async (state, story, delivery) => {
  const run = { ...fixture<Record<string, unknown>>('run-ready'), state, stories: [] };
  for (const field of ['end_time', 'edition', 'delivery_state']) delete (run as Record<string, unknown>)[field];
  serve(world({ [`/api/v1/${READY_RUN}`]: run }));
  show(part(READY_RUN, 'stories'));
  expect((await section('选题')).getByText(story)).toBeVisible();
  fireEvent.click(screen.getByRole('link', { name: '接口和投递' }));
  expect((await section('投递')).getByText(delivery)).toBeVisible();
});
