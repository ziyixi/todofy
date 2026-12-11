/**
 * A synthetic WebAuthn authenticator for the passkey tests (src/webauthn.ts, src/passkeys.ts): a P-256 key pair made
 * with WebCrypto in the test, and the bytes a browser would hand back for it (clientDataJSON, a fmt `none`
 * attestationObject, authenticator data and a DER signature), each part of which a test can change. Nothing in it is a
 * real credential.
 */
import { toBase64Url } from '../src/webauthn.ts';

export type CborInput = number | string | Uint8Array | CborInput[] | Map<number | string, CborInput>;

function head(major: number, value: number): number[] {
  if (value < 24) return [(major << 5) | value];
  if (value < 0x100) return [(major << 5) | 24, value];
  if (value < 0x10000) return [(major << 5) | 25, value >> 8, value & 0xff];
  return [(major << 5) | 26, (value >>> 24) & 0xff, (value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

/** CBOR of the subset webauthn.ts reads. */
export function cbor(value: CborInput): Uint8Array<ArrayBuffer> {
  const out: number[] = [];
  const write = (item: CborInput): void => {
    if (typeof item === 'number') out.push(...(item >= 0 ? head(0, item) : head(1, -1 - item)));
    else if (typeof item === 'string') {
      const bytes = new TextEncoder().encode(item);
      out.push(...head(3, bytes.length), ...bytes);
    } else if (item instanceof Uint8Array) out.push(...head(2, item.length), ...item);
    else if (Array.isArray(item)) {
      out.push(...head(4, item.length));
      for (const entry of item) write(entry);
    } else {
      out.push(...head(5, item.size));
      for (const [key, entry] of item) {
        write(key);
        write(entry);
      }
    }
  };
  write(value);
  return new Uint8Array(out);
}

export function concat(...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** UTF-8 bytes in their own ArrayBuffer, as WebCrypto takes them. */
export function utf8(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(new TextEncoder().encode(text));
}

async function sha256(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

/** r‖s as a DER SEQUENCE of two INTEGERs (what authenticators send). */
export function rawToDer(raw: Uint8Array): Uint8Array<ArrayBuffer> {
  const integer = (bytes: Uint8Array): number[] => {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) start++;
    const value = Array.from(bytes.slice(start));
    if ((value[0] ?? 0) >= 0x80) value.unshift(0);
    return [0x02, value.length, ...value];
  };
  const body = [...integer(raw.slice(0, 32)), ...integer(raw.slice(32))];
  return new Uint8Array([0x30, body.length, ...body]);
}

export const FLAGS = { UP: 0x01, UV: 0x04, AT: 0x40, ED: 0x80 } as const;

export interface ClientDataOverrides {
  readonly type?: string;
  readonly origin?: string;
  readonly challenge?: string;
  readonly crossOrigin?: boolean;
  readonly extra?: Record<string, unknown>;
}

export function clientData(
  type: string,
  challenge: string,
  origin: string,
  overrides: ClientDataOverrides = {},
): Uint8Array<ArrayBuffer> {
  return utf8(
    JSON.stringify({
      type: overrides.type ?? type,
      challenge: overrides.challenge ?? challenge,
      origin: overrides.origin ?? origin,
      ...(overrides.crossOrigin === undefined ? { crossOrigin: false } : { crossOrigin: overrides.crossOrigin }),
      ...overrides.extra,
    }),
  );
}

export interface RegistrationOverrides extends ClientDataOverrides {
  readonly rpId?: string;
  readonly flags?: number;
  readonly fmt?: string;
  readonly attStmt?: Map<number | string, CborInput>;
  /** The COSE key's algorithm (-7 is ES256). */
  readonly alg?: number;
  /** The credential ID inside the attestation, when it should differ from the one reported. */
  readonly attestedId?: Uint8Array;
  readonly signCount?: number;
}

export interface AssertionOverrides extends ClientDataOverrides {
  readonly rpId?: string;
  readonly flags?: number;
  readonly signCount?: number;
  /** Sign other data than what is sent. */
  readonly tamper?: boolean;
  readonly userHandle?: string;
}

/** The base64url fields of FinishPasskeyRegistration. */
export interface Registration {
  readonly credential_id: string;
  readonly client_data_json: string;
  readonly attestation_object: string;
}
/** The base64url fields of VerifyPasskeyAssertion. */
export interface Assertion {
  readonly credential_id: string;
  readonly client_data_json: string;
  readonly authenticator_data: string;
  readonly signature: string;
  readonly user_handle: string;
}

/** A key pair as WebCrypto makes it (each test environment's own lib names the type differently). */
interface KeyPair {
  readonly publicKey: CryptoKey;
  readonly privateKey: CryptoKey;
}

export class SyntheticAuthenticator {
  readonly credentialId: Uint8Array<ArrayBuffer>;
  readonly #keys: KeyPair;
  /** The sign count the next assertion reports (it counts up, as a security key's does). */
  signCount = 0;

  private constructor(credentialId: Uint8Array<ArrayBuffer>, keys: KeyPair) {
    this.credentialId = credentialId;
    this.#keys = keys;
  }

  static async create(credentialIdBytes = 32): Promise<SyntheticAuthenticator> {
    const keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as unknown as KeyPair;
    return new SyntheticAuthenticator(crypto.getRandomValues(new Uint8Array(credentialIdBytes)), keys);
  }

  get id(): string {
    return toBase64Url(this.credentialId);
  }

  async coseKey(alg = -7): Promise<Uint8Array<ArrayBuffer>> {
    const point = new Uint8Array((await crypto.subtle.exportKey('raw', this.#keys.publicKey)) as ArrayBuffer);
    return cbor(
      new Map<number, CborInput>([
        [1, 2],
        [3, alg],
        [-1, 1],
        [-2, point.slice(1, 33)],
        [-3, point.slice(33, 65)],
      ]),
    );
  }

  async authenticatorData(
    rpId: string,
    flags: number,
    signCount: number,
    attested: Uint8Array | null,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const count = new Uint8Array(4);
    new DataView(count.buffer).setUint32(0, signCount);
    return concat(await sha256(utf8(rpId)), new Uint8Array([flags]), count, attested ?? new Uint8Array(0));
  }

  /** What navigator.credentials.create() gives Home for `challenge` (fmt `none`, UP and UV). */
  async register(
    challenge: string,
    origin: string,
    rpId: string,
    overrides: RegistrationOverrides = {},
  ): Promise<Registration> {
    const attestedId = overrides.attestedId ?? this.credentialId;
    const length = new Uint8Array([attestedId.length >> 8, attestedId.length & 0xff]);
    const attested = concat(new Uint8Array(16), length, attestedId, await this.coseKey(overrides.alg));
    const authData = await this.authenticatorData(
      overrides.rpId ?? rpId,
      overrides.flags ?? FLAGS.UP | FLAGS.UV | FLAGS.AT,
      overrides.signCount ?? 0,
      attested,
    );
    const attestation = cbor(
      new Map<string, CborInput>([
        ['fmt', overrides.fmt ?? 'none'],
        ['attStmt', overrides.attStmt ?? new Map()],
        ['authData', authData],
      ]),
    );
    return {
      credential_id: this.id,
      client_data_json: toBase64Url(clientData('webauthn.create', challenge, origin, overrides)),
      attestation_object: toBase64Url(attestation),
    };
  }

  /** What navigator.credentials.get() gives Home for `challenge`; the sign count goes up by one first. */
  async assert(
    challenge: string,
    origin: string,
    rpId: string,
    overrides: AssertionOverrides = {},
  ): Promise<Assertion> {
    this.signCount++;
    const data = await this.authenticatorData(
      overrides.rpId ?? rpId,
      overrides.flags ?? FLAGS.UP | FLAGS.UV,
      overrides.signCount ?? this.signCount,
      null,
    );
    const client = clientData('webauthn.get', challenge, origin, overrides);
    const signed = concat(data, await sha256(overrides.tamper === true ? utf8('other') : client));
    const raw = new Uint8Array(
      await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this.#keys.privateKey, signed),
    );
    return {
      credential_id: this.id,
      client_data_json: toBase64Url(client),
      authenticator_data: toBase64Url(data),
      signature: toBase64Url(rawToDer(raw)),
      user_handle: overrides.userHandle ?? toBase64Url(new TextEncoder().encode('home-owner')),
    };
  }
}
