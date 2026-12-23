/**
 * What a web address says of the book behind it (../../docs/design.md "The way of a book"): where its file is, which book
 * it is, and what it is called until its file is read. One rule for the page and for every other caller.
 */
import { sha256Hex } from '@ziyixi/backup-kit';
import { publicUrl, type UrlPolicy } from '@ziyixi/worker-kit/public-url';
import { OWN_SUFFIXES } from './deployment.ts';
import { ADDRESS_MAX, TITLE_MAX } from './limits.ts';

/** Which addresses the shelf asks, the ones a site sends it on to included. */
export const RULE: UrlPolicy = { allowHttp: true, own: OWN_SUFFIXES, max: ADDRESS_MAX };

/** Sites whose page about a file, or that shows it, has an address of its own: the file's. */
const FILES: readonly (readonly [host: RegExp, change: (url: URL) => void])[] = [
  [/^(?:www\.|export\.)?arxiv\.org$/, (url) => (url.pathname = url.pathname.replace(/^\/(?:abs|html)\//, '/pdf/'))],
  [/^github\.com$/, (url) => (url.pathname = url.pathname.replace(/^(\/[^/]+\/[^/]+)\/blob\//, '$1/raw/'))],
  [
    /^www\.dropbox\.com$/,
    (url) => {
      url.searchParams.set('dl', '1');
    },
  ],
];

/** The address of the file behind what somebody gave, as the shelf keeps it; null for one it does not ask. */
export function addressOf(given: string): string | null {
  const words = given.trim();
  const url = publicUrl(/^[a-z][a-z0-9+.-]*:/i.test(words) ? words : `https://${words}`, RULE);
  if (url === null) return null;
  for (const [host, change] of FILES) if (host.test(url.hostname)) change(url);
  return url.href.length > ADDRESS_MAX ? null : url.href;
}

/** The ID of the book at an address: the same address is the same book. */
export async function bookAt(address: string): Promise<string> {
  return `b-${(await sha256Hex(new TextEncoder().encode(address))).slice(0, 20)}`;
}

/** The last word of an address as a title. */
export function titleIn(address: string): string {
  const { hostname, pathname } = new URL(address);
  let last = pathname.split('/').findLast((part) => part !== '') ?? hostname;
  try {
    last = decodeURIComponent(last);
  } catch {
    // Not an encoded word: as it is.
  }
  const title = last
    .replace(/\.pdf$/i, '')
    .replaceAll('_', ' ')
    .trim();
  return (title === '' ? hostname : title).slice(0, TITLE_MAX);
}
