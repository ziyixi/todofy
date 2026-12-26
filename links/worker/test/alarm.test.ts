/** The fetch entry point arms the backup once per isolate, on an owner request only. */
import { expect, it, vi } from 'vitest';
import type { Env } from '../src/env.ts';
import worker from '../src/index.ts';

vi.mock('@ziyixi/tracing/worker', () => ({}));
vi.mock('../src/http.ts', () => ({ handleRequest: () => Promise.resolve(new Response(null)) }));
vi.mock('../src/links-api.ts', () => ({ LinksApi: vi.fn() }));
vi.mock('../src/ops.ts', () => ({ Ops: vi.fn() }));
vi.mock('../src/backup-object.ts', () => ({ LinksBackup: vi.fn() }));

it('never wakes the backup on a redirect, and retries a failed arm on the next owner request', async () => {
  const arm = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(undefined);
  const env = { BACKUP_ALARM: { idFromName: () => 'test', get: () => ({ arm }) } } as unknown as Env;
  const send = async (path: string) => {
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (task: Promise<unknown>) => pending.push(task) } as unknown as ExecutionContext;
    await worker.fetch(new Request('https://links.example.test' + path), env, ctx);
    await Promise.all(pending);
  };
  await send('/short');
  expect(arm).not.toHaveBeenCalled();
  await send('/_/');
  expect(arm).toHaveBeenCalledOnce();
  await send('/_/');
  await send('/_/');
  expect(arm).toHaveBeenCalledTimes(2);
});
