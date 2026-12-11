/**
 * The owner's passkey for one action on Home (worker/src/passkeys.ts, docs/design.md "Passkeys"): a challenge for the
 * action's exact purpose, the browser's ceremony (lib/passkey.ts) and the proof the action then carries; and the
 * registration of a new passkey while the deployment's window is open, proved by a registered one once there is one.
 * Every failure is a sentence for the owner, never the browser's own text.
 */
import type { PasskeyPurpose } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { PASSKEY_FAILURES, refusalText } from '../lib/ops-labels';
import { createPasskey, getPasskey } from '../lib/passkey';
import { api, toApiError } from './client';

export type Proved = { readonly ok: true; readonly proof: string } | { readonly ok: false; readonly message: string };

/**
 * A failure of the owner API as the owner reads it: a guardrails' or a passkey proof's refusal by its closed code, any
 * other by its message.
 */
export function failureText(error: unknown): string {
  const failure = toApiError(error);
  if (failure.code === 'no_passkeys')
    return '还没有登记通行密钥：先在「应用 › 个人控制台」页的「通行密钥」里登记一个。';
  const coded = ['ops_refused', 'passkey_required', 'passkey_precondition'].includes(failure.code);
  return coded && failure.detail !== null ? refusalText(failure.detail) : failure.message;
}

/** A proof for exactly `purpose` from one of the owner's passkeys, or why there is none. */
export async function proveWithPasskey(purpose: PasskeyPurpose): Promise<Proved> {
  let options;
  try {
    options = (await api.startPasskeyAssertion(purpose)).options;
  } catch (error) {
    return { ok: false, message: failureText(error) };
  }
  const asserted = await getPasskey(options);
  if (!asserted.ok) return { ok: false, message: PASSKEY_FAILURES[asserted.failure] };
  try {
    return { ok: true, proof: (await api.verifyPasskeyAssertion(asserted.value)).proof.proof };
  } catch (error) {
    return { ok: false, message: failureText(error) };
  }
}

/**
 * Registers this device's passkey under `label`; null when it is done, else why not. With `proved` (a passkey is
 * registered and the deployment's recovery is off), a registered passkey proves the registration first.
 */
export async function registerPasskey(label: string, proved = false): Promise<string | null> {
  let proof: string | undefined;
  if (proved) {
    const proving = await proveWithPasskey({ kind: 'register_passkey' });
    if (!proving.ok) return proving.message;
    proof = proving.proof;
  }
  let options;
  try {
    options = (await api.startPasskeyRegistration(proof)).options;
  } catch (error) {
    return failureText(error);
  }
  const created = await createPasskey(options);
  if (!created.ok) return PASSKEY_FAILURES[created.failure];
  try {
    await api.finishPasskeyRegistration(created.value, label);
    return null;
  } catch (error) {
    return failureText(error);
  }
}
