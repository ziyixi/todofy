import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { EDITION, fixture, serve, show, world } from './test/world.tsx';

const EDITIONS = '/api/v1/editions';
const ID = EDITION.replace('editions/', '');
const day = async (name: string) => within(await screen.findByRole('region', { name }));
const story = async (name: string) => within(await screen.findByRole('dialog', { name }));

interface List {
  editions: Record<string, unknown>[];
}

describe('期刊', () => {
  it('offers past issue months and keeps the subject when jumping', async () => {
    const list = fixture<List>('editions');
    serve(
      world({
        [EDITIONS]: { ...list, month: '2026-10', earlier_month: '2026-09' },
        '/api/v1/archiveStatus': {
          name: 'archiveStatus',
          issues: [{ issue_date: '2026-10-27' }, { issue_date: '2026-05-23' }],
        },
      }),
    );
    show('#/issues?topic=world');
    fireEvent.click(await screen.findByRole('button', { name: /期刊月份/u }));
    fireEvent.click(await screen.findByRole('option', { name: /2026年5月/u }));
    await waitFor(() => expect(window.location.hash).toBe('#/issues?topic=world&month=2026-05'));
  });

  it('returns from the reader to the same additional days and scroll position', async () => {
    const list = fixture<List>('editions');
    const editions = Array.from({ length: 6 }, (_, index) => ({
      ...list.editions[1],
      name: index === 5 ? EDITION : 'editions/d' + String(index),
      issue_date: '2026-10-' + String(29 - index),
    }));
    const scroll = vi.fn();
    vi.stubGlobal('scrollTo', scroll);
    vi.stubGlobal('scrollY', 712);
    serve(world({ [EDITIONS]: { month: '2026-10', editions } }));
    show('#/issues');
    fireEvent.click(await screen.findByRole('button', { name: '再往前看' }));
    fireEvent.click(await screen.findByRole('link', { name: '读整期，10月24日' }));
    fireEvent.click(await screen.findByRole('link', { name: /全部期刊/u }));
    await screen.findByRole('link', { name: '读整期，10月24日' });
    expect(window.location.hash).toBe('#/issues');
    expect(scroll).toHaveBeenLastCalledWith({ top: 712 });
  });

  it('shows the stories as cards under their day: picture, title, subject, source, date and summary', async () => {
    serve(world());
    show('#/issues');
    const latest = await day('10月29日 周四');
    expect(latest.getByRole('link', { name: '读整期，10月29日' })).toHaveAttribute(
      'href',
      '#/issues/00000000-0000-4000-8000-000000000029',
    );
    const card = latest.getByRole('listitem');
    expect(card).toHaveTextContent('合成标题');
    expect(card).toHaveTextContent('世界');
    expect(card).toHaveTextContent('没有列出来源');
    expect(card).toHaveTextContent('合成段落。');
    // No chart in this story: the picture is drawn for its subject.
    expect(card.querySelector('.story-picture svg')).not.toBeNull();
    // A test issue is not what the owner got that day, and a corrected issue shows once, as its correction.
    expect(screen.queryByRole('region', { name: '10月26日 周一' })).toBeNull();
    expect((await day('10月27日 周二')).getByText('修订')).toBeVisible();
  });

  it("gives a story its own chart as the picture, and the first source's name and day", async () => {
    const list = fixture<List>('editions');
    serve(world({ [EDITIONS]: { ...list, editions: [list.editions[3]] } }));
    show('#/issues');
    const [port, research] = (await day('10月27日 周二'))
      .getAllByRole('listitem')
      .filter((item) => item.matches('.story-card'));
    expect(port?.querySelector('.story-picture .mini-chart')).not.toBeNull();
    expect(port).toHaveTextContent('example.org 等 2 处10/26');
    // Model text is text on a card too.
    expect(port).toHaveTextContent('<img src=x onerror=alert(1)>');
    expect(port?.querySelector('img')).toBeNull();
    expect(research).toHaveTextContent('example.org10/26');
  });

  it('opens a story in one window with its whole text and what it cites, and steps to the next', async () => {
    const list = fixture<List>('editions');
    const requested = serve(world({ [EDITIONS]: { ...list, editions: [list.editions[3]] } }));
    show('#/issues');
    fireEvent.click((await screen.findByText('合成世界简报')).closest('a')!);
    await waitFor(() => {
      expect(window.location.hash).toBe(`#/issues?open=${ID}.1`);
    });
    const detail = await story('合成世界简报');
    expect(await detail.findByRole('heading', { name: '来源' })).toBeVisible();
    expect(detail.getByRole('link', { name: '合成报告：港口吞吐' })).toHaveAttribute('rel', 'noopener noreferrer');
    expect(detail.getByRole('link', { name: '读 10月27日整期' })).toHaveAttribute('href', `#/issues/${ID}`);
    expect(requested).toContain(`/api/v1/${EDITION}`);
    expect(detail.getByRole('button', { name: '上一条' })).toBeDisabled();
    fireEvent.click(detail.getByRole('button', { name: '下一条' }));
    expect(await story('合成研究进展')).toBeDefined();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });

  it('opens a story from its address alone, though the feed does not hold it', async () => {
    serve(world({ [EDITIONS]: { month: '2026-10', editions: [] } }));
    show(`#/issues?open=${ID}.1`);
    expect(await story('合成世界简报')).toBeDefined();
    expect(screen.getByRole('button', { name: '下一条' })).toBeDisabled();
  });

  it('says when a story cannot be found, rather than show another one', async () => {
    serve(world());
    show(`#/issues?open=${ID}.9`);
    expect(await (await story('这一条')).findByText('这一条读不到，它可能不在这一期里。')).toBeVisible();
  });

  it('shows one subject over all the days, with the day on every card, and the tests apart', async () => {
    serve(world());
    show('#/issues?topic=feature');
    expect(await screen.findByText('这个栏目还没有内容。')).toBeVisible();
    const rail = within(screen.getByRole('navigation', { name: '看哪个栏目' }));
    expect(rail.getByRole('link', { name: '全部' })).toHaveAttribute('href', '#/issues');
    fireEvent.click(rail.getByRole('link', { name: /测试期/ }));
    window.location.hash = '#/issues?topic=test';
    expect((await day('10月26日 周一')).getByText('合成样张')).toBeVisible();
    window.location.hash = '#/issues?topic=world';
    const cards = within(await screen.findByRole('list', { name: '世界简报' })).getAllByRole('listitem');
    expect(cards.map((card) => card.querySelector('.story-meta span')?.textContent)).toEqual([
      '10月29日',
      '10月27日',
      '10月25日',
      '10月24日',
    ]);
  });

  it('reads the month before when this one holds few issues, and stops where the record begins', async () => {
    const list = fixture<List>('editions');
    const months: Record<string, unknown> = {
      '2026-10': { month: '2026-10', editions: [list.editions[1]], earlier_month: '2026-09' },
      '2026-09': {
        month: '2026-09',
        editions: [{ ...list.editions[1], name: 'editions/s', issue_date: '2026-09-30' }],
      },
    };
    const requested = serve(world());
    const answer = globalThis.fetch;
    globalThis.fetch = ((input: string) => {
      const url = new URL(input, 'https://news.example.test');
      if (url.pathname !== EDITIONS) return answer(input);
      requested.push(input);
      return Promise.resolve(Response.json(months[url.searchParams.get('month') ?? '2026-10']));
    }) as typeof fetch;
    show('#/issues');
    expect(await day('9月30日 周三')).toBeDefined();
    expect(requested.filter((url) => url.startsWith(EDITIONS))).toHaveLength(2);
    expect(screen.queryByRole('button', { name: '再往前看' })).toBeNull();
  });

  it.each([
    ['the page itself asked for', 1],
    ['「再往前看」 asked for', 6],
  ])('says when an older month that %s cannot be read, and asks again when pressed', async (_, held) => {
    const list = fixture<List>('editions');
    // With six issues the page is full without the older month.
    const newest = Array.from({ length: held }, (_item, index) => ({
      ...list.editions[1],
      name: `editions/n${String(index)}`,
      issue_date: `2026-10-2${String(index)}`,
    }));
    const older = { ...list.editions[1], name: 'editions/s', issue_date: '2026-09-30' };
    let down = true;
    serve(world());
    const answer = globalThis.fetch;
    globalThis.fetch = ((input: string) => {
      const url = new URL(input, 'https://news.example.test');
      if (url.pathname !== EDITIONS) return answer(input);
      if (url.searchParams.get('month') !== '2026-09')
        return Promise.resolve(Response.json({ month: '2026-10', editions: newest, earlier_month: '2026-09' }));
      return Promise.resolve(
        down ? new Response('unavailable', { status: 503 }) : Response.json({ month: '2026-09', editions: [older] }),
      );
    }) as typeof fetch;
    show('#/issues');
    const more = await screen.findByRole('button', { name: '再往前看' });
    if (held === 6) {
      expect(screen.queryByText('更早的期刊暂时读不到。')).toBeNull();
      fireEvent.click(more);
    }
    expect(await screen.findByText('更早的期刊暂时读不到。')).toBeVisible();
    down = false;
    fireEvent.click(screen.getByRole('button', { name: '再往前看' }));
    expect(await day('9月30日 周三')).toBeDefined();
    expect(screen.queryByText('更早的期刊暂时读不到。')).toBeNull();
  });

  it('says that an issue may not have gone out, never that it did', async () => {
    const list = fixture<List>('editions');
    const editions = [{ ...list.editions[1], delivery: {} }];
    serve(world({ [EDITIONS]: { ...list, editions } }));
    show('#/issues');
    expect((await day('10月29日 周四')).getByText(/状态未记录/)).toBeVisible();
  });

  it('says that the list cannot be read', async () => {
    serve(world({ [EDITIONS]: () => new Response('unavailable', { status: 503 }) }));
    show('#/issues');
    expect(await screen.findByText('期刊暂时读不到，稍后刷新。')).toBeVisible();
  });
});
