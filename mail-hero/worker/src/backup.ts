import type { Env } from './types.ts';
import { coordinatorRequest } from './capacity.ts';
import type { RouteContext, Routed } from '@ziyixi/worker-kit';
import { HttpError, json, sha256 } from './security.ts';
import { handleBackupArtifactAPI } from './backup-artifacts.ts';

export const BACKUP_PREFIX = '/api/internal/backup';
export function canonicalJSON(value: unknown): string {
  if (value === undefined) return 'null';
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(',')}]`;
  return `{${Object.keys(value)
    .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJSON((value as Record<string, unknown>)[key])}`)
    .join(',')}}`;
}
/** What the Worker reads of the coordinator's /backup/status answer (backup-state.ts BackupState.status). */
export interface BackupStatus {
  readonly state: string;
  readonly backup_id: string | null;
  readonly executor: string;
  readonly paused: boolean;
  readonly manifest_sha256?: string;
  readonly remote_locator?: string;
}
export async function backupStatus(env: Env): Promise<BackupStatus> {
  const response = await coordinatorRequest(env, '/backup/status');
  if (!response.ok) throw new HttpError(503, 'backup_unavailable', '备份状态暂不可用');
  return response.json<BackupStatus>();
}
export async function acquireMutationLease(env: Env): Promise<string> {
  const response = await coordinatorRequest(env, '/mutation/begin', {});
  if (!response.ok) throw new HttpError(503, 'backup_in_progress', '备份快照期间暂不接受修改；新邮件仍会归档');
  return (await response.json<{ id: string }>()).id;
}
export async function releaseMutationLease(env: Env, id: string): Promise<void> {
  const response = await coordinatorRequest(env, '/mutation/end', { id });
  if (!response.ok) throw new Error('mutation_lease_release_failed');
}
export async function withBackupWrite<T>(env: Env, operation: () => Promise<T>): Promise<T> {
  const id = await acquireMutationLease(env);
  try {
    return await operation();
  } finally {
    await releaseMutationLease(env, id);
  }
}

async function equalSecret(got: string, want: string): Promise<boolean> {
  const a = await sha256(got),
    b = await sha256(want);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}
/** This route uses a dedicated machine credential; the deployment's Access
 * machine policy is additional protection, never a replacement for this check. */
export async function authenticateBackupRequest(request: Request, env: Env): Promise<void> {
  const value = request.headers.get('Authorization') ?? '';
  if (!env.BACKUP_TOKEN || env.BACKUP_TOKEN.length < 32)
    throw new HttpError(503, 'backup_unconfigured', '备份入口尚未配置');
  if (!value.startsWith('Bearer ') || !(await equalSecret(value.slice(7), env.BACKUP_TOKEN)))
    throw new HttpError(401, 'backup_unauthorized', '备份凭据无效');
}
/** A request's body as text, or null for one longer than `limit` bytes. */
export async function readBody(request: Request, limit: number): Promise<string | null> {
  const body = request.body as ReadableStream<Uint8Array> | null;
  if (body === null) return '';
  const decoder = new TextDecoder();
  let text = '',
    length = 0;
  for await (const chunk of body) {
    length += chunk.byteLength;
    if (length > limit) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}
async function handleBackupAPI(request: Request, env: Env): Promise<Response> {
  const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  await authenticateBackupRequest(request, env);
  const url = new URL(request.url),
    action = url.pathname.slice(BACKUP_PREFIX.length);
  if (action === '/artifacts' || action.startsWith('/artifacts/')) return handleBackupArtifactAPI(request, env);
  // The native runner calls the coordinator's snapshot exports itself, so the retired v1 collector's actions
  // (begin, status, the exports, finish and cancel) are not served. /writers lists the IDs /reconcile-writer takes.
  if (!/^\/(writers|reconcile-writer|native\/run|native\/status)$/.test(action))
    return new Response(null, { status: 404, headers });
  if (!['GET', 'POST'].includes(request.method)) return new Response(null, { status: 405, headers });
  if (request.method === 'POST' && Number(request.headers.get('Content-Length') ?? 0) > 16 * 1024)
    return new Response(null, { status: 413, headers });
  const body = request.method === 'POST' ? await readBody(request, 16 * 1024) : '';
  if (body === null) return new Response(null, { status: 413, headers });
  const response = await env.COORDINATOR.get(env.COORDINATOR.idFromName('inbox-v1')).fetch(
    `https://coordinator/backup${action}${url.search}`,
    {
      method: request.method,
      headers: { 'Content-Type': 'application/json' },
      body: request.method === 'POST' ? body : null,
    },
  );
  const result = new Response(response.body, response);
  for (const [name, value] of Object.entries(headers)) result.headers.set(name, value);
  return result;
}

/** The backup API's paths, before the owner's login: a refusal is its own envelope, `{error: {code, message}}`. */
export async function answerBackup({ request, env, url }: RouteContext<Env>): Promise<Routed | undefined> {
  if (!url.pathname.startsWith(`${BACKUP_PREFIX}/`)) return undefined;
  try {
    // Maintenance stops every change but the one that settles a writer it is waiting for.
    const change = !['GET', 'HEAD'].includes(request.method) && url.pathname !== `${BACKUP_PREFIX}/reconcile-writer`;
    if (change && env.MAINTENANCE_MODE === 'true') throw new HttpError(503, 'maintenance', '维护中，请稍后重试');
    return { response: await handleBackupAPI(request, env) };
  } catch (error) {
    // Provider errors can include SQL, keys or URLs: they are neither answered nor logged.
    const { status, code, message } =
      error instanceof HttpError ? error : new HttpError(503, 'service_unavailable', '服务暂不可用，请稍后重试');
    return { response: json({ error: { code, message } }, status) };
  }
}

export interface BackupReceipt {
  backup_id: string;
  manifest_sha256: string;
  remote_locator: string;
  verified_at: string;
}
/** The bytes of an even-length hex string (callers check it first). */
function hexBytes(hex: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array((hex.match(/../g) ?? []).map((pair) => parseInt(pair, 16)));
}
export async function verifyBackupReceipt(env: Env, receipt: BackupReceipt, mac: string): Promise<boolean> {
  const secret = env.BACKUP_RECEIPT_KEY ?? '';
  if (!/^[0-9a-f]{64}$/i.test(secret) || !/^[0-9a-f]{64}$/i.test(mac)) return false;
  const key = await crypto.subtle.importKey('raw', hexBytes(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'verify',
  ]);
  const signature = hexBytes(mac);
  return crypto.subtle.verify('HMAC', key, signature, new TextEncoder().encode(canonicalJSON(receipt)));
}
