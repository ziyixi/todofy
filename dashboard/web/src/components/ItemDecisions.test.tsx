import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { healthy } from '../test/fixtures';
import { askedOpsItem, asking, opsItem } from '../test/ops-fixtures';
import {
  apiError,
  freezeClock,
  installAuthenticator,
  json,
  passkeyAnswer,
  renderApp,
  SECRET,
  serve,
  type Call,
} from '../test/harness';

type Item = ReturnType<typeof opsItem>;

const DECIDE = '/api/v1/opsItems/M-17:decide';
const changed = () =>
  apiError(400, 'ops_refused', '运维护栏拒绝了这个操作', '0123456789abcdef', { code: 'item_changed' });
const bodyOf = (call: Call) => JSON.parse(call.body ?? '{}') as Record<string, unknown>;

/** The page of `item` with a passkey at hand: what was decided and what the passkey was asked to prove. */
function show(item: Item | (() => Item), answer: () => Response = () => json({ etag: 'i1-after', state: 'new' })) {
  const { get } = installAuthenticator();
  const decided: Record<string, unknown>[] = [];
  const purposes: unknown[] = [];
  serve(
    () => ({ ...healthy(), item: typeof item === 'function' ? item() : item }),
    (call) => {
      if (call.path.endsWith(':startPasskeyAssertion')) purposes.push(bodyOf(call).purpose);
      const answered = passkeyAnswer(call);
      if (answered !== null) return answered;
      if (call.path !== DECIDE) return apiError(404, 'not_found');
      decided.push(bodyOf(call));
      return answer();
    },
  );
  renderApp('#/items/M-17');
  return { decided, purposes, get, user: userEvent.setup() };
}
const open = async (user: ReturnType<typeof userEvent.setup>, label: string) => {
  await user.click(await screen.findByRole('button', { name: label }));
  return within(screen.getByRole('dialog'));
};

/** What the owner can say or do about one item, and that the passkey is asked for only where Home needs it. */
describe('the owner’s decisions on an item', () => {
  it('offers the question with its two answers, and 可以 takes the passkey for exactly this', async () => {
    const { decided, purposes, user } = show(askedOpsItem());
    const card = within(await screen.findByRole('region', { name: '要你回答' }));
    expect(card.getByText('可以删掉合成的旧表吗？')).toBeInTheDocument();
    expect(card.getByText('你不回答就当作「不行」，什么都不会做。')).toBeInTheDocument();
    expect(card.getAllByRole('button').map((button) => button.textContent)).toEqual(['可以', '不行']);
    const dialog = await open(user, '可以');
    expect(dialog.getByText('可以删掉合成的旧表吗？')).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: '用通行密钥确认' }));
    await waitFor(() => expect(decided).toHaveLength(1));
    expect(decided[0]).toEqual({
      etag: 'i1-synthetic',
      kind: 'answer',
      yes: true,
      proof: SECRET,
      request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
    });
    expect(purposes).toEqual([{ kind: 'decide', item: 'M-17', decision: 'yes' }]);
  });

  it('takes 不行 without the passkey, and says what happens next once the question is gone', async () => {
    let item = askedOpsItem();
    const { decided, purposes, user } = show(
      () => item,
      () => {
        item = opsItem({ state: 'new', report: asking({ answer: false }) });
        return json({ etag: 'i1-after', state: 'new' });
      },
    );
    await user.click((await open(user, '不行')).getByRole('button', { name: '确认' }));
    expect(await screen.findByText('记下了，Claude 不会做这件，会另想办法。')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('region', { name: '要你回答' })).toBeNull());
    expect(screen.getByText('记下了，Claude 不会做这件，会另想办法。')).toBeInTheDocument();
    expect(decided[0]).toMatchObject({ kind: 'answer', yes: false });
    expect(decided[0]).not.toHaveProperty('proof');
    expect(purposes).toEqual([]);
  });

  it('offers a step with one word for it, and neither 可以 nor 不行', async () => {
    const { decided, user } = show(
      askedOpsItem({
        report: asking({ ask: 'login', step: '在合成的服务重新登录' }),
        decisions: ['owner_done', 'note', 'shelve', 'close'],
      }),
    );
    const card = within(await screen.findByRole('region', { name: '要你做一步' }));
    expect(card.getByText('在合成的服务重新登录')).toBeInTheDocument();
    expect(card.getAllByRole('button').map((button) => button.textContent)).toEqual(['我做完了']);
    await user.click((await open(user, '我做完了')).getByRole('button', { name: '确认' }));
    await waitFor(() => expect(decided).toHaveLength(1));
    expect(decided[0]).toMatchObject({ kind: 'owner_done', etag: 'i1-synthetic' });
  });

  it('sends a note as Home takes it, and none with nothing to read in it', async () => {
    const { decided, user } = show(askedOpsItem());
    const dialog = await open(user, '留一句话');
    await user.click(dialog.getByRole('button', { name: '确认' }));
    expect(dialog.getByRole('alert')).toHaveTextContent('先写一句话。');
    // A full-width space and a zero-width joiner, as a phone's keyboard may write them.
    await user.type(dialog.getByLabelText('你的话'), '先看　合成的表\u200d');
    await user.click(dialog.getByRole('button', { name: '确认' }));
    await waitFor(() => expect(decided).toHaveLength(1));
    expect(decided[0]).toMatchObject({ kind: 'note', note: '先看 合成的表' });
  });

  it('closes with a reason, with the passkey only where Home asks for it', async () => {
    const { decided, purposes, user } = show(opsItem({ passkey_decisions: [] }));
    const dialog = await open(user, '关掉');
    await user.click(dialog.getByRole('button', { name: '已在别处修好' }));
    await user.click(dialog.getByRole('button', { name: '确认' }));
    await waitFor(() => expect(decided).toHaveLength(1));
    expect(decided[0]).toMatchObject({ kind: 'close', reason: 'fixed_elsewhere' });
    expect(decided[0]).not.toHaveProperty('proof');
    expect(purposes).toEqual([]);
  });

  it('closes what the owner is missing now with a proof for exactly that', async () => {
    const { decided, purposes, user } = show(opsItem());
    await user.click((await open(user, '关掉')).getByRole('button', { name: '用通行密钥确认' }));
    await waitFor(() => expect(decided).toHaveLength(1));
    expect(decided[0]).toMatchObject({ kind: 'close', reason: 'not_needed', proof: SECRET });
    expect(purposes).toEqual([{ kind: 'decide', item: 'M-17', decision: 'close' }]);
  });

  it('sets it aside until a day within the bound, asked for before the passkey', async () => {
    // 01:00 in the browser's zone (setup.ts), while UTC's day is still the one before.
    freezeClock();
    const { decided, get, user } = show(opsItem());
    const dialog = await open(user, '先放着');
    await user.click(dialog.getByRole('button', { name: '用通行密钥确认' }));
    expect(dialog.getByRole('alert')).toHaveTextContent('先选一个日期。');
    expect(get).not.toHaveBeenCalled();
    // The browser's local days: from tomorrow to the bound's day (2026-10-14 01:00 there), never UTC's.
    await user.click(dialog.getByLabelText('放到'));
    const days = screen.getByRole('grid', { name: '放到' });
    const day = (iso: string) => days.querySelector<HTMLElement>(`[data-day="${iso}"]`)!;
    expect(day('2026-09-30')).toHaveAttribute('aria-disabled', 'true');
    expect(day('2026-10-01')).not.toHaveAttribute('aria-disabled');
    await user.click(screen.getByRole('button', { name: '下个月' }));
    expect(day('2026-10-15')).toHaveAttribute('aria-disabled', 'true');
    await user.click(day('2026-10-14'));
    await user.click(dialog.getByRole('button', { name: '用通行密钥确认' }));
    await waitFor(() => expect(decided).toHaveLength(1));
    // The day chosen begins before the bound does.
    expect(decided[0]).toMatchObject({ kind: 'shelve', until: '2026-10-13T16:00:00.000Z', proof: SECRET });
  });

  it('offers nothing the item does not take now', async () => {
    show(opsItem({ state: 'closed', active: false, decisions: [], passkey_decisions: [] }));
    await screen.findByRole('region', { name: '经过' });
    for (const name of ['可以', '不行', '我做完了', '留一句话', '先放着', '关掉'])
      expect(screen.queryByRole('button', { name }), name).toBeNull();
  });
});

describe('a decision that does not go through', () => {
  it('reads an item that changed meanwhile again, so that the next try is about the newest', async () => {
    let item = askedOpsItem();
    const { decided, user } = show(
      () => item,
      () => {
        if (item.etag === 'i1-newer' && decided.at(-1)?.etag === 'i1-newer')
          return json({ etag: 'i1-after', state: 'new' });
        item = askedOpsItem({ etag: 'i1-newer' });
        return changed();
      },
    );
    const dialog = await open(user, '不行');
    await user.click(dialog.getByRole('button', { name: '确认' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('这件事已经变化，请看最新内容后再决定。');
    await waitFor(async () => {
      await user.click(dialog.getByRole('button', { name: '确认' }));
      expect(decided.at(-1)?.etag).toBe('i1-newer');
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('says why nothing was done when the newest no longer offers it', async () => {
    let item = askedOpsItem();
    const { user } = show(
      () => item,
      () => {
        item = opsItem({ etag: 'i1-newer', decisions: [] });
        return changed();
      },
    );
    await user.click((await open(user, '不行')).getByRole('button', { name: '确认' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByText('这件事已经变化，请看最新内容后再决定。')).toBeInTheDocument();
  });

  it('says when the browser gave no passkey answer, sending nothing', async () => {
    const { decided, user } = show(askedOpsItem());
    installAuthenticator('NotAllowedError');
    const dialog = await open(user, '可以');
    await user.click(dialog.getByRole('button', { name: '用通行密钥确认' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('验证已取消或超时。');
    expect(decided).toEqual([]);
  });
});
