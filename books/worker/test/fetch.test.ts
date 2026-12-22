/** A book's file from a web address (src/fetch.ts), from invented sites. */
import { createHash } from 'node:crypto';
import { Book_Failure as Failure } from '@ziyixi/proto/books/ui/v1/library_pb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OWN_SUFFIXES } from '../src/deployment.ts';
import { addressOf, fetchFile, NotFetched } from '../src/fetch.ts';
import { FILE_MAX_BYTES, PART_BYTES } from '../src/limits.ts';
import type { PartRow } from '../src/store.ts';

const AT = 'https://papers.example.net/one.pdf';
const file = new Uint8Array(PART_BYTES + 100).fill(7);
file.set(new TextEncoder().encode('\n%PDF-1.7'));
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** The file in pieces that end nowhere near a part's end. */
function flowing(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let from = 0;
  return new ReadableStream({
    pull(controller) {
      if (from >= bytes.length) controller.close();
      else controller.enqueue(bytes.slice(from, (from += 5_000_001)));
    },
  });
}

/** Every address answers as `sites` says; what was asked. */
function web(sites: Readonly<Record<string, () => Response>>): string[] {
  const asked: string[] = [];
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    expect(init.redirect).toBe('manual');
    asked.push(url);
    return Promise.resolve(sites[url]?.() ?? new Response('no such page', { status: 404 }));
  });
  return asked;
}
const moved = (location: string) => () => new Response(null, { status: 302, headers: { location } });

/** Fetches AT; its parts, and what the site said its size was. `most` parts are waited for. */
async function taken(most = Infinity) {
  const parts: PartRow[] = [];
  const said: number[] = [];
  const size = await fetchFile(AT, {
    sized: (bytes) => said.push(bytes),
    keep: (part, body) => {
      expect(sha256(body)).toBe(part.sha256);
      parts.push(part);
      return Promise.resolve(parts.length < most);
    },
  });
  return { size, parts, said };
}
const failing = async () => {
  const error: unknown = await taken().catch((reason: unknown) => reason);
  return error instanceof NotFetched ? [error.failure, error.again] : error;
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('a file on the web', () => {
  it('comes in the parts an upload has, through redirects', async () => {
    const asked = web({
      [AT]: moved('/files/1'),
      'https://papers.example.net/files/1': moved('https://cdn.example.org/one'),
      'https://cdn.example.org/one': () =>
        new Response(flowing(file), { headers: { 'content-length': String(file.length) } }),
    });
    const { size, parts, said } = await taken();
    expect([size, said]).toEqual([file.length, [file.length]]);
    expect(parts).toEqual([
      { part: 0, bytes: PART_BYTES, sha256: sha256(file.subarray(0, PART_BYTES)) },
      { part: 1, bytes: 100, sha256: sha256(file.subarray(PART_BYTES)) },
    ]);
    expect(asked).toHaveLength(3);
  });

  it('is left alone once nobody waits for it', async () => {
    web({ [AT]: () => new Response(flowing(file)) });
    expect(await taken(1)).toMatchObject({ size: null, parts: [{ part: 0 }], said: [] });
  });

  it.each([
    ['is a page and no PDF', () => new Response('<!doctype html>'), [Failure.NOT_A_PDF, false]],
    ['is empty', () => new Response(''), [Failure.NOT_A_PDF, false]],
    ['is not there', () => new Response('', { status: 404 }), [Failure.NOT_FETCHED, false]],
    ['is on a site that is busy', () => new Response('', { status: 503 }), [Failure.NOT_FETCHED, true]],
    [
      'breaks off',
      () => new Response(flowing(file), { headers: { 'content-length': String(file.length + 1) } }),
      [Failure.NOT_FETCHED, true],
    ],
    [
      'says it is too large',
      () => new Response(flowing(file), { headers: { 'content-length': String(FILE_MAX_BYTES + 1) } }),
      [Failure.TOO_LARGE, false],
    ],
  ])('says why when it %s', async (_, answer, why) => {
    web({ [AT]: answer });
    expect(await failing()).toEqual(why);
  });

  it('is not followed to one of the owner’s own names, to a machine’s number, or in a circle', async () => {
    for (const to of [`https://home.${OWN_SUFFIXES[0] ?? ''}/`, 'http://10.0.0.1/a.pdf', AT]) {
      const asked = web({ [AT]: moved(to) });
      expect(await failing(), to).toEqual([Failure.NOT_FETCHED, false]);
      expect(new Set(asked)).toEqual(new Set([AT]));
    }
  });
});

it('keeps an address as a browser would write it', () => {
  expect(addressOf('HTTP://Papers.example.net/a b.pdf')).toBeNull();
  expect(addressOf('HTTP://Papers.example.net/书.pdf#page=2')).toBe('http://papers.example.net/%E4%B9%A6.pdf');
  expect(addressOf(`https://books.${OWN_SUFFIXES[0] ?? ''}/originals/x`)).toBeNull();
});
