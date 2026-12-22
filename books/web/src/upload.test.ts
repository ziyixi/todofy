import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './api.ts';
import { refusal, serve, type Asked } from './test/server.ts';
import { titleOf, upload } from './upload.ts';

const file = new File(['%PDF-1.7 0123456789'], 'A_small book.PDF', { type: 'application/pdf' });

/** The service's side of an upload in parts of eight bytes, with some of them there already. */
function shelfTaking(uploaded: number[], state = 'uploading'): Record<string, (asked: Asked) => Response> {
  let book: Record<string, unknown> = {};
  const answer = (): Response => Response.json(book);
  const answers: Record<string, (asked: Asked) => Response> = {};
  const name = 'books/b-1f';
  answers['CREATE'] = ({ body }) => {
    book = { ...(body as object), name, state, part_size_bytes: 8, uploaded_parts: uploaded };
    return answer();
  };
  for (const part of [0, 1, 2]) answers[`PUT /upload/b-1f/${String(part)}`] = () => new Response(null, { status: 204 });
  answers[`POST /api/v1/${name}:finishUpload`] = () => {
    book = { ...book, state: 'waiting' };
    return answer();
  };
  return answers;
}

/** The address of the new book carries the id the page made for it. */
function withId(answers: Record<string, (asked: Asked) => Response>): Record<string, (asked: Asked) => Response> {
  return new Proxy(answers, {
    get: (all, key: string) => all[key.startsWith('POST /api/v1/books?book_id=b-') ? 'CREATE' : key],
  });
}

beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout'] }));
afterEach(() => vi.useRealTimers());

describe('adding a file', () => {
  it('sends only the parts that are missing, each with its fingerprint', async () => {
    const asked = serve(withId(shelfTaking([1])));
    const shares: number[] = [];
    const book = await upload(file, (_, share) => shares.push(Math.round(share * 100)));
    expect(book.name).toBe('books/b-1f');
    expect(asked[0]?.body).toMatchObject({ title: 'A small book', size_bytes: 19 });
    expect(asked[0]?.what).toMatch(/book_id=b-[0-9a-f]{20}$/);
    const parts = asked.filter(({ what }) => what.startsWith('PUT'));
    expect(parts.map(({ what }) => what.at(-1))).toEqual(['0', '2']);
    expect(parts[0]?.headers.get('x-part-sha256')).toMatch(/^[0-9a-f]{64}$/);
    expect(parts[0]?.headers.get('x-csrf-token')).toBe('1');
    expect(shares).toEqual([33, 67, 67, 100]);
    expect(asked.at(-1)?.what).toContain(':finishUpload');
  });

  it('gives the same file the same name every time', async () => {
    const asked = serve(withId(shelfTaking([], 'ready')));
    const told = vi.fn();
    await upload(file, told);
    await upload(new File([file], 'other.pdf'), told);
    expect(told).not.toHaveBeenCalled();
    expect(asked.map(({ what }) => what)).toEqual([asked[0]?.what, asked[0]?.what]);
  });

  it('tries a part again when the network drops it, and gives up on a refusal', async () => {
    const answers = shelfTaking([0, 1]);
    let tries = 0;
    answers['PUT /upload/b-1f/2'] = () =>
      ++tries < 3 ? refusal(503, 'UNAVAILABLE') : new Response(null, { status: 204 });
    serve(withId(answers));
    const slow = upload(file, () => undefined);
    while (tries < 3) await vi.advanceTimersByTimeAsync(1000);
    await slow;
    answers['PUT /upload/b-1f/2'] = () => refusal(403, 'CSRF_FAILED');
    const asked = serve(withId(answers));
    await expect(upload(file, () => undefined)).rejects.toBeInstanceOf(ApiError);
    expect(asked).toHaveLength(2);
  });

  it("makes a title of a file's name", () => {
    expect(titleOf('one_two.pdf')).toBe('one two');
    expect(titleOf('.pdf')).toBe('没有名字的书');
  });
});
