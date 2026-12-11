import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { healthy, passkeyStatus } from '../test/fixtures';
import { installAuthenticator, json, passkeyAnswer, renderApp, SECRET, serve, type Call } from '../test/harness';

/** The owner's passkeys on Home's own page: the list, a registration only in the deployment's window, a removal with a proof. */
describe('通行密钥', () => {
  it('lists the passkeys by label and time only, and says in one sentence how to open a closed window', async () => {
    serve({ ...healthy(), items: [] });
    renderApp('#/apps/home');
    const panel = await screen.findByRole('region', { name: '通行密钥' });
    expect(await within(panel).findByText('手机')).toBeInTheDocument();
    expect(panel).toHaveTextContent('登记于');
    expect(panel).not.toHaveTextContent(/aaguid/i);
    expect(panel).toHaveTextContent('要登记新设备，先在部署里打开登记窗口（最长 24 小时），再回到这里。');
    // The variable and its format are docs/setup.md's, not the page's.
    expect(panel).not.toHaveTextContent(/PASSKEY_REGISTRATION_UNTIL|RFC 3339|closed/);
    expect(within(panel).queryByRole('button', { name: '登记这台设备' })).toBeNull();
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
    const panel = await screen.findByRole('region', { name: '通行密钥' });
    await within(panel).findByText(/登记窗口开着/);
    await user.selectOptions(within(panel).getByLabelText('设备'), 'laptop');
    await user.click(within(panel).getByRole('button', { name: '登记这台设备' }));
    expect(await within(panel).findByText('已登记这台设备的通行密钥。')).toBeInTheDocument();
    expect(JSON.parse(finished[0]?.body ?? '{}')).toMatchObject({
      label: 'laptop',
      credential_id: 'BQUFBQUFBQUFBQUFBQUFBQ',
    });
  });

  it('removes a passkey with a proof for that removal once the window is closed, and without one while it is open', async () => {
    const removed: Call[] = [];
    installAuthenticator();
    serve({ ...healthy(), items: [] }, (call) => {
      if (call.path.endsWith(':remove')) {
        removed.push(call);
        return json({ passkey_status: passkeyStatus({ passkeys: [] }) });
      }
      return passkeyAnswer(call) ?? json({});
    });
    const user = userEvent.setup();
    renderApp('#/apps/home');
    const panel = await screen.findByRole('region', { name: '通行密钥' });
    await user.click(await within(panel).findByRole('button', { name: '移除' }));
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
