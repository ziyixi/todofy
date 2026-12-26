import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, CSRF_HEADER } from '../src/index.ts';
import { sendParts, sha256Hex } from '../src/parts.ts';

const file = new Blob([Uint8Array.from({ length: 10 }, (_, k) => k)]);
const upload = { path: '/upload/a-file', file, partSize: 4, there: [], pauseMs: 0 };

let fetch: ReturnType<typeof vi.fn<(address: string, init: RequestInit) => Promise<Response>>>;

beforeEach(() => {
  fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
  vi.stubGlobal('fetch', fetch);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('sendParts', () => {
  it('sends each part with its digest and says how far it is', async () => {
    const shares: number[] = [];
    await sendParts({ ...upload, onShare: (share) => shares.push(share) });
    expect(fetch.mock.calls.map(([address]) => address)).toEqual([
      '/upload/a-file/0',
      '/upload/a-file/1',
      '/upload/a-file/2',
    ]);
    const [, last] = fetch.mock.calls[2] ?? [];
    expect((last?.body as Blob).size).toBe(2);
    expect(last).toMatchObject({
      method: 'PUT',
      redirect: 'error',
      headers: { 'x-part-sha256': await sha256Hex(file.slice(8)), [CSRF_HEADER]: '1' },
    });
    expect(shares).toEqual([0, 1 / 3, 2 / 3, 1]);
  });

  it('leaves out the parts that are there', async () => {
    const shares: number[] = [];
    await sendParts({ ...upload, there: [0, 2], onShare: (share) => shares.push(share) });
    expect(fetch.mock.calls.map(([address]) => address)).toEqual(['/upload/a-file/1']);
    expect(shares).toEqual([2 / 3, 1]);
  });

  it('sends a part again after a failure in passing, three times at most', async () => {
    fetch
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    await sendParts(upload);
    expect(fetch).toHaveBeenCalledTimes(5);
    fetch.mockClear();
    fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(sendParts(upload)).rejects.toMatchObject({ reason: 'NETWORK_ERROR', transient: true });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('gives a repeated part a fresh deadline after the first attempt times out', async () => {
    const expired = AbortSignal.abort();
    const next = new AbortController().signal;
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(expired).mockReturnValue(next);
    fetch.mockImplementation((_url, init) =>
      init.signal?.aborted
        ? Promise.reject(new Error('expired'))
        : Promise.resolve(new Response(null, { status: 204 })),
    );
    await sendParts({ ...upload, there: [1, 2] });
    expect(timeout.mock.calls).toEqual([[360_000], [360_000]]);
    expect(fetch.mock.calls.map(([url, init]) => [url, init.signal])).toEqual([
      ['/upload/a-file/0', expired],
      ['/upload/a-file/0', next],
    ]);
  });

  it('gives up at once on a part the server refuses', async () => {
    fetch.mockResolvedValue(new Response(null, { status: 400 }));
    await expect(sendParts(upload)).rejects.toBeInstanceOf(ApiError);
    expect(fetch).toHaveBeenCalledOnce();
  });
});

it('writes a digest as the server reads it', async () => {
  expect(await sha256Hex(new Blob([]))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});
