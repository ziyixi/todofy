import { afterEach, vi } from 'vitest';
import { api, ApiError } from './api';
import { generation, summary } from './test/fixtures';

afterEach(() => {
  vi.unstubAllGlobals();
});

test('generation sends one same-origin JSON request with a static custom header', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(generation));
  vi.stubGlobal('fetch', fetcher);
  const result = await api.generate({ model: 'claude-opus-5-5', input: 'Synthetic input' });
  expect(result.name).toBe(generation.name);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(JSON.parse(fetcher.mock.calls[0]?.[1]?.body as string)).toEqual({
    model: 'claude-opus-5-5',
    input: 'Synthetic input',
  });
  expect(fetcher).toHaveBeenCalledWith(
    '/api/model/v1/generations:generate',
    expect.objectContaining({
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-CSRF-Token': '1' },
    }),
  );
});

test('pagination keeps a fixed time window and uses descriptor-generated query parameters', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(() => Promise.resolve(Response.json({ requests: [summary] })));
  vi.stubGlobal('fetch', fetcher);
  const to = Date.parse('2026-10-26T10:00:00Z');
  const query = { from: to - 7 * 86_400_000, to, app: 'synthetic app', model: 'claude-opus-5-5', state: 'failed' };
  await api.listRequests(query);
  await api.listRequests(query, 'synthetic-next');
  const first = new URL(fetcher.mock.calls[0]?.[0] as string, 'https://example.test');
  const second = new URL(fetcher.mock.calls[1]?.[0] as string, 'https://example.test');
  expect(first.searchParams.get('page_size')).toBe('30');
  expect(second.searchParams.get('page_token')).toBe('synthetic-next');
  expect(second.searchParams.get('app')).toBe('synthetic app');
  expect(first.searchParams.get('from_time')).toBe(second.searchParams.get('from_time'));
  expect(first.searchParams.get('to_time')).toBe(second.searchParams.get('to_time'));
  expect(first.searchParams.get('from_time')).toBe('2026-10-19T10:00:00Z');
});

test('an Access redirect or network failure has an actionable error and is never retried', async () => {
  const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('Synthetic network failure'));
  vi.stubGlobal('fetch', fetcher);
  const outcome = await api.listModels().catch((error: unknown) => error);
  expect(outcome).toBeInstanceOf(ApiError);
  if (!(outcome instanceof ApiError)) throw new Error('Expected a typed API error');
  expect(outcome.message).toContain('无法连接 ModelRouter，或登录已过期');
  expect(outcome).toMatchObject({ reason: 'NETWORK_ERROR', status: 0 });
  expect(fetcher).toHaveBeenCalledOnce();
});

test('the kept usage is asked for in the days of a time zone, the overview in UTC', async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(() => Promise.resolve(Response.json({})));
  vi.stubGlobal('fetch', fetcher);
  await api.getUsage(28);
  await api.getUsage(90, 'America/Los_Angeles');
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    '/api/model/v1/usage?days=28',
    '/api/model/v1/usage?days=90&time_zone=America%2FLos_Angeles',
  ]);
});
