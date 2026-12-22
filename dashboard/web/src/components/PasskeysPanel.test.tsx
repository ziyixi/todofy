import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { chooseOption } from '@ziyixi/ui-kit/testing';
import { describe, expect, it } from 'vitest';
import { healthy } from '../test/fixtures';
import { passkeyStatus } from '../test/ops-fixtures';
import {
  installAuthenticator,
  json,
  openPart,
  passkeyAnswer,
  renderApp,
  SECRET,
  serve,
  type Call,
} from '../test/harness';

/**
 * The owner's passkeys on Home's own page: the list, a registration only in the deployment's window (proved by a
 * registered passkey once there is one, unless the recovery is on), a removal with a proof, never of the last one.
 */
describe('通行密钥', () => {
  it('lists the passkeys by label and time only, and says in one sentence how to open a closed window', async () => {
    serve({ ...healthy(), items: [] });
    renderApp('#/apps/home');
    await openPart('通行密钥');
    const panel = await screen.findByRole('region', { name: '通行密钥' });
    expect(await within(panel).findByText('手机')).toBeInTheDocument();
    expect(panel).toHaveTextContent('登记于');
    expect(panel).not.toHaveTextContent(/aaguid/i);
    expect(panel).toHaveTextContent('要登记新设备，先在部署里打开登记窗口（最长 2 小时），再回到这里。');
    // The variable and its format are docs/setup.md's, not the page's.
    expect(panel).not.toHaveTextContent(/PASSKEY_REGISTRATION_UNTIL|PASSKEY_RECOVERY|RFC 3339|closed/);
    expect(within(panel).queryByRole('button', { name: '登记这台设备' })).toBeNull();
    // The only passkey stays: no removal, and a hint to register a second one.
    expect(within(panel).queryByRole('button', { name: '移除' })).toBeNull();
    expect(panel).toHaveTextContent('唯一的一个，不能移除');
    expect(panel).toHaveTextContent('再登记一个');
    expect(panel).not.toHaveTextContent('恢复模式');
  });

  it('registers this device while the window is open', async () => {
    const finished: Call[] = [];
    installAuthenticator();
    serve(
      {
        ...healthy(),
        items: [],
        passkeys: passkeyStatus({ registration_open_until: '2026-09-29T18:00:00.000Z', passkeys: [] }),
      },
      (call) => {
        if (call.path.endsWith(':finishPasskeyRegistration')) finished.push(call);
        return passkeyAnswer(call) ?? json({});
      },
    );
    const user = userEvent.setup();
    renderApp('#/apps/home');
    await openPart('通行密钥');
    const panel = await screen.findByRole('region', { name: '通行密钥' });
    await within(panel).findByText(/登记窗口开着/);
    await chooseOption(user, within(panel).getByLabelText('设备'), '笔记本');
    await user.click(within(panel).getByRole('button', { name: '登记这台设备' }));
    expect(await within(panel).findByText('已登记这台设备的通行密钥。')).toBeInTheDocument();
    expect(JSON.parse(finished[0]?.body ?? '{}')).toMatchObject({
      label: 'laptop',
      credential_id: 'BQUFBQUFBQUFBQUFBQUFBQ',
    });
  });

  it('proves a registration with a registered passkey once there is one, and warns while the recovery is on', async () => {
    const calls: Call[] = [];
    installAuthenticator();
    const scenario = (recovery: boolean) => ({
      ...healthy(),
      items: [],
      passkeys: passkeyStatus({ registration_open_until: '2026-09-29T18:00:00.000Z', recovery }),
    });
    serve(scenario(false), (call) => {
      calls.push(call);
      return passkeyAnswer(call) ?? json({});
    });
    const user = userEvent.setup();
    const view = renderApp('#/apps/home');
    await openPart('通行密钥');
    const panel = await screen.findByRole('region', { name: '通行密钥' });
    expect(await within(panel).findByText(/登记前先用一个已登记的通行密钥验证/)).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: '登记这台设备' }));
    expect(await within(panel).findByText('已登记这台设备的通行密钥。')).toBeInTheDocument();
    const assertion = calls.find((call) => call.path.endsWith(':startPasskeyAssertion'));
    expect(JSON.parse(assertion?.body ?? '{}')).toEqual({ purpose: { kind: 'register_passkey' } });
    const started = calls.find((call) => call.path.endsWith(':startPasskeyRegistration'));
    expect(JSON.parse(started?.body ?? '{}')).toMatchObject({ proof: SECRET });
    view.unmount();

    // The recovery on: no proof first, and a warning to turn it off.
    calls.length = 0;
    serve(scenario(true), (call) => {
      calls.push(call);
      return passkeyAnswer(call) ?? json({});
    });
    renderApp('#/apps/home');
    await openPart('通行密钥');
    const again = await screen.findByRole('region', { name: '通行密钥' });
    expect(await within(again).findByText(/恢复模式开着/)).toBeInTheDocument();
    await user.click(within(again).getByRole('button', { name: '登记这台设备' }));
    expect(await within(again).findByText('已登记这台设备的通行密钥。')).toBeInTheDocument();
    expect(calls.some((call) => call.path.endsWith(':startPasskeyAssertion'))).toBe(false);
  });

  it('removes a passkey with a proof for that removal, window or not', async () => {
    const removed: Call[] = [];
    installAuthenticator();
    const two = passkeyStatus({
      passkeys: [
        ...passkeyStatus().passkeys,
        {
          name: 'passkeys/a2V5LXR3bw',
          label: 'security_key',
          created_at: '2026-09-21T08:00:00.000Z',
          last_used_at: null,
        },
      ],
    });
    serve({ ...healthy(), items: [], passkeys: two }, (call) => {
      if (call.path.endsWith(':remove')) {
        removed.push(call);
        return json({ passkey_status: passkeyStatus({ passkeys: [] }) });
      }
      return passkeyAnswer(call) ?? json({});
    });
    const user = userEvent.setup();
    renderApp('#/apps/home');
    await openPart('通行密钥');
    const panel = await screen.findByRole('region', { name: '通行密钥' });
    await within(panel).findByText('安全密钥');
    await user.click(within(panel).getAllByRole('button', { name: '移除' })[0] as HTMLElement);
    await user.click(
      within(screen.getByRole('dialog', { name: '移除通行密钥：手机' })).getByRole('button', {
        name: '用通行密钥确认',
      }),
    );
    await waitFor(() => expect(removed).toHaveLength(1));
    expect(removed[0]?.path).toBe('/api/v1/passkeys/c3ludGhldGlj:remove');
    expect(JSON.parse(removed[0]?.body ?? '{}')).toEqual({ proof: SECRET });
  });
});
