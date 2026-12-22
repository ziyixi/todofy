import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { CALL, HELPER, serve, show } from './test/world.tsx';

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-22T18:00:00Z'), toFake: ['Date'] });
  window.location.hash = '';
});

/** The window that is open; jsdom has no layout. */
const inWindow = (name: string | RegExp) => within(screen.getByRole('dialog', { name }));
const program = () => screen.findByRole('button', { name: /^写代码的助手/ });

describe('the page', () => {
  it('says what each program may do, when it last called and what it did', async () => {
    serve();
    show();
    expect(await program()).toHaveTextContent('写代码的助手 上次调用 14 分钟前只能看 短链接');
    const row = await screen.findByRole('row', { name: /ListLinks/ });
    expect(row).toHaveTextContent('14 分钟前成功写代码的助手短链接 · ListLinks84 ms');
  });

  it('makes a program with what was allowed, and shows its key once', async () => {
    const seen = serve({
      'GET /api/v1/programs': () => ({}),
      'POST /api/v1/programs': (_, body) => ({ ...HELPER, ...(body as object), key: 'pcloud_invented' }),
    });
    show();
    fireEvent.click(await screen.findByRole('button', { name: '新建程序' }));
    const form = await waitFor(() => inWindow('新建程序'));
    const save = form.getByRole('button', { name: '建好并给我钥匙' });
    expect(save).toBeDisabled();
    fireEvent.change(form.getByLabelText('名字'), { target: { value: ' 小程序 ' } });
    fireEvent.click(within(form.getByRole('group', { name: '短链接 开到哪一步' })).getByText('看和改'));
    fireEvent.click(form.getByRole('checkbox', { name: '永久删除一封信删除 · DeleteLetter' }));
    fireEvent.click(save);
    expect(await screen.findByText('pcloud_invented')).toBeVisible();
    expect(seen).toMatchObject([
      {
        call: expect.stringMatching(/^POST \/api\/v1\/programs\?request_id=/) as string,
        body: {
          title: '小程序',
          grant: { change_apps: ['links'], methods: ['letters/invented.ui.v1.Service.DeleteLetter'] },
        },
      },
    ]);
    // Nothing but its button takes the key away.
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    fireEvent.click(screen.getByRole('button', { name: '我存好了' }));
    expect(screen.queryByText('pcloud_invented')).toBeNull();
  });

  it('gets another key when the answer with the first was lost, and makes no second program', async () => {
    let answers = 0;
    const seen = serve({
      'GET /api/v1/programs': () => ({}),
      'POST /api/v1/programs': () => {
        answers += 1;
        return answers === 1 ? Response.json({ code: 14 }, { status: 503 }) : HELPER;
      },
      'POST /api/v1/programs/one:rotateKey': () => ({ ...HELPER, key: 'pcloud_another' }),
    });
    show();
    fireEvent.click(await screen.findByRole('button', { name: '新建程序' }));
    const form = await waitFor(() => inWindow('新建程序'));
    fireEvent.change(form.getByLabelText('名字'), { target: { value: '写代码的助手' } });
    fireEvent.click(form.getByRole('button', { name: '建好并给我钥匙' }));
    expect(await screen.findByText('pcloud_another')).toBeVisible();
    expect(new Set(seen.filter(({ call }) => call.includes('request_id')).map(({ call }) => call)).size).toBe(1);
  });

  it('offers no more than there is: nothing to change, what is alone, what only the page does', async () => {
    serve();
    show();
    fireEvent.click(await program());
    const form = await waitFor(() => inWindow('写代码的助手'));
    const letters = form.getByRole('group', { name: '信箱 开到哪一步' });
    expect(
      within(letters)
        .getAllByRole('button')
        .map(({ textContent }) => textContent),
    ).toEqual(['不开', '只看']);
    expect(form.getByText('私人内容')).toBeVisible();
    expect(form.getByText('看 1 项 · 改 0 项 · 1 项只能在网页上做')).toBeVisible();
  });

  it('changes only the name and what is allowed', async () => {
    const seen = serve();
    show();
    fireEvent.click(await program());
    const form = await waitFor(() => inWindow('写代码的助手'));
    fireEvent.click(within(form.getByRole('group', { name: '短链接 开到哪一步' })).getByText('不开'));
    fireEvent.click(form.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(seen).toEqual([
      { call: 'PATCH /api/v1/programs/one?update_mask=title%2Cgrant', body: { title: '写代码的助手', grant: {} } },
    ]);
  });

  it('shows what was given piece by piece, and takes it back whole', async () => {
    const methods = ['links/invented.ui.v1.Service.ListLinks', 'letters/invented.ui.v1.Service.DeleteLetter'];
    const gone = 'links/invented.ui.v1.Service.Gone';
    const pieces = { ...HELPER, grant: { methods: [...methods, gone] } };
    const seen = serve({ 'GET /api/v1/programs': () => ({ programs: [pieces] }) });
    show();
    expect(await program()).toHaveTextContent('单独开了 短链接 1 项；另外允许 信箱：永久删除一封信');
    fireEvent.click(await program());
    const form = await waitFor(() => inWindow('写代码的助手'));
    const some = form.getByRole('checkbox', { name: '不开整个应用，单独开的 1 项ListLinks' });
    expect(some).toBeChecked();
    fireEvent.click(some);
    expect(some).not.toBeChecked();
    fireEvent.click(form.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // Without the method that is gone, which the app would refuse to keep.
    expect(seen[0]?.body).toEqual({ title: '写代码的助手', grant: { methods: [methods[1]] } });
  });

  it('does nothing else to a program while a change of it is not saved', async () => {
    serve();
    show();
    fireEvent.click(await program());
    const form = await waitFor(() => inWindow('写代码的助手'));
    const actions = () => ['停用', '换钥匙', '删除'].map((name) => form.getByRole('button', { name }));
    for (const action of actions()) expect(action).toBeEnabled();
    fireEvent.change(form.getByLabelText('名字'), { target: { value: '别的名字' } });
    for (const action of actions()) expect(action).toBeDisabled();
    expect(form.getByText(/^上面的改动还没保存/)).toBeVisible();
    fireEvent.change(form.getByLabelText('名字'), { target: { value: '写代码的助手' } });
    for (const action of actions()) expect(action).toBeEnabled();
  });

  it('stops a program at once, and deletes one only when asked twice', async () => {
    const seen = serve();
    show();
    fireEvent.click(await program());
    fireEvent.click((await waitFor(() => inWindow('写代码的助手'))).getByRole('button', { name: '停用' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(seen.map(({ call }) => call)).toEqual(['PATCH /api/v1/programs/one?update_mask=stopped']);
    fireEvent.click(await program());
    fireEvent.click((await waitFor(() => inWindow('写代码的助手'))).getByRole('button', { name: '删除' }));
    const sure = within(await screen.findByRole('alertdialog'));
    expect(seen).toHaveLength(1);
    fireEvent.click(sure.getByRole('button', { name: '删除' }));
    await waitFor(() => expect(seen.at(-1)?.call).toBe('DELETE /api/v1/programs/one'));
  });

  it('says why a call was refused, and reads further back', async () => {
    const older = { ...CALL, name: 'calls/1', http_status: 403, refusal: 'NOT_GRANTED', duration_ms: 0 };
    serve({
      'GET /api/v1/calls': (url) =>
        url.searchParams.has('page_token') ? { calls: [older] } : { calls: [CALL], next_page_token: '2' },
    });
    show();
    fireEvent.click(await screen.findByRole('button', { name: '更早的' }));
    expect(await screen.findByText('拒绝：没有权限')).toBeVisible();
    expect(screen.queryByRole('button', { name: '更早的' })).toBeNull();
  });

  it('says what went wrong and keeps the window open', async () => {
    serve({
      'PATCH /api/v1/programs/one': () => Response.json({ code: 13, message: 'broken' }, { status: 500 }),
    });
    show();
    fireEvent.click(await program());
    fireEvent.click((await waitFor(() => inWindow('写代码的助手'))).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('服务返回了无法识别的响应（HTTP 500）'));
    expect(screen.getByRole('dialog', { name: '写代码的助手' })).toBeInTheDocument();
  });
});
