import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { healthy } from '../test/fixtures';
import { activity, askedItem, asking, itemSummary, opsInbox } from '../test/ops-fixtures';
import {
  apiError,
  freezeClock,
  instead,
  json,
  onlyOnce,
  PATHS,
  pending,
  renderApp,
  serve,
  type Call,
} from '../test/harness';

const part = (name: string) => screen.findByRole('region', { name });
/** The lines of one part of the page, each as its text. */
const lines = async (name: string) =>
  within(within(await part(name)).getByRole('list'))
    .getAllByRole('listitem')
    .map((row) => row.textContent);
/** The parts of the page from its top, by their names. */
const parts = () =>
  screen
    .getAllByRole('region')
    .map((region) => region.getAttribute('aria-label') ?? '')
    .filter((name) => name !== '');
const past = () => screen.getByRole('region', { name: '这两周出过什么事' });

/** What the lists of the ended items answer: `closed` for that one, nothing for the others. */
const endedAs = (closed: readonly ReturnType<typeof itemSummary>[]) => (call: Call) =>
  json({ ops_items: call.path.includes('state=closed') ? closed : [], next_page_token: '' });

/** 事项: what waits for the owner, what is missing now, the rest, and what was repaired. */
describe('事项', () => {
  it('has only good news while nothing is broken, and no part for the owner', async () => {
    freezeClock();
    serve(healthy());
    renderApp('#/items');
    expect(await part('现在少了什么')).toHaveTextContent('现在什么都不缺。');
    expect(await screen.findByText('还没有修好过什么。')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '需要你' })).toBeNull();
    expect(screen.queryByRole('region', { name: '其余还没好的' })).toBeNull();
    expect(screen.queryByText(/^还没开通/)).toBeNull();
  });

  it('puts what waits for the owner first, then what is missing now, then the rest, then what was repaired', async () => {
    freezeClock();
    serve({
      ...healthy(),
      inbox: opsInbox({
        items: [
          itemSummary({
            name: 'opsItems/M-20',
            app: 'links',
            code: 'backup_stale',
            state: 'in_progress',
            handler: 'home',
          }),
          itemSummary({ name: 'opsItems/M-18' }),
          askedItem({ app: 'recall', code: 'backup_stale' }),
        ],
      }),
    });
    instead(PATHS.items, endedAs([itemSummary({ name: 'opsItems/M-3', state: 'closed', active: false })]));
    renderApp('#/items');
    await screen.findByRole('group', { name: '最近修好的' });
    expect(parts().slice(0, 5)).toEqual(['需要你', '现在少了什么', '其余还没好的', '最近修好的', '这两周出过什么事']);
    // Each open one by what it costs, with who has it.
    expect(await lines('现在少了什么')).toEqual([
      expect.stringMatching(/^邮件 › 收件：.*Claude 在修新邮件没有进来 · 开始于 .* · M-18$/),
    ]);
    expect(await lines('其余还没好的')).toEqual([
      expect.stringMatching(/^短链接：这几天的新数据还没有备份.*Home 正在重试备份过旧 · 开始于 .* · M-20$/),
    ]);
    expect(
      within(await screen.findByRole('group', { name: '最近修好的' })).getByRole('link', { name: /已经恢复/ }),
    ).toHaveAttribute('href', '#/items/M-3');
  });

  it('gives the owner a question in plain words, with what happens without an answer, and a step as a step', async () => {
    freezeClock();
    serve({
      ...healthy(),
      inbox: opsInbox({
        items: [
          askedItem(),
          askedItem({
            name: 'opsItems/M-18',
            app: 'links',
            code: 'backup_stale',
            report: asking({ ask: 'login', step: '在合成的服务重新登录', summary: '合成：登录过期了。' }),
          }),
        ],
      }),
    });
    renderApp('#/items');
    const [question, step] = await lines('需要你');
    expect(question).toMatch(/^可以删掉合成的旧表吗？/);
    expect(question).toContain('合成：旧表没有人再读，删掉就不会再满。');
    expect(question).toContain('你不回答就当作「不行」，什么都不会做。');
    expect(step).toMatch(/^在合成的服务重新登录/);
    expect(step).toContain('短链接：这几天的新数据还没有备份，出事就找不回来。你做完之前，它会一直这样。');
    const waiting = within(await part('需要你'));
    expect(waiting.getByRole('link', { name: '去回答：M-17' })).toHaveAttribute('href', '#/items/M-17');
    expect(waiting.getByRole('link', { name: '去看看：M-18' })).toHaveAttribute('href', '#/items/M-18');
    // The answer itself is given on the item's own page.
    expect(waiting.queryByRole('button')).toBeNull();
    // What only the owner can repair is missing now all the same.
    expect(await part('现在少了什么')).toHaveTextContent('除了上面要你做的，现在什么都不缺。');
  });

  it('says of an error that follows from another what it waits for, and of one nobody registered its code', async () => {
    freezeClock();
    serve({
      ...healthy(),
      inbox: opsInbox({
        items: [
          itemSummary({
            name: 'opsItems/M-18',
            app: 'links',
            code: 'backup_stale',
            state: 'new',
            handler: undefined,
            cause: { app: 'mail-hero', code: 'inbound_silent', object: '' },
          }),
          itemSummary({ name: 'opsItems/M-19', code: 'synthetic_new_error', state: 'new' }),
        ],
        items_omitted: 3,
      }),
    });
    renderApp('#/items');
    const [joined, unknown] = await lines('其余还没好的');
    expect(joined).toContain('跟着邮件 › 收件的「新邮件没有进来」一起好');
    expect(unknown).toMatch(/^邮件 › 收件：未登记的错误（synthetic_new_error）等 Claude 来修/);
    expect(await part('其余还没好的')).toHaveTextContent('另有 3 件没有列出来。');
  });

  it('lists what just recovered with what was repaired, not with what is broken', async () => {
    freezeClock();
    serve({ ...healthy(), inbox: opsInbox({ items: [itemSummary({ active: false })] }) });
    renderApp('#/items');
    const ended = await screen.findByRole('group', { name: '最近修好的' });
    expect(within(ended).getByRole('link')).toHaveTextContent(/新邮件没有进来.*刚恢复/);
    expect(await part('现在少了什么')).toHaveTextContent('现在什么都不缺。');
  });

  it('names what was never set up in one quiet line', async () => {
    freezeClock();
    serve({
      ...healthy(),
      inbox: opsInbox({
        not_yet: [
          { app: 'links', code: 'backup_stale', object: '' },
          { app: 'links', code: 'synthetic_new_error', object: '' },
          { app: 'recall', code: 'backup_stale', object: '' },
        ],
      }),
    });
    renderApp('#/items');
    expect(await screen.findByText(/^还没开通/)).toHaveTextContent(
      '还没开通：短链接（备份过旧、未登记的错误（synthetic_new_error））；浏览记录（备份过旧）。用起来之后才算出错。',
    );
  });

  it('narrows to one group, never what waits for the owner', async () => {
    freezeClock();
    const calls = serve({
      ...healthy(),
      inbox: opsInbox({
        items: [
          askedItem(),
          itemSummary({ name: 'opsItems/M-18' }),
          itemSummary({ name: 'opsItems/M-19', app: 'links' }),
        ],
        activity: [activity('take'), activity('take', { item: 'opsItems/M-19', app: 'links', code: 'backup_stale' })],
        states: { shelved: 2 },
      }),
    });
    renderApp('#/items/group/platform');
    expect(await lines('需要你')).toHaveLength(1);
    expect(await part('现在少了什么')).toHaveTextContent('「平台」这一组现在什么都不缺。');
    expect(await lines('其余还没好的')).toEqual([expect.stringMatching(/M-19$/)]);
    // The one thing done in this group, of the two.
    expect(await within(past()).findByText('1 次')).toBeInTheDocument();
    const asked = calls.filter((call) => call.path.startsWith(`${PATHS.items}?`)).map((call) => call.path);
    expect(asked.length).toBeGreaterThan(0);
    for (const path of asked) expect(path).toMatch(/domain=platform/);
    const groups = within(screen.getByRole('navigation', { name: '按组筛选' }));
    expect(groups.getByRole('link', { name: '平台' })).toHaveAttribute('aria-current', 'page');
    expect(groups.getByRole('link', { name: '全部' })).toHaveAttribute('href', '#/items');
    // The inbox counts every group's: no count beside a list of one group.
    expect(
      within(screen.getByRole('navigation', { name: '看哪些' })).getByRole('link', { name: '先放着的' }),
    ).toHaveAttribute('href', '#/items/group/platform/state/shelved');
  });

  it('shows what is set aside, or needs no change, in the place of what was repaired', async () => {
    freezeClock();
    const calls = serve({ ...healthy(), inbox: opsInbox({ states: { shelved: 1 } }) });
    instead(PATHS.items, (call) =>
      json({
        ops_items: call.path.includes('state=shelved')
          ? [itemSummary({ state: 'shelved', shelved_until: '2026-10-05T07:00:00.000Z' })]
          : [],
        next_page_token: '',
      }),
    );
    const page = renderApp('#/items/state/shelved');
    const list = await screen.findByRole('group', { name: '先放着的' });
    expect(within(list).getByRole('link')).toHaveTextContent(/新邮件没有进来，放到 10月5日/);
    const kinds = within(screen.getByRole('navigation', { name: '看哪些' }));
    expect(kinds.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['最近修好的', '#/items'],
      [expect.stringMatching(/^先放着的 ?1$/), '#/items/state/shelved'],
      [expect.stringMatching(/^看过不用改的/), '#/items/state/harmless'],
    ]);
    page.unmount();
    expect(calls.some((call) => call.path.includes('state=needs_owner'))).toBe(false);
    renderApp('#/items/state/harmless');
    expect(await screen.findByText('没有看过不用改的。')).toBeInTheDocument();
  });

  it('says why the inbox cannot be read, and never that nothing is missing', async () => {
    freezeClock();
    serve(healthy());
    instead(PATHS.inbox, () => apiError(409, 'aborted', '读取失败'));
    renderApp('#/items');
    expect(await screen.findByText('无法读取事项：读取失败', { exact: false })).toBeInTheDocument();
    expect(screen.queryByText('现在什么都不缺。')).toBeNull();
  });

  it('says that the inbox could not be read again, and keeps what it has', async () => {
    freezeClock();
    const user = userEvent.setup();
    const base = healthy();
    serve({
      ...base,
      home: { ...base.home, refresh: { ...base.home.refresh, next_refresh_at: base.home.generated_at } },
    });
    instead(
      PATHS.inbox,
      onlyOnce(() => opsInbox({ items: [itemSummary()] })),
    );
    renderApp('#/items');
    expect(await lines('现在少了什么')).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByText(/自动更新失败：读取失败/)).toHaveTextContent(/下面显示的是 刚刚 的数据。/);
    expect(await lines('现在少了什么')).toHaveLength(1);
  });
});

/** The two weeks: every item open or ended in them, and nothing while they are not all read. */
describe('事项, its two weeks', () => {
  it('draws no empty weeks while the items are read, nor when they cannot be read', async () => {
    freezeClock();
    serve(healthy());
    instead(PATHS.items, pending);
    const waiting = renderApp('#/items');
    await part('现在少了什么');
    expect(past().querySelector('svg')).toBeNull();
    waiting.unmount();
    instead(PATHS.items, () => apiError(409, 'aborted', '读取失败'));
    renderApp('#/items');
    expect(await screen.findByText('这次没有读到事项，画不出来。')).toBeInTheDocument();
    expect(past().querySelector('svg')).toBeNull();
  });

  it('draws a lane an app with its items, each leading to its page', async () => {
    freezeClock();
    const user = userEvent.setup();
    serve({ ...healthy(), inbox: opsInbox({ items: [itemSummary()] }) });
    renderApp('#/items');
    await user.click((await within(await part('这两周出过什么事')).findAllByRole('button', { name: /^M-17 / }))[0]!);
    expect(window.location.hash).toBe('#/items/M-17');
  });

  it('draws what ended in the two weeks too: the closed and the harmless ones', async () => {
    freezeClock();
    serve({ ...healthy(), inbox: opsInbox({ items: [itemSummary()] }) });
    const calls = instead(PATHS.items, (call) => {
      const state = new URLSearchParams(call.path.split('?')[1]).get('state');
      const ended = (name: string, of: 'closed' | 'harmless') =>
        itemSummary({ name: `opsItems/${name}`, state: of, active: false });
      const items = state === 'closed' ? [ended('M-3', state)] : [ended('M-4', 'harmless')];
      return json({ ops_items: items, next_page_token: '' });
    });
    renderApp('#/items');
    await part('这两周出过什么事');
    for (const id of ['M-17', 'M-3', 'M-4'])
      expect((await within(past()).findAllByRole('button', { name: new RegExp(`^${id} `) })).length).toBeGreaterThan(0);
    expect(calls.filter(({ path }) => path.startsWith(PATHS.items))).toHaveLength(2);
  });

  it('reads the ended items on, page after page, until one ended before the days it draws', async () => {
    freezeClock();
    serve(healthy());
    // As the Worker answers them: the one closed last first, the third page a month old.
    const pages: Readonly<Record<string, { ids: number[]; state_at: string; next: string }>> = {
      '': { ids: [9, 8], state_at: '2026-09-29T10:00:00.000Z', next: 'two' },
      two: { ids: [7, 6], state_at: '2026-09-20T10:00:00.000Z', next: 'three' },
      three: { ids: [5], state_at: '2026-08-20T10:00:00.000Z', next: 'four' },
    };
    const calls = instead(PATHS.items, (call) => {
      const query = new URLSearchParams(call.path.split('?')[1]);
      if (query.get('state') !== 'closed') return json({ ops_items: [], next_page_token: '' });
      const page = pages[query.get('page_token') ?? ''];
      if (page === undefined) return apiError(400, 'invalid_input');
      const closed = page.ids.map((id) =>
        itemSummary({
          name: `opsItems/M-${String(id)}`,
          state: 'closed',
          active: false,
          opened_at: page.state_at,
          state_at: page.state_at,
        }),
      );
      return json({ ops_items: closed, next_page_token: page.next });
    });
    renderApp('#/items');
    await screen.findByRole('region', { name: '这两周出过什么事' });
    for (const id of ['M-9', 'M-8', 'M-7', 'M-6'])
      expect((await within(past()).findAllByRole('button', { name: new RegExp(`^${id} `) })).length).toBeGreaterThan(0);
    expect(past()).toHaveTextContent('先放着的不画');
    expect(within(past()).queryByRole('button', { name: /^M-5 / })).toBeNull();
    expect(calls.filter(({ path }) => path.includes('state=closed'))).toHaveLength(3);
  });

  it('draws nothing of a list it could read only in part', async () => {
    freezeClock();
    serve(healthy());
    instead(PATHS.items, (call) => {
      const query = new URLSearchParams(call.path.split('?')[1]);
      if (query.get('page_token') !== null) return apiError(409, 'aborted', '读取失败');
      const next = query.get('state') === 'closed' ? 'two' : '';
      return json({ ops_items: [itemSummary({ state: 'closed' })], next_page_token: next });
    });
    renderApp('#/items');
    expect(await screen.findByText('这次没有读到事项，画不出来。')).toBeInTheDocument();
    expect(past().querySelector('svg')).toBeNull();
  });
});
