import { deriveHmacKeyHkdf } from '@ziyixi/edge-auth';
import type { Env } from './types.ts';

const encoder = new TextEncoder();
export class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export function json(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}
export async function sha256(data: string | ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? encoder.encode(data) : new Uint8Array(data);
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}
export function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
function unhex(value: string): Uint8Array<ArrayBuffer> {
  if (!/^(?:[0-9a-f]{2})+$/i.test(value)) throw new Error('invalid_ciphertext');
  return Uint8Array.from(value.match(/../g) ?? [], (s) => parseInt(s, 16));
}
function master(env: Env): Uint8Array<ArrayBuffer> {
  const value = env.CREDENTIAL_KEY ?? '';
  if (!/^[0-9a-f]{64}$/i.test(value)) throw new Error('credential_key_not_configured');
  return unhex(value);
}
async function encryptionKey(env: Env): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', master(env), 'AES-GCM', false, ['encrypt', 'decrypt']);
}
function aad(revisionID: string, url: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(`mail-hero:v1:${revisionID}:${url}`);
}
export async function encryptCredential(env: Env, revisionID: string, url: string, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad(revisionID, url) },
    await encryptionKey(env),
    encoder.encode(plaintext),
  );
  return `v1.${hex(iv)}.${hex(new Uint8Array(cipher))}`;
}
export async function decryptCredential(env: Env, revisionID: string, url: string, value: string): Promise<string> {
  const [version, nonce, cipher, extra] = value.split('.');
  if (version !== 'v1' || extra || nonce?.length !== 24 || !cipher) throw new Error('invalid_ciphertext');
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: unhex(nonce), additionalData: aad(revisionID, url) },
    await encryptionKey(env),
    unhex(cipher),
  );
  return new TextDecoder().decode(plaintext);
}
// eslint-disable-next-line house/no-shared-promise -- Web Crypto derives it in memory, without I/O (signingKey says more)
let currentSigningKey: { master: string; key: Promise<CryptoKey> } | undefined;
async function signingKey(env: Env): Promise<CryptoKey> {
  // Domain separation: confirmation tokens use a derived HMAC key. The
  // salt and info are fixed so existing preview tokens and action signatures stay valid.
  // Keep only the current key. Validate before a cache hit, replace on rotation,
  // and let a failed derivation retry without evicting a newer key's promise.
  // Requests may share this promise: Web Crypto derives in memory, so it settles before the request that made it can
  // end. One that waits for I/O would never settle for the others once that request ended.
  const value = env.CREDENTIAL_KEY ?? '';
  if (!/^[0-9a-f]{64}$/i.test(value)) throw new Error('credential_key_not_configured');
  const normalized = value.toLowerCase();
  if (currentSigningKey?.master === normalized) return currentSigningKey.key;
  const entry = { master: normalized, key: deriveHmacKeyHkdf(unhex(normalized), 'mail-hero', 'tokens-v1') };
  currentSigningKey = entry;
  void entry.key.catch(() => {
    if (currentSigningKey === entry) currentSigningKey = undefined;
  });
  return entry.key;
}
export async function actionHash(env: Env, value: unknown): Promise<string> {
  // Request deduplication can include a low-entropy password. A plain digest
  // would leak an offline password verifier to anyone with a database dump.
  return hex(
    new Uint8Array(
      await crypto.subtle.sign('HMAC', await signingKey(env), encoder.encode(`action:${JSON.stringify(value)}`)),
    ),
  );
}
function base64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function decode64(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error('invalid_token');
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}
export async function signToken(env: Env, payload: Record<string, unknown>): Promise<string> {
  const body = base64url(encoder.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign('HMAC', await signingKey(env), encoder.encode(body));
  return `${body}.${base64url(new Uint8Array(sig))}`;
}
export async function verifyToken<T extends Record<string, unknown> = Record<string, unknown>>(
  env: Env,
  token: string,
): Promise<T | null> {
  try {
    if (token.length > 4096) return null;
    const [body, sig, extra] = token.split('.');
    if (
      !body ||
      !sig ||
      extra ||
      !(await crypto.subtle.verify('HMAC', await signingKey(env), decode64(sig), encoder.encode(body)))
    )
      return null;
    const value: unknown = JSON.parse(new TextDecoder().decode(decode64(body)));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const exp = 'exp' in value ? value.exp : undefined;
    if (typeof exp !== 'number' || exp <= Date.now() / 1000) return null;
    return value as T;
  } catch {
    return null;
  }
}

/** Workers fetch does not pin destination DNS. Destinations must be explicitly
 * provisioned public HTTPS hostnames; never use arbitrary mail/user URL values. */
export function validateTarget(env: Env, value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HttpError(400, 'invalid_target', 'Webhook URL 无效');
  }
  const host = url.hostname.toLowerCase();
  const allowed = (env.WEBHOOK_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.hash ||
    (url.port && url.port !== '443') ||
    !host.includes('.') ||
    host.endsWith('.') ||
    /[[\]:]/.test(host) ||
    /^\d+(\.\d+){3}$/.test(host) ||
    host === 'localhost' ||
    /\.(localhost|local|internal|invalid|test)$/.test(host) ||
    !allowed.includes(host)
  ) {
    throw new HttpError(400, 'target_not_allowed', '目标必须是部署时允许的公网 HTTPS 域名');
  }
  return url;
}
