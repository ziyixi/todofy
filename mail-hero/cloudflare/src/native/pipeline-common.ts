/** What the Mail Hero pipeline modules share: the coordinator's job calls, bounded D1 reads, R2 deletes, time stamps
 * and the HttpError refusal. */
import type { Env, Job } from './types.ts';
import { HttpError } from './security.ts';

export type Row = Record<string, unknown>;
export const now = () => new Date().toISOString();
export const stamp = (time: number) => new Date(time).toISOString();
export const utf8 = new TextEncoder();
export const DAY = 86400000;
/** How long a parse or a delivery claim holds its lease. */
export const CLAIM_MS = 5 * 60_000;
/** Refuses with an HttpError whose message is its code. */
export function error(status: number, code: string): never {
  throw new HttpError(status, code, code);
}
export async function first<T extends object = Row>(env: Env, query: string, ...args: unknown[]): Promise<T | null> {
  return env.DB.prepare(query)
    .bind(...args)
    .first<T>();
}
export async function all<T extends object = Row>(env: Env, query: string, ...args: unknown[]): Promise<T[]> {
  return (
    await env.DB.prepare(query)
      .bind(...args)
      .all<T>()
  ).results;
}
/** The row an aggregate query always returns. */
export async function one<T extends object = Row>(env: Env, query: string, ...args: unknown[]): Promise<T> {
  const row = await first<T>(env, query, ...args);
  if (!row) throw new TypeError('An aggregate query returned no row.');
  return row;
}

export async function reserveIngress(env: Env, key: string, size: number): Promise<void> {
  const response = await env.COORDINATOR.get(env.COORDINATOR.idFromName('inbox-v1')).fetch(
    'https://coordinator/reserve-ingest',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, size }) },
  );
  if (!response.ok) throw new Error(response.status === 429 ? 'daily_ingest_capacity' : 'scheduler_unavailable');
}
export async function enqueue(env: Env, job: Job): Promise<void> {
  const response = await env.COORDINATOR.get(env.COORDINATOR.idFromName('inbox-v1')).fetch(
    'https://coordinator/enqueue',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(job),
    },
  );
  if (!response.ok) throw new Error('scheduler_unavailable');
}
export async function wake(env: Env): Promise<void> {
  const response = await env.COORDINATOR.get(env.COORDINATOR.idFromName('inbox-v1')).fetch('https://coordinator/wake', {
    method: 'POST',
  });
  if (!response.ok) throw new Error('scheduler_unavailable');
}

export async function deleteKeys(env: Env, keys: string[]): Promise<void> {
  const unique = [...new Set(keys)];
  for (let i = 0; i < unique.length; i += 200) await env.MAIL_STORE.delete(unique.slice(i, i + 200));
}
export async function deletePrefix(env: Env, prefix: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await env.MAIL_STORE.list({ prefix, cursor, limit: 200 });
    if (page.objects.length) await env.MAIL_STORE.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}
