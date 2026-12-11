import { describe, expect, it, vi } from 'vitest';
import {
  createPasskey,
  creationOptions,
  fromBase64Url,
  getPasskey,
  passkeysSupported,
  requestOptions,
  toBase64Url,
} from './passkey';

// Synthetic values only: 32-byte challenges and IDs made of repeated bytes.
const CHALLENGE = toBase64Url(new Uint8Array(32).fill(7));
const HANDLE = toBase64Url(new TextEncoder().encode('home-owner'));
const REGISTERED = toBase64Url(new Uint8Array(16).fill(1));
const CREATION = {
  challenge: CHALLENGE,
  rp_id: 'home.example.com',
  user_handle: HANDLE,
  timeout_ms: 120_000,
  exclude_credentials: [REGISTERED],
};
const REQUEST = {
  challenge: CHALLENGE,
  rp_id: 'home.example.com',
  allow_credentials: [REGISTERED],
  timeout_ms: 120_000,
};

const buffer = (...bytes: number[]) => new Uint8Array(bytes).buffer;

/** A browser with WebAuthn whose ceremonies answer `create` and `get`. */
function browser(
  create: (options: CredentialCreationOptions) => Promise<unknown>,
  get: (options: CredentialRequestOptions) => Promise<unknown>,
) {
  const credentials = { create: vi.fn(create), get: vi.fn(get) };
  vi.stubGlobal('PublicKeyCredential', function PublicKeyCredential() {});
  vi.stubGlobal('navigator', { credentials });
  return credentials;
}

describe('base64url', () => {
  it('writes and reads unpadded base64url, and refuses anything else', () => {
    const bytes = new Uint8Array([0xfb, 0xff, 0x00, 0x7f]);
    expect(toBase64Url(bytes)).toBe('-_8Afw');
    expect(toBase64Url(bytes.buffer)).toBe('-_8Afw');
    expect(toBase64Url(new Uint8Array([9, 0xfb, 0xff, 0x00, 0x7f]).subarray(1))).toBe('-_8Afw');
    expect(fromBase64Url('-_8Afw')).toEqual(bytes);
    expect(fromBase64Url('')).toEqual(new Uint8Array(0));
    for (const text of ['-_8Afw==', '+/8Afw', '-_8Af', 'a b'])
      expect(() => fromBase64Url(text), text).toThrow(TypeError);
  });
});

describe('the ceremonies’ options', () => {
  it('asks for an ES256 key with user verification and attestation none, excluding the registered passkeys', () => {
    const options = creationOptions(CREATION);
    expect(options).toEqual({
      challenge: new Uint8Array(32).fill(7),
      rp: { id: 'home.example.com', name: 'Home' },
      // In this realm: jsdom's TextEncoder answers another realm's Uint8Array.
      user: { id: Uint8Array.from(new TextEncoder().encode('home-owner')), name: 'home', displayName: 'home' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      timeout: 120_000,
      attestation: 'none',
      authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
      excludeCredentials: [{ type: 'public-key', id: new Uint8Array(16).fill(1) }],
    });
  });

  it('asks any registered passkey for an assertion with user verification', () => {
    expect(requestOptions(REQUEST)).toEqual({
      challenge: new Uint8Array(32).fill(7),
      rpId: 'home.example.com',
      allowCredentials: [{ type: 'public-key', id: new Uint8Array(16).fill(1) }],
      userVerification: 'required',
      timeout: 120_000,
    });
  });
});

describe('createPasskey and getPasskey', () => {
  it('answer the authenticator’s bytes as the fields Home takes', async () => {
    const credentials = browser(
      () =>
        Promise.resolve({
          type: 'public-key',
          rawId: buffer(1, 2),
          response: { clientDataJSON: buffer(3), attestationObject: buffer(4, 5) },
        }),
      () =>
        Promise.resolve({
          type: 'public-key',
          rawId: buffer(1, 2),
          response: { clientDataJSON: buffer(3), authenticatorData: buffer(6), signature: buffer(7), userHandle: null },
        }),
    );
    expect(passkeysSupported()).toBe(true);
    const signal = new AbortController().signal;
    expect(await createPasskey(CREATION, signal)).toEqual({
      ok: true,
      value: { credential_id: 'AQI', client_data_json: 'Aw', attestation_object: 'BAU' },
    });
    expect(credentials.create).toHaveBeenCalledWith({ publicKey: creationOptions(CREATION), signal });
    // No user handle from the authenticator: sent empty.
    expect(await getPasskey(REQUEST)).toEqual({
      ok: true,
      value: {
        credential_id: 'AQI',
        client_data_json: 'Aw',
        authenticator_data: 'Bg',
        signature: 'Bw',
        user_handle: '',
      },
    });
    expect(credentials.get).toHaveBeenCalledWith({ publicKey: requestOptions(REQUEST) });
  });

  it('answer a closed failure: no WebAuthn, the browser’s refusals and an answer of the wrong shape', async () => {
    vi.stubGlobal('PublicKeyCredential', undefined);
    expect(passkeysSupported()).toBe(false);
    expect(await createPasskey(CREATION)).toEqual({ ok: false, failure: 'unsupported' });
    expect(await getPasskey(REQUEST)).toEqual({ ok: false, failure: 'unsupported' });

    for (const [name, failure] of [
      ['NotAllowedError', 'cancelled'],
      ['InvalidStateError', 'exists'],
      ['SecurityError', 'security'],
      ['AbortError', 'aborted'],
      ['NotSupportedError', 'unsupported'],
      ['UnknownError', 'failed'],
    ] as const) {
      browser(
        () => Promise.reject(new DOMException('synthetic', name)),
        () => Promise.reject(new DOMException('synthetic', name)),
      );
      expect(await createPasskey(CREATION), name).toEqual({ ok: false, failure });
      expect(await getPasskey(REQUEST), name).toEqual({ ok: false, failure });
    }
    for (const answer of [
      null,
      { type: 'password' },
      { type: 'public-key', rawId: buffer(1), response: { clientDataJSON: 'text' } },
    ]) {
      browser(
        () => Promise.resolve(answer),
        () => Promise.resolve(answer),
      );
      expect(await createPasskey(CREATION), JSON.stringify(answer)).toEqual({ ok: false, failure: 'invalid_answer' });
      expect(await getPasskey(REQUEST), JSON.stringify(answer)).toEqual({ ok: false, failure: 'invalid_answer' });
    }
  });
});
