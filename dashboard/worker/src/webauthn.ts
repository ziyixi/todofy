/**
 * WebAuthn as Home's passkeys use it (passkeys.ts, docs/design.md "Passkeys"), with WebCrypto only: no third-party library.
 * What Home accepts is deliberately narrow, so the code that checks it stays small:
 *
 * - keys: ES256 only (ECDSA on P-256 with SHA-256), a COSE EC2 key with exactly kty, alg, crv, x and y;
 * - attestation: fmt `none` only, with an empty attStmt. Home asks for none: it trusts the registration window it
 *   registers in (a deployment variable the owner opens), not a vendor's certificate chain. A client passes an
 *   authenticator's `packed` self-attestation (no x5c) through even then (WebAuthn §5.1.3); it is refused like every
 *   other format (attestation_unsupported);
 * - every ceremony: the exact origin of Home's host and that host as the RP ID (its SHA-256 is the authenticator
 *   data's rpIdHash), the flags UP and UV both set (the owner was present and unlocked the passkey with the device's
 *   fingerprint, face or PIN), and, for an assertion, a signature by the registered key over the authenticator data and
 *   the SHA-256 of clientDataJSON, with a sign count that never goes back (unless both are 0, as synced passkeys
 *   report).
 *
 * This file checks the bytes; passkeys.ts owns the challenges (their single use, expiry and purpose) and the stored
 * credentials. Every input is bounded before it is decoded (MAX_*); the CBOR decoder reads only what
 * attestationObject and a COSE key use (definite lengths, integers up to 32 bits, byte and text strings, arrays,
 * maps; no tags, floats, simple values or indefinite lengths, at most CBOR_MAX_DEPTH deep and CBOR_MAX_ITEMS wide).
 * Nothing it reads is echoed back or logged: a refusal is one of the closed codes of WebAuthnRefusal.
 */

/** Random bytes of a challenge (passkeys.ts issues them; clientDataJSON carries them back as base64url). */
export const CHALLENGE_BYTES = 32;
/** The largest credential ID Home stores (WebAuthn allows 1023; authenticators use 16 to 128). */
export const MAX_CREDENTIAL_ID_BYTES = 255;
/**
 * clientDataJSON: browsers write about 130 to 250 bytes (type, challenge, origin, crossOrigin and a note some add).
 * These bounds keep a ceremony's request within the owner API's body limit (http.ts MAX_BODY_BYTES).
 */
export const MAX_CLIENT_DATA_BYTES = 512;
/** An fmt `none` attestationObject: its CBOR map around authenticator data of at most 37 + 18 + 255 + 77 bytes and extensions. */
export const MAX_ATTESTATION_OBJECT_BYTES = 512;
/** 37 bytes without extensions; an assertion never carries attested credential data. */
export const MIN_AUTHENTICATOR_DATA_BYTES = 37;
export const MAX_AUTHENTICATOR_DATA_BYTES = 256;
/** An ASN.1 DER ECDSA P-256 signature: SEQUENCE of two INTEGERs of at most 33 bytes each. */
export const MAX_SIGNATURE_BYTES = 72;
export const MAX_USER_HANDLE_BYTES = 64;
export const CBOR_MAX_DEPTH = 4;
export const CBOR_MAX_ITEMS = 16;

/** Why a ceremony's bytes are refused. */
export type WebAuthnRefusal =
  /** A field is over its bound. */
  | 'input_too_large'
  /** Not base64url, not JSON or CBOR of the expected shape, or truncated. */
  | 'malformed'
  /** clientDataJSON's type is not the ceremony's (`webauthn.create` or `webauthn.get`). */
  | 'client_data_type'
  /** clientDataJSON's origin is not exactly Home's. */
  | 'origin_mismatch'
  /** The ceremony ran in a frame of another origin (crossOrigin or topOrigin). */
  | 'cross_origin'
  /** The authenticator data's rpIdHash is not the SHA-256 of Home's host. */
  | 'rp_id_mismatch'
  /** The flag UP (user present) is not set. */
  | 'user_not_present'
  /** The flag UV (user verified) is not set. */
  | 'user_not_verified'
  /** An attestation format other than `none`. */
  | 'attestation_unsupported'
  /** A key other than an ES256 P-256 COSE key, or one WebCrypto does not take. */
  | 'key_unsupported'
  /** The attested credential's ID is not the credential ID the browser reported. */
  | 'credential_mismatch'
  /** The signature does not verify with the registered key. */
  | 'signature_invalid'
  /** The sign count did not grow (a cloned authenticator may report an old one). */
  | 'counter_regression';

export type Checked<T> = ({ readonly ok: true } & T) | { readonly ok: false; readonly code: WebAuthnRefusal };

const refuse = (code: WebAuthnRefusal): { readonly ok: false; readonly code: WebAuthnRefusal } => ({ ok: false, code });

// ---- base64url ----------------------------------------------------------------------------------------------------

const B64URL = /^[A-Za-z0-9_-]*$/;

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/**
 * The bytes of unpadded base64url text of at most `max` bytes, or null: another alphabet, padding, a length no
 * encoding has, or a non-canonical last character (so one byte string has exactly one spelling).
 */
export function fromBase64Url(text: string, max: number): Uint8Array<ArrayBuffer> | null {
  if (text.length > Math.ceil((max * 4) / 3) || text.length % 4 === 1 || !B64URL.test(text)) return null;
  let binary: string;
  try {
    binary = atob(text.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (text.length % 4)) % 4));
  } catch {
    return null;
  }
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return bytes.length <= max && toBase64Url(bytes) === text ? bytes : null;
}

export async function sha256(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

// ---- CBOR (RFC 8949), the subset WebAuthn's structures use --------------------------------------------------------

export type CborValue = number | string | Uint8Array | CborValue[] | Map<number | string, CborValue>;

export class CborError extends Error {
  constructor() {
    super('malformed CBOR');
    this.name = 'CborError';
  }
}

/** The head of the data item at `offset`: its major type, its argument and the offset after the head. */
function readHead(bytes: Uint8Array, offset: number): { major: number; argument: number; at: number } {
  const initial = bytes[offset];
  if (initial === undefined) throw new CborError();
  const major = initial >> 5;
  const info = initial & 0x1f;
  const at = offset + 1;
  if (info < 24) return { major, argument: info, at };
  // 64-bit arguments, reserved values and indefinite lengths are outside the subset.
  if (info !== 24 && info !== 25 && info !== 26) throw new CborError();
  const size = info === 24 ? 1 : info === 25 ? 2 : 4;
  if (at + size > bytes.length) throw new CborError();
  let argument = 0;
  for (let i = 0; i < size; i++) argument = argument * 256 + (bytes[at + i] ?? 0);
  return { major, argument, at: at + size };
}

/** A map of `count` pairs from `at` (keys numbers or text, each once) and the offset after it. */
function readMap(bytes: Uint8Array, at: number, count: number, depth: number): { value: CborValue; end: number } {
  if (count > CBOR_MAX_ITEMS) throw new CborError();
  const map = new Map<number | string, CborValue>();
  let end = at;
  for (let i = 0; i < count; i++) {
    const key = readCbor(bytes, end, depth + 1);
    if (typeof key.value !== 'number' && typeof key.value !== 'string') throw new CborError();
    if (map.has(key.value)) throw new CborError();
    const value = readCbor(bytes, key.end, depth + 1);
    map.set(key.value, value.value);
    end = value.end;
  }
  return { value: map, end };
}

/** One data item at `offset` and the offset after it. Throws CborError for anything outside the subset. */
export function readCbor(bytes: Uint8Array, offset = 0, depth = 0): { value: CborValue; end: number } {
  if (depth > CBOR_MAX_DEPTH) throw new CborError();
  const head = readHead(bytes, offset);
  const { major, argument } = head;
  let { at } = head;
  switch (major) {
    case 0:
      return { value: argument, end: at };
    case 1:
      return { value: -1 - argument, end: at };
    case 2:
    case 3: {
      if (at + argument > bytes.length) throw new CborError();
      const slice = bytes.slice(at, at + argument);
      if (major === 2) return { value: slice, end: at + argument };
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(slice);
      } catch {
        throw new CborError();
      }
      return { value: text, end: at + argument };
    }
    case 4: {
      if (argument > CBOR_MAX_ITEMS) throw new CborError();
      const items: CborValue[] = [];
      for (let i = 0; i < argument; i++) {
        const item = readCbor(bytes, at, depth + 1);
        items.push(item.value);
        at = item.end;
      }
      return { value: items, end: at };
    }
    case 5:
      return readMap(bytes, at, argument, depth);
    default:
      throw new CborError(); // tags, floats and simple values
  }
}

/** The one data item `bytes` holds, nothing after it. */
export function decodeCbor(bytes: Uint8Array): CborValue {
  const { value, end } = readCbor(bytes);
  if (end !== bytes.length) throw new CborError();
  return value;
}

// ---- clientDataJSON -----------------------------------------------------------------------------------------------

export type CeremonyType = 'webauthn.create' | 'webauthn.get';

/**
 * What clientDataJSON says: its challenge, once its type is `type`, its origin exactly `origin` and the ceremony ran in
 * a top-level page of that origin. A refusal after the challenge was read carries it too, so that the caller spends it
 * (passkeys.ts): an attempt from another origin still uses up the challenge it names.
 */
export type ClientData =
  | { readonly ok: true; readonly challenge: Uint8Array<ArrayBuffer> }
  | { readonly ok: false; readonly code: WebAuthnRefusal; readonly challenge: Uint8Array<ArrayBuffer> | null };

export function readClientData(bytes: Uint8Array, type: CeremonyType, origin: string): ClientData {
  const malformed = { ok: false, code: 'malformed', challenge: null } as const;
  if (bytes.length > MAX_CLIENT_DATA_BYTES) return { ok: false, code: 'input_too_large', challenge: null };
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return malformed;
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return malformed;
  const fields = data as Record<string, unknown>;
  if (
    typeof fields['type'] !== 'string' ||
    typeof fields['challenge'] !== 'string' ||
    typeof fields['origin'] !== 'string'
  )
    return malformed;
  if (fields['crossOrigin'] !== undefined && typeof fields['crossOrigin'] !== 'boolean') return malformed;
  const challenge = fromBase64Url(fields['challenge'], CHALLENGE_BYTES);
  if (challenge?.length !== CHALLENGE_BYTES) return malformed;
  if (fields['type'] !== type) return { ok: false, code: 'client_data_type', challenge };
  if (fields['origin'] !== origin) return { ok: false, code: 'origin_mismatch', challenge };
  if (fields['crossOrigin'] === true || fields['topOrigin'] !== undefined)
    return { ok: false, code: 'cross_origin', challenge };
  return { ok: true, challenge };
}

// ---- authenticator data -------------------------------------------------------------------------------------------

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;
const FLAG_ED = 0x80;

export interface AuthenticatorData {
  readonly rpIdHash: Uint8Array;
  readonly flags: number;
  readonly signCount: number;
  /** Registration only (flag AT): the new credential's ID and its COSE key's bytes. */
  readonly attested: { readonly credentialId: Uint8Array; readonly key: Uint8Array } | null;
}

/**
 * The fields of authenticator data (WebAuthn §6.1). `attested`: a registration's, which must carry attested credential
 * data (flag AT); an assertion's must not. Extensions (flag ED) are read as one CBOR map and otherwise ignored. Throws
 * CborError for a malformed or truncated one, or one with bytes left over.
 */
export function parseAuthenticatorData(bytes: Uint8Array, attested: boolean): AuthenticatorData {
  if (bytes.length < MIN_AUTHENTICATOR_DATA_BYTES) throw new CborError();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = bytes[32] ?? 0;
  const signCount = view.getUint32(33);
  let at = MIN_AUTHENTICATOR_DATA_BYTES;
  let credential: AuthenticatorData['attested'] = null;
  if (((flags & FLAG_AT) !== 0) !== attested) throw new CborError();
  if (attested) {
    // aaguid (16 bytes; self-reported and unattested under `none`, zero from some providers; not checked), the
    // credential ID's length and ID, then the COSE key.
    if (at + 18 > bytes.length) throw new CborError();
    const length = view.getUint16(at + 16);
    at += 18;
    if (length === 0 || length > MAX_CREDENTIAL_ID_BYTES || at + length > bytes.length) throw new CborError();
    const credentialId = bytes.slice(at, at + length);
    at += length;
    const key = readCbor(bytes, at);
    credential = { credentialId, key: bytes.slice(at, key.end) };
    at = key.end;
  }
  if ((flags & FLAG_ED) !== 0) {
    const extensions = readCbor(bytes, at);
    if (!(extensions.value instanceof Map)) throw new CborError();
    at = extensions.end;
  }
  if (at !== bytes.length) throw new CborError();
  return { rpIdHash: bytes.slice(0, 32), flags, signCount, attested: credential };
}

/** The checks both ceremonies make of authenticator data: Home's RP ID, then UP and UV. */
async function checkRpAndFlags(data: AuthenticatorData, rpId: string): Promise<WebAuthnRefusal | null> {
  if (!equalBytes(data.rpIdHash, await sha256(Uint8Array.from(new TextEncoder().encode(rpId)))))
    return 'rp_id_mismatch';
  if ((data.flags & FLAG_UP) === 0) return 'user_not_present';
  if ((data.flags & FLAG_UV) === 0) return 'user_not_verified';
  return null;
}

// ---- COSE keys and signatures -------------------------------------------------------------------------------------

const COSE_KTY = 1;
const COSE_ALG = 3;
const COSE_CRV = -1;
const COSE_X = -2;
const COSE_Y = -3;
const KTY_EC2 = 2;
const ALG_ES256 = -7;
const CRV_P256 = 1;
const EC_ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256' } as const;
/** An uncompressed P-256 point: 0x04, then x and y. What passkeys.ts stores. */
export const PUBLIC_KEY_BYTES = 65;

/** The uncompressed point of an ES256 P-256 COSE key with exactly its five labels, or null. */
export function coseToPoint(bytes: Uint8Array): Uint8Array<ArrayBuffer> | null {
  let key: CborValue;
  try {
    key = decodeCbor(bytes);
  } catch {
    return null;
  }
  if (!(key instanceof Map) || key.size !== 5) return null;
  const x = key.get(COSE_X);
  const y = key.get(COSE_Y);
  if (key.get(COSE_KTY) !== KTY_EC2 || key.get(COSE_ALG) !== ALG_ES256 || key.get(COSE_CRV) !== CRV_P256) return null;
  if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) return null;
  const point = new Uint8Array(PUBLIC_KEY_BYTES);
  point[0] = 0x04;
  point.set(x, 1);
  point.set(y, 33);
  return point;
}

/** A WebCrypto key of a stored point; null when it is not a point of P-256. */
export async function importPoint(point: Uint8Array<ArrayBuffer>): Promise<CryptoKey | null> {
  if (point.length !== PUBLIC_KEY_BYTES || point[0] !== 0x04) return null;
  try {
    return await crypto.subtle.importKey('raw', point, EC_ALGORITHM, false, ['verify']);
  } catch {
    return null;
  }
}

/** One DER INTEGER at `at` as 32 big-endian bytes, and the offset after it; null if it is not one or is too large. */
function derInteger(bytes: Uint8Array, at: number): { value: Uint8Array; end: number } | null {
  const length = bytes[at + 1];
  if (bytes[at] !== 0x02 || length === undefined || length === 0 || length > 33 || at + 2 + length > bytes.length)
    return null;
  let value = bytes.slice(at + 2, at + 2 + length);
  if ((value[0] ?? 0) >= 0x80) return null; // negative
  while (value.length > 1 && value[0] === 0) value = value.slice(1);
  if (value.length > 32) return null;
  const out = new Uint8Array(32);
  out.set(value, 32 - value.length);
  return { value: out, end: at + 2 + length };
}

/** An ASN.1 DER ECDSA signature (what authenticators send) as r‖s (what WebCrypto verifies), or null. */
export function derToRaw(signature: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (
    signature.length < 8 ||
    signature.length > MAX_SIGNATURE_BYTES ||
    signature[0] !== 0x30 ||
    signature[1] !== signature.length - 2
  )
    return null;
  const r = derInteger(signature, 2);
  const s = r === null ? null : derInteger(signature, r.end);
  if (r === null || s === null || s.end !== signature.length) return null;
  const raw = new Uint8Array(64);
  raw.set(r.value, 0);
  raw.set(s.value, 32);
  return raw;
}

// ---- the two ceremonies -------------------------------------------------------------------------------------------

export interface Attested {
  /** The uncompressed P-256 point to store. */
  readonly publicKey: Uint8Array<ArrayBuffer>;
  readonly signCount: number;
}

/**
 * A registration's attestationObject (WebAuthn §7.1, steps 11 to 25 for fmt `none`): an ES256 key for `credentialId`,
 * made for `rpId` with UP and UV. The caller checked clientDataJSON (readClientData) and its challenge.
 */
export async function readAttestation(
  attestationObject: Uint8Array,
  credentialId: Uint8Array,
  rpId: string,
): Promise<Checked<Attested>> {
  if (attestationObject.length > MAX_ATTESTATION_OBJECT_BYTES) return refuse('input_too_large');
  let data: AuthenticatorData;
  try {
    const object = decodeCbor(attestationObject);
    if (!(object instanceof Map) || object.size !== 3) return refuse('malformed');
    const fmt = object.get('fmt');
    const statement = object.get('attStmt');
    const authData = object.get('authData');
    if (typeof fmt !== 'string' || !(statement instanceof Map) || !(authData instanceof Uint8Array))
      return refuse('malformed');
    if (fmt !== 'none') return refuse('attestation_unsupported');
    if (statement.size !== 0) return refuse('malformed');
    data = parseAuthenticatorData(authData, true);
  } catch {
    return refuse('malformed');
  }
  const flags = await checkRpAndFlags(data, rpId);
  if (flags !== null) return refuse(flags);
  if (data.attested === null) return refuse('malformed');
  if (!equalBytes(data.attested.credentialId, credentialId)) return refuse('credential_mismatch');
  const point = coseToPoint(data.attested.key);
  if (point === null || (await importPoint(point)) === null) return refuse('key_unsupported');
  return { ok: true, publicKey: point, signCount: data.signCount };
}

export interface AssertionInput {
  readonly authenticatorData: Uint8Array<ArrayBuffer>;
  readonly clientDataJson: Uint8Array<ArrayBuffer>;
  readonly signature: Uint8Array;
}

/**
 * An assertion (WebAuthn §7.2, steps 13 to 22) by the credential whose stored point and sign count are given: Home's
 * RP ID with UP and UV, a valid signature over authenticatorData ‖ SHA-256(clientDataJSON), and a sign count above
 * the stored one unless both are 0. Answers the new sign count. The caller checked clientDataJSON and its challenge.
 */
export async function checkAssertion(
  input: AssertionInput,
  publicKey: Uint8Array<ArrayBuffer>,
  storedCount: number,
  rpId: string,
): Promise<Checked<{ readonly signCount: number }>> {
  if (input.authenticatorData.length > MAX_AUTHENTICATOR_DATA_BYTES || input.signature.length > MAX_SIGNATURE_BYTES)
    return refuse('input_too_large');
  let data: AuthenticatorData;
  try {
    data = parseAuthenticatorData(input.authenticatorData, false);
  } catch {
    return refuse('malformed');
  }
  const flags = await checkRpAndFlags(data, rpId);
  if (flags !== null) return refuse(flags);
  const raw = derToRaw(input.signature);
  if (raw === null) return refuse('signature_invalid');
  const key = await importPoint(publicKey);
  if (key === null) return refuse('key_unsupported');
  const clientHash = await sha256(input.clientDataJson);
  const signed = new Uint8Array(input.authenticatorData.length + clientHash.length);
  signed.set(input.authenticatorData, 0);
  signed.set(clientHash, input.authenticatorData.length);
  let valid: boolean;
  try {
    valid = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, raw, signed);
  } catch {
    valid = false;
  }
  if (!valid) return refuse('signature_invalid');
  if ((data.signCount !== 0 || storedCount !== 0) && data.signCount <= storedCount) return refuse('counter_regression');
  return { ok: true, signCount: data.signCount };
}
