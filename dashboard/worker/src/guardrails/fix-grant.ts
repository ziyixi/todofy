/**
 * Cryptographic fix-run scope grants (`Ops-Fix-Grant` trailers) and post-merge public commit scope verification.
 *
 * When `OPS_FIX_GRANT_KEY` (a 32-byte RFC 8032 Ed25519 seed as 64 lowercase hex chars) is configured, Home signs
 * separate `public_grant` and `private_grant` tokens for each approved fix handed out by `ops_fix_list`:
 * - `public_grant` carries only non-`private/` scopes plus `pin: boolean` (whether the `private` gitlink may move),
 *   so private repository paths never enter a public commit message.
 * - `private_grant` (issued only when the approved scope includes `private/...` paths) carries only those private
 *   scopes, bound to the same `item` and plan `fp`.
 *
 * `private/ops/fix_gate.py` verifies both tokens offline in CI using `OPS_FIX_GRANT_PUBLIC_KEY`.
 */
import { coversPath } from './rules.ts';

const GRANT_DOMAIN = 'todofy.ops.fix.grant.v1\x00';
const GRANT_KEY_RE = /^[0-9a-f]{64}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GRANT_TTL_MS = 24 * 60 * 60 * 1000;
const COMPARE_MAX_BYTES = 512 * 1024;
const COMPARE_TIMEOUT_MS = 10_000;
const PUBLIC_NOTES = ['handoff/', 'docs/history/handoff/'] as const;
/** RFC 8410 PKCS#8 header wrapping a raw 32-byte Ed25519 seed (`302e020100300506032b657004220420`). */
const PKCS8_ED25519_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);
const UTF8 = new TextEncoder();

export interface FixGrantRequest {
  readonly itemId: string;
  readonly planId: string;
  readonly fingerprint: string;
  readonly scope: readonly string[];
  readonly now: number;
  readonly lockExpiresAt: number;
}

export interface IssuedFixGrants {
  readonly public_grant?: string;
  readonly private_grant?: string;
}

export interface MergedScopeEnv {
  readonly GITHUB_REPOSITORY?: string;
  readonly GITHUB_ACTIONS_TOKEN?: string;
}

export type ScopeFetch = (url: string, init: RequestInit) => Promise<Response>;

export type ScopeCheckResult =
  | { readonly status: 'skipped' | 'ok' | 'unavailable' }
  | { readonly status: 'violation'; readonly outOfScope: number; readonly guarded: number };

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Splits approved scope entries into public paths and `private/...` paths so private paths never enter public grants. */
export function splitFixScopes(scope: readonly string[]): {
  readonly publicScopes: readonly string[];
  readonly privateScopes: readonly string[];
} {
  const publicScopes: string[] = [];
  const privateScopes: string[] = [];
  for (const entry of scope) {
    if (entry === 'private' || entry.startsWith('private/')) privateScopes.push(entry);
    else publicScopes.push(entry);
  }
  return { publicScopes, privateScopes };
}

/** Signs one canonical grant payload with the 32-byte Ed25519 seed (`todofy.ops.fix.grant.v1\0` domain separation). */
export async function signGrantToken(seedHex: string, payload: Readonly<Record<string, unknown>>): Promise<string> {
  const seed = hexToBytes(seedHex);
  const pkcs8 = new Uint8Array(PKCS8_ED25519_PREFIX.length + seed.length);
  pkcs8.set(PKCS8_ED25519_PREFIX, 0);
  pkcs8.set(seed, PKCS8_ED25519_PREFIX.length);
  const key = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, false, ['sign']);
  const payloadBytes = UTF8.encode(canonicalJson(payload));
  const domain = UTF8.encode(GRANT_DOMAIN);
  const signingInput = new Uint8Array(domain.length + payloadBytes.length);
  signingInput.set(domain, 0);
  signingInput.set(payloadBytes, domain.length);
  const signature = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key, signingInput));
  return `${toBase64Url(payloadBytes)}.${toBase64Url(signature)}`;
}

/** Issues signed public (and, when needed, private) `Ops-Fix-Grant` tokens, or `{}` when no valid signing key is set. */
export async function issueFixGrants(seedHex: string | undefined, request: FixGrantRequest): Promise<IssuedFixGrants> {
  const trimmed = seedHex?.trim() ?? '';
  if (!GRANT_KEY_RE.test(trimmed)) return {};
  const { publicScopes, privateScopes } = splitFixScopes(request.scope);
  const exp = Math.floor(Math.max(request.lockExpiresAt, request.now + GRANT_TTL_MS) / 1000);
  const hasPrivate = privateScopes.length > 0;
  const publicGrant = await signGrantToken(trimmed, {
    v: 1,
    repo: 'public',
    item: request.itemId,
    plan: request.planId,
    fp: request.fingerprint,
    exp,
    pin: hasPrivate,
    scopes: publicScopes,
  });
  if (!hasPrivate) return { public_grant: publicGrant };
  const privateGrant = await signGrantToken(trimmed, {
    v: 1,
    repo: 'private',
    item: request.itemId,
    plan: request.planId,
    fp: request.fingerprint,
    exp,
    scopes: privateScopes,
  });
  return { public_grant: publicGrant, private_grant: privateGrant };
}

function isPublicNote(path: string): boolean {
  return PUBLIC_NOTES.some((prefix) => path.startsWith(prefix));
}

async function readBoundedText(response: Response): Promise<string | null> {
  if (response.body === null) return response.text();
  const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    const chunk = step.value;
    total += chunk.byteLength;
    if (total > COMPARE_MAX_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(chunk);
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

function parseCommitFiles(text: string): readonly string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const files = (parsed as { readonly files?: unknown }).files;
  if (!Array.isArray(files)) return null;
  const names: string[] = [];
  for (const entry of files) {
    if (typeof entry !== 'object' || entry === null) continue;
    const filename = (entry as { readonly filename?: unknown }).filename;
    if (typeof filename === 'string' && filename !== '') names.push(filename);
  }
  return names;
}

function countScopeViolations(
  filenames: readonly string[],
  scope: readonly string[],
  guardedPaths: readonly string[],
): { readonly outOfScope: number; readonly guarded: number } {
  const { publicScopes } = splitFixScopes(scope);
  let outOfScope = 0;
  let guarded = 0;
  for (const filename of filenames) {
    if (filename === 'private' || isPublicNote(filename)) continue;
    if (guardedPaths.some((pattern) => coversPath(pattern, filename))) guarded += 1;
    if (!publicScopes.some((pattern) => coversPath(pattern, filename))) outOfScope += 1;
  }
  return { outOfScope, guarded };
}

/**
 * Post-merge detector: reads a merged commit's public file list from GitHub (`Contents: read` on the public repository)
 * and counts any non-note file outside the approved public scope or inside `guardedPaths`. Never logs file names.
 */
export async function verifyMergedCommitScope(
  env: MergedScopeEnv,
  commit: string,
  scope: readonly string[],
  guardedPaths: readonly string[],
  fetcher: ScopeFetch = (url, init) => fetch(url, init),
): Promise<ScopeCheckResult> {
  const repo = env.GITHUB_REPOSITORY?.trim() ?? '';
  const token = env.GITHUB_ACTIONS_TOKEN?.trim() ?? '';
  if (!REPO_RE.test(repo) || token === '' || !COMMIT_SHA_RE.test(commit)) return { status: 'skipped' };
  let response: Response;
  try {
    response = await fetcher(`https://api.github.com/repos/${repo}/commits/${commit}`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'home-dashboard',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(COMPARE_TIMEOUT_MS),
    });
  } catch {
    return { status: 'unavailable' };
  }
  if (!response.ok) return { status: 'unavailable' };
  const text = await readBoundedText(response);
  const filenames = text === null ? null : parseCommitFiles(text);
  if (filenames === null) return { status: 'unavailable' };
  const { outOfScope, guarded } = countScopeViolations(filenames, scope, guardedPaths);
  return outOfScope > 0 || guarded > 0 ? { status: 'violation', outOfScope, guarded } : { status: 'ok' };
}
