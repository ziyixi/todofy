import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { MEETINGS, serve, show } from './test/world.tsx';

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-22T18:00:00Z'), toFake: ['Date'] });
  window.location.hash = '';
});

/** The window that is open; jsdom has no layout. */
const inWindow = (name: string | RegExp) => within(screen.getByRole('dialog', { name }));
const row = async (name: RegExp) =>
  within(await screen.findByRole('region', { name: '全部记忆' })).findByRole('button', { name });
const openWindow = async () => {
  fireEvent.click(await row(/^早上十点以前不开会/));
  return waitFor(() => inWindow(MEETINGS.summary));
};

describe('the page', () => {
  it('says how much is remembered, who reads it and what ends', async () => {
    serve();
    show();
    expect(await screen.findByText('2 条', { selector: '.pc-facts b' })).toBeVisible();
    expect(screen.getByRole('region', { name: '助理来读几次' })).toHaveTextContent('5 次 今天读整份 3，查一件 2');
    expect(screen.getByRole('region', { name: '会到期的' })).toHaveTextContent('1 条');
    expect(screen.getByRole('region', { name: '每周变了几条' })).toHaveTextContent('新记 2，改过 0');
    expect(await row(/^一月去山里住三天/)).toHaveTextContent('推断到 12/31');
  });

  it('finds a memory by its words, by its topic and among those that no longer hold', async () => {
    serve();
    show();
    fireEvent.change(await screen.findByRole('searchbox', { name: '找一条' }), { target: { value: 'MEETING 十点' } });
    expect(await row(/^早上十点以前不开会/)).toBeVisible();
    expect(screen.queryByRole('button', { name: /^一月去山里住三天 在办的事/ })).toBeNull();
    fireEvent.change(screen.getByRole('searchbox', { name: '找一条' }), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '留底 1' }));
    expect(await row(/^灯不用修了/)).toBeVisible();
  });

  it('opens a memory with its history, and makes an earlier wording the present one', async () => {
    const seen = serve({ 'POST /api/v1/memories/meetings-after-ten:rollback': () => MEETINGS });
    show();
    const memory = await openWindow();
    expect(memory.getByText('「十点以前别给我约会」')).toBeVisible();
    expect(memory.getAllByRole('listitem').at(-1)).toHaveTextContent(
      /^早上九点以前不开会12\/2 .*ChatGPT记下恢复成这样$/,
    );
    fireEvent.click(memory.getByRole('button', { name: '恢复成这样' }));
    await waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]?.body).toMatchObject({ revision_id: '1', etag: 'r2' });
  });

  it('retires a memory at once, with a way back, and deletes one only when asked twice', async () => {
    const seen = serve({ 'DELETE /api/v1/memories/meetings-after-ten': () => ({}) });
    show();
    fireEvent.click((await openWindow()).getByRole('button', { name: '作废' }));
    fireEvent.click(await screen.findByRole('button', { name: '撤销' }));
    await waitFor(() => expect(seen).toHaveLength(2));
    expect(seen.map(({ body }) => body)).toEqual([
      { memory_id: 'meetings-after-ten', retired: true, etag: 'r2' },
      { memory_id: 'meetings-after-ten', retired: false },
    ]);
    fireEvent.click((await openWindow()).getByRole('button', { name: '永久删除' }));
    const question = await waitFor(() => within(screen.getByRole('alertdialog')));
    expect(seen).toHaveLength(2);
    fireEvent.click(question.getByRole('button', { name: '永久删除' }));
    await waitFor(() => expect(seen.at(-1)?.call).toBe('DELETE /api/v1/memories/meetings-after-ten?etag=r2'));
  });

  it('corrects a memory: another text is the owner’s own word, and an emptied list is said to be empty', async () => {
    const seen = serve();
    show();
    fireEvent.click((await openWindow()).getByRole('button', { name: '修改' }));
    const form = await waitFor(() => inWindow('修改'));
    fireEvent.change(form.getByLabelText('一句话说清楚'), { target: { value: '早上十一点以前不开会 ' } });
    fireEvent.change(form.getByLabelText(/^什么时候该想起它/), { target: { value: ' ' } });
    fireEvent.click(form.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(seen[0]?.body).toMatchObject({
      memory_id: 'meetings-after-ten',
      summary: '早上十一点以前不开会',
      quote: '早上十一点以前不开会',
      kind: 'preference',
      cleared_lists: ['cues'],
      etag: 'r2',
    });
  });

  it('writes a new memory under a name of its own', async () => {
    const seen = serve();
    show();
    fireEvent.click(await screen.findByRole('button', { name: '记一条' }));
    const form = await waitFor(() => inWindow('记一条'));
    expect(form.getByRole('button', { name: '保存' })).toBeDisabled();
    fireEvent.change(form.getByLabelText('一句话说清楚'), { target: { value: 'Trip 的行李只带一个包' } });
    fireEvent.click(form.getByRole('button', { name: '出行' }));
    fireEvent.click(form.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]?.body).toMatchObject({ memory_id: 'trip-2', topic: '出行', separate: true });
  });

  it('starts empty, and says when it cannot read', async () => {
    serve({ 'GET /api/v1/memories': () => ({}), 'GET /api/v1/memories/-:listRevisions': () => ({}) });
    const page = show();
    expect(await screen.findByText('还没有记忆')).toBeVisible();
    page.unmount();
    serve({ 'GET /api/v1/memories': () => new Response('no', { status: 500 }) });
    show();
    expect(await screen.findByText('读不到记忆')).toBeVisible();
  });
});
