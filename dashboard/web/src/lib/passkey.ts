/**
 * The browser's half of Home's passkeys (worker/src/passkeys.ts, docs/design.md "Passkeys"): navigator.credentials
 * create() and get() for the options StartPasskeyRegistration and StartPasskeyAssertion answer, and their answers as the
 * base64url fields FinishPasskeyRegistration and VerifyPasskeyAssertion take. What Home accepts is fixed here as well:
 * an ES256 key, user verification required, attestation `none`. A failure is a closed code, never the browser's text.
 * Home's pages call it through api/passkey-proof.ts.
 */
import type {
  PasskeyCreationOptions,
  PasskeyRequestOptions,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';

/** The relying party's and the user's names the authenticator shows (Home names its one owner `home`). */
export const RP_NAME = 'Home';
export const USER_NAME = 'home';
/** COSE ES256, the only algorithm Home verifies. */
const ES256 = -7;

/** The credential fields of FinishPasskeyRegistration, in base64url. */
export interface PasskeyRegistration {
  readonly credential_id: string;
  readonly client_data_json: string;
  readonly attestation_object: string;
}

/** The fields of VerifyPasskeyAssertion, in base64url; `user_handle` empty when the authenticator gave none. */
export interface PasskeyAssertion {
  readonly credential_id: string;
  readonly client_data_json: string;
  readonly authenticator_data: string;
  readonly signature: string;
  readonly user_handle: string;
}

/**
 * Why a ceremony did not answer: no WebAuthn in this browser, the owner cancelled or let it time out (the browser does
 * not tell them apart), the authenticator already holds a passkey Home registered, the page's origin or RP ID was
 * refused, the page aborted it, or an answer of the wrong shape.
 */
export type PasskeyFailure =
  'unsupported' | 'cancelled' | 'exists' | 'security' | 'aborted' | 'invalid_answer' | 'failed';

export type PasskeyResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly failure: PasskeyFailure };

/** Unpadded base64url (RFC 4648 §5) of `bytes`. */
export function toBase64Url(bytes: ArrayBuffer | ArrayBufferView): string {
  const view = ArrayBuffer.isView(bytes)
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
  let binary = '';
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** The bytes of unpadded base64url text; throws on another alphabet, padding or an impossible length. */
export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) throw new TypeError('not unpadded base64url');
  const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (text.length % 4)) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

/** Whether this browser has WebAuthn (a secure context with PublicKeyCredential and navigator.credentials). */
export function passkeysSupported(): boolean {
  // A test, an old browser or an insecure context may lack either.
  const credentials = (globalThis.navigator as Partial<Navigator> | undefined)?.credentials;
  return (
    typeof globalThis.PublicKeyCredential === 'function' &&
    typeof credentials?.create === 'function' &&
    typeof credentials.get === 'function'
  );
}

/** navigator.credentials.create()'s options for StartPasskeyRegistration's answer. */
export function creationOptions(
  options: Pick<PasskeyCreationOptions, 'challenge' | 'rp_id' | 'user_handle' | 'timeout_ms' | 'exclude_credentials'>,
): PublicKeyCredentialCreationOptions {
  return {
    challenge: fromBase64Url(options.challenge),
    rp: { id: options.rp_id, name: RP_NAME },
    user: { id: fromBase64Url(options.user_handle), name: USER_NAME, displayName: USER_NAME },
    pubKeyCredParams: [{ type: 'public-key', alg: ES256 }],
    timeout: options.timeout_ms,
    attestation: 'none',
    authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
    excludeCredentials: options.exclude_credentials.map((id) => ({ type: 'public-key', id: fromBase64Url(id) })),
  };
}

/** navigator.credentials.get()'s options for StartPasskeyAssertion's answer. */
export function requestOptions(
  options: Pick<PasskeyRequestOptions, 'challenge' | 'rp_id' | 'allow_credentials' | 'timeout_ms'>,
): PublicKeyCredentialRequestOptions {
  return {
    challenge: fromBase64Url(options.challenge),
    rpId: options.rp_id,
    allowCredentials: options.allow_credentials.map((id) => ({ type: 'public-key', id: fromBase64Url(id) })),
    userVerification: 'required',
    timeout: options.timeout_ms,
  };
}

/** Registers a passkey for StartPasskeyRegistration's answer: the fields FinishPasskeyRegistration takes, or why not. */
export async function createPasskey(
  options: Pick<PasskeyCreationOptions, 'challenge' | 'rp_id' | 'user_handle' | 'timeout_ms' | 'exclude_credentials'>,
  signal?: AbortSignal,
): Promise<PasskeyResult<PasskeyRegistration>> {
  if (!passkeysSupported()) return { ok: false, failure: 'unsupported' };
  let credential: Credential | null;
  try {
    credential = await globalThis.navigator.credentials.create({
      publicKey: creationOptions(options),
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    return { ok: false, failure: failureOf(error) };
  }
  const response = answerOf(credential);
  const id = bytesOf(credential === null ? undefined : (credential as PublicKeyCredential).rawId);
  const clientData = bytesOf(response?.['clientDataJSON']);
  const attestation = bytesOf(response?.['attestationObject']);
  if (id === null || clientData === null || attestation === null) return { ok: false, failure: 'invalid_answer' };
  return {
    ok: true,
    value: {
      credential_id: toBase64Url(id),
      client_data_json: toBase64Url(clientData),
      attestation_object: toBase64Url(attestation),
    },
  };
}

/** Asserts with a registered passkey for StartPasskeyAssertion's answer: the fields VerifyPasskeyAssertion takes, or why not. */
export async function getPasskey(
  options: Pick<PasskeyRequestOptions, 'challenge' | 'rp_id' | 'allow_credentials' | 'timeout_ms'>,
  signal?: AbortSignal,
): Promise<PasskeyResult<PasskeyAssertion>> {
  if (!passkeysSupported()) return { ok: false, failure: 'unsupported' };
  let credential: Credential | null;
  try {
    credential = await globalThis.navigator.credentials.get({
      publicKey: requestOptions(options),
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    return { ok: false, failure: failureOf(error) };
  }
  const response = answerOf(credential);
  const id = bytesOf(credential === null ? undefined : (credential as PublicKeyCredential).rawId);
  const clientData = bytesOf(response?.['clientDataJSON']);
  const authenticatorData = bytesOf(response?.['authenticatorData']);
  const signature = bytesOf(response?.['signature']);
  const userHandle = response?.['userHandle'];
  const handle = userHandle === null || userHandle === undefined ? new Uint8Array(0) : bytesOf(userHandle);
  if (id === null || clientData === null || authenticatorData === null || signature === null || handle === null)
    return { ok: false, failure: 'invalid_answer' };
  return {
    ok: true,
    value: {
      credential_id: toBase64Url(id),
      client_data_json: toBase64Url(clientData),
      authenticator_data: toBase64Url(authenticatorData),
      signature: toBase64Url(signature),
      user_handle: toBase64Url(handle),
    },
  };
}

/** The response of a public-key credential, as a record of its fields, or null for anything else. */
function answerOf(credential: Credential | null): Record<string, unknown> | null {
  if (credential === null || credential.type !== 'public-key') return null;
  const response = (credential as PublicKeyCredential).response as unknown;
  return typeof response === 'object' && response !== null ? (response as Record<string, unknown>) : null;
}

/** An ArrayBuffer (or a view of one) as bytes; null for anything else. Realm-independent: no instanceof. */
function bytesOf(value: unknown): Uint8Array | null {
  if (Object.prototype.toString.call(value) === '[object ArrayBuffer]') return new Uint8Array(value as ArrayBuffer);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

/** The closed code of a ceremony's rejection (a DOMException's name, as WebAuthn specifies them). */
function failureOf(error: unknown): PasskeyFailure {
  const name = typeof error === 'object' && error !== null && 'name' in error ? error.name : null;
  switch (name) {
    case 'NotAllowedError':
      return 'cancelled';
    case 'InvalidStateError':
      return 'exists';
    case 'SecurityError':
      return 'security';
    case 'AbortError':
      return 'aborted';
    case 'NotSupportedError':
      return 'unsupported';
    default:
      return 'failed';
  }
}
