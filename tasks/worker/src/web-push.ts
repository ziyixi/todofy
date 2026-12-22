/**
 * Web Push from the Worker, with WebCrypto only: the VAPID key pair Tasks makes for itself (RFC 8292), the message
 * encryption a browser's subscription asks for (RFC 8291, aes128gcm of RFC 8188) and one POST to its push service.
 * A VAPID token lasts 12 hours; Apple refuses one that lasts more than a day, and a subject that is not a URL or mailto.
 */
import { PUSH_WAIT_MS } from './dependencies.ts';

/** A VAPID key pair: the public point (uncompressed, base64url) and the private key as a JWK. */
export interface VapidKeys {
  publicKey: string;
  privateJwk: JsonWebKey;
}
/** A browser's push subscription (PushSubscription.toJSON()). */
export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}
/** What a push service answered: `gone` when it no longer knows the subscription (404 or 410). */
export interface PushResult {
  ok: boolean;
  status: number;
  gone: boolean;
}

const encoder = new TextEncoder();
const TOKEN_SECONDS = 12 * 3600;
const RECORD_SIZE = 4096;

export function base64url(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('Not base64url');
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** A new extractable ECDSA P-256 key pair for VAPID. */
export async function newVapidKeys(): Promise<VapidKeys> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
  return {
    publicKey: base64url(raw),
    privateJwk: (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey,
  };
}

/** The `Authorization` header for a push to `endpoint`: a VAPID JWT for its origin, signed ES256, and the key. */
export async function vapidAuthorization(
  endpoint: string,
  keys: VapidKeys,
  subject: string,
  now: number,
): Promise<string> {
  const header = base64url(encoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = base64url(
    encoder.encode(
      JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + TOKEN_SECONDS, sub: subject }),
    ),
  );
  const key = await crypto.subtle.importKey('jwk', keys.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
  ]);
  // WebCrypto signs ECDSA as r || s, the form JWS uses.
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    encoder.encode(`${header}.${claims}`),
  );
  return `vapid t=${header}.${claims}.${base64url(new Uint8Array(signature))}, k=${keys.publicKey}`;
}

async function hkdf(salt: Uint8Array<ArrayBuffer>, ikm: Uint8Array<ArrayBuffer>, info: Uint8Array, bytes: number) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: concat(info) }, key, bytes * 8),
  );
}
/** The sender's ephemeral ECDH key and salt; tests pass RFC 8291's, a push makes new ones. */
export interface Ephemeral {
  pair: CryptoKeyPair;
  salt: Uint8Array<ArrayBuffer>;
}
export async function newEphemeral(): Promise<Ephemeral> {
  return {
    pair: (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits',
    ])) as CryptoKeyPair,
    salt: crypto.getRandomValues(new Uint8Array(16)),
  };
}

/** One aes128gcm record of `plaintext` for the subscription's keys (RFC 8291 §3.4, RFC 8188 §2). */
export async function encryptPayload(
  plaintext: Uint8Array,
  target: Pick<PushTarget, 'p256dh' | 'auth'>,
  ephemeral: Ephemeral,
): Promise<Uint8Array<ArrayBuffer>> {
  const uaPublic = fromBase64url(target.p256dh);
  const authSecret = fromBase64url(target.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4 || authSecret.length !== 16) throw new Error('Invalid subscription');
  if (plaintext.length > RECORD_SIZE - 17) throw new Error('Payload too large');
  const asPublic = new Uint8Array((await crypto.subtle.exportKey('raw', ephemeral.pair.publicKey)) as ArrayBuffer);
  const receiver = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  // workers-types names the member `$public`; WebCrypto, workerd included, reads `public`.
  const ecdh = { name: 'ECDH', public: receiver } as unknown as Parameters<SubtleCrypto['deriveBits']>[0];
  const shared = new Uint8Array(await crypto.subtle.deriveBits(ecdh, ephemeral.pair.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(encoder.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const cek = await hkdf(ephemeral.salt, ikm, encoder.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(ephemeral.salt, ikm, encoder.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  // The only record is the last: its padding delimiter is 2.
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(plaintext, Uint8Array.of(2)));
  const header = new Uint8Array(21);
  header.set(ephemeral.salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = asPublic.length;
  return concat(header, asPublic, new Uint8Array(sealed));
}

/** The push services a subscription may name; any other endpoint is refused, so Tasks never posts elsewhere. */
const PUSH_HOSTS = [/^web\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/];
const WINDOWS_PUSH = /^[a-z0-9-]+\.notify\.windows\.com$/;
/** The endpoint's push service host, or undefined for an endpoint Tasks does not post to. */
export function pushService(endpoint: string): string | undefined {
  if (endpoint.length > 1024) return undefined;
  const url = URL.parse(endpoint);
  if (url?.protocol !== 'https:' || url.port || url.username || url.password) return undefined;
  return PUSH_HOSTS.some((host) => host.test(url.hostname)) || WINDOWS_PUSH.test(url.hostname)
    ? url.hostname
    : undefined;
}

/** Sends one message. `urgency` high asks the service to wake the device now; TTL is how long it may wait. */
export async function sendPush(
  target: PushTarget,
  message: unknown,
  keys: VapidKeys,
  options: { subject: string; now: number; ttl: number; urgency: 'high' | 'normal'; topic?: string },
): Promise<PushResult> {
  if (!pushService(target.endpoint)) throw new Error('Unsupported push service');
  const body = await encryptPayload(encoder.encode(JSON.stringify(message)), target, await newEphemeral());
  const headers = new Headers({
    Authorization: await vapidAuthorization(target.endpoint, keys, options.subject, options.now),
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    TTL: String(options.ttl),
    Urgency: options.urgency,
  });
  // A newer message with the same topic replaces one the device has not received yet.
  if (options.topic) headers.set('Topic', options.topic);
  const signal = AbortSignal.timeout(PUSH_WAIT_MS);
  const response = await fetch(target.endpoint, { method: 'POST', headers, body, redirect: 'manual', signal });
  await response.body?.cancel();
  return {
    ok: response.status >= 200 && response.status < 300,
    status: response.status,
    gone: response.status === 404 || response.status === 410,
  };
}
