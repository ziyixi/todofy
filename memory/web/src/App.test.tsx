import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { DREAM, LAMP, MEETINGS, serve, show, TRIP } from './test/world.tsx';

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
    expect(await row(/^一月去山里住三天/)).toHaveTextContent('没有原话到 12/31');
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

  it('keeps the revision from which a draft was opened when the list refreshes', async () => {
    let current = MEETINGS;
    const seen = serve({ 'GET /api/v1/memories': () => ({ memories: [current, TRIP] }) });
    const page = show();
    fireEvent.click((await openWindow()).getByRole('button', { name: '修改' }));
    const form = await waitFor(() => inWindow('修改'));
    fireEvent.change(form.getByLabelText('一句话说清楚'), { target: { value: '会议改到下午' } });
    current = { ...MEETINGS, etag: 'r3', summary: '会议改到下午', topic: '其他更新' };
    await page.refresh();
    expect(await form.findByRole('button', { name: '其他更新' })).toBeVisible();
    fireEvent.click(form.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]?.body).toMatchObject({ etag: 'r2', summary: '会议改到下午', quote: '会议改到下午' });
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

  it('shows 1-hop related links and backlinks, and edits related via RelatedPicker with cleared_lists', async () => {
    const linkedMeetings = { ...MEETINGS, related: ['lamp'] };
    const linkedTrip = { ...TRIP, related: ['meetings-after-ten'] };
    const seen = serve({ 'GET /api/v1/memories': () => ({ memories: [LAMP, linkedMeetings, linkedTrip] }) });
    show();
    expect(await row(/^早上十点以前不开会/)).toHaveTextContent('关联 1');
    const detail = await openWindow();
    const links = within(detail.getByRole('region', { name: '关联记忆' }));
    expect(links.getByRole('button', { name: '灯不用修了' })).toBeVisible();
    expect(links.getByText('已停用')).toBeVisible();
    expect(links.getByRole('button', { name: '一月去山里住三天' })).toBeVisible();

    // Edit and clear the only related link -> sends cleared_lists: ['related'].
    fireEvent.click(detail.getByRole('button', { name: '修改' }));
    const form = await waitFor(() => inWindow('修改'));
    fireEvent.click(form.getByRole('button', { name: '移除关联 灯不用修了' }));
    fireEvent.click(form.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]?.body).toMatchObject({
      memory_id: 'meetings-after-ten',
      cleared_lists: ['related'],
    });
    expect(seen[0]?.body).not.toHaveProperty('related');
  });

  it('switches to Dream history, rolls back one item, and shows owner-edit conflicts without overwriting', async () => {
    const rollbackUrl = `POST /api/v1/${DREAM.name}:rollback`;
    const seen = serve({
      [rollbackUrl]: () => ({
        dream: DREAM,
        rolled_back_memory_ids: ['lamp'],
        conflicts: [
          {
            memory_id: 'meetings-after-ten',
            reason: 'modified_after_dream',
            dream_after_etag: 'r2',
            current_etag: 'r3',
            current_writer: 'owner',
            current_summary: '早上十点以前不开会',
          },
        ],
        warnings: [],
      }),
    });
    show();
    fireEvent.click(await screen.findByRole('tab', { name: /^整理记录/ }));
    expect(await screen.findByRole('heading', { name: '每周例行整理' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '整次撤销' }));
    const confirmBox = await waitFor(() => within(screen.getByRole('alertdialog')));
    fireEvent.click(confirmBox.getByRole('button', { name: '确认撤销' }));
    await waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]?.body).toMatchObject({ request_id: expect.any(String) as string });
    expect(seen[0]?.body).not.toHaveProperty('memory_id');
    const conflictsDialog = await waitFor(() => inWindow('部分条目未被覆盖'));
    expect(conflictsDialog.getByText('整理后被修改')).toBeVisible();
    expect(conflictsDialog.getByText(/其余 1 条未改动项已撤销恢复/)).toBeVisible();
    fireEvent.click(conflictsDialog.getByRole('button', { name: '知道了' }));

    // Single-item undo sends the exact memory_id.
    fireEvent.click(screen.getAllByRole('button', { name: '撤销这一条' })[0]!);
    const singleConfirm = await waitFor(() => within(screen.getByRole('alertdialog')));
    fireEvent.click(singleConfirm.getByRole('button', { name: '确认撤销' }));
    await waitFor(() => expect(seen).toHaveLength(2));
    expect(seen[1]?.body).toMatchObject({ memory_id: 'meetings-after-ten' });
  });
});
