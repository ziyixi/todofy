import { describe, expect, it } from 'vitest';
import { healthy } from '../test/fixtures';
import { apiError, installAuthenticator, json, passkeyAnswer, SECRET, serve } from '../test/harness';
import { proveWithPasskey } from './passkey-proof';

const PURPOSE = { kind: 'switch' as const, setting: 'agent_mode', value: 'allow_t1' };

/** One proof for one purpose: the challenge, the browser's ceremony and the verification, every failure as a sentence. */
describe('proveWithPasskey', () => {
  it('answers the proof for exactly the purpose asked', async () => {
    installAuthenticator();
    const calls = serve(healthy(), (call) => passkeyAnswer(call) ?? json({}));
    expect(await proveWithPasskey(PURPOSE)).toEqual({ ok: true, proof: SECRET });
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({ purpose: PURPOSE });
  });

  it('says when no passkey is registered, when the owner cancels, and when Home refuses the answer', async () => {
    installAuthenticator();
    serve(healthy(), () => apiError(400, 'no_passkeys'));
    expect(await proveWithPasskey(PURPOSE)).toEqual({
      ok: false,
      message: '还没有登记通行密钥：先在「应用 › 个人控制台」页的「通行密钥」里登记一个。',
    });
    installAuthenticator('NotAllowedError');
    serve(healthy(), (call) => passkeyAnswer(call) ?? json({}));
    expect(await proveWithPasskey(PURPOSE)).toEqual({ ok: false, message: '验证已取消或超时。' });
    installAuthenticator();
    serve(healthy(), (call) =>
      call.path.endsWith(':verifyPasskeyAssertion')
        ? apiError(403, 'passkey_refused', '通行密钥验证未通过', '0123456789abcdef', { code: 'challenge_used' })
        : (passkeyAnswer(call) ?? json({})),
    );
    expect(await proveWithPasskey(PURPOSE)).toEqual({ ok: false, message: '通行密钥验证未通过' });
  });
});
