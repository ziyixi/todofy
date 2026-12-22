/**
 * Stage 0 of the noise pipeline, the health gate (../../docs/design.md §5): whether an answer is the page at all. A
 * check that fails here is FAILED with one of these codes, never "no change": three in a row make the watch BROKEN
 * (its line goes to the daily digest, never an urgent alert), fourteen days of them pause it.
 *
 * Pure functions over the answer's status, headers and bytes; the codes are watch.ui.v1.FailureReason's names.
 */
import { MIN_TEXT_CHARS, MOJIBAKE_MIN_COUNT, MOJIBAKE_RATIO } from './limits.ts';
import type { SourceConfig } from './config.ts';

export type FailureCode =
  | 'HTTP_ERROR'
  | 'CHALLENGE_PAGE'
  | 'WRONG_CONTENT_TYPE'
  | 'SELECTOR_MISS'
  | 'TOO_SHORT'
  | 'MOJIBAKE'
  | 'JS_QUOTA_EXHAUSTED'
  | 'ROBOTS_DISALLOWED'
  | 'RATE_LIMITED'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'TOO_LARGE'
  | 'REDIRECT_REFUSED'
  | 'PARSE_ERROR'
  | 'VALUE_MISSING'
  | 'BROWSER_UNAVAILABLE'
  | 'INTERNAL_ERROR'
  | 'EVIDENCE_UNAVAILABLE'
  | 'BLOCK_LOST';

/**
 * Text that only bot challenges and block pages carry, whatever their status (Cloudflare, PerimeterX, DataDome). The
 * Worker never tries to pass one: the check fails as CHALLENGE_PAGE and the UI says "blocked".
 */
const CHALLENGE_MARKERS = [
  /<title>\s{0,99}just a moment\.\.\.\s{0,99}<\/title>/i,
  /\/cdn-cgi\/challenge-platform\/[^"'<>\s]{0,99}\/orchestrate\//i,
  /\bcf-chl-/i,
  /attention required!\s{0,9}\|\s{0,9}cloudflare/i,
  /\bpx-captcha\b/i,
  /captcha-delivery\.com/i,
];
/**
 * Marks of the same products (and of Akamai, Imperva, AWS WAF, a plain captcha) that ordinary pages carry too: a
 * detection script, a title that says "captcha". They tell a challenge only on an error answer, or on a page with
 * hardly any text of its own.
 */
const PRODUCT_MARKERS = [
  /\/cdn-cgi\/challenge-platform\//i,
  /_incapsula_resource/i,
  /\bak_bmsc\b|\bbm-verify\b/i,
  /aws-waf-token|awswaf/i,
  /<title>[^<]{0,40}(?:captcha|access denied|are you a robot|人机验证|安全验证)[^<]{0,40}<\/title>/i,
];
/** A challenge page's own words ("Checking your browser…", a request ID) stay under this many characters. */
const CHALLENGE_TEXT_MAX = 300;
/** Elements whose content is not text the page shows. */
const UNSHOWN = ['script', 'style', 'noscript', 'title', 'template'];

/** Whether an HTML text shows fewer than `max` characters. Reads it once from start to end. */
function showsLessThan(text: string, max: number): boolean {
  const html = text.toLowerCase();
  let shown = 0;
  let at = 0;
  while (at < html.length && shown < max) {
    const open = html.indexOf('<', at);
    shown += html
      .slice(at, open < 0 ? html.length : open)
      .replace(/\s+/g, ' ')
      .trim().length;
    if (open < 0) break;
    const name = UNSHOWN.find((tag) => html.startsWith(tag, open + 1));
    const close = html.startsWith('<!--', open)
      ? html.indexOf('--', open + 4)
      : name === undefined
        ? open
        : html.indexOf(`</${name}`, open);
    const end = close < 0 ? -1 : html.indexOf('>', close);
    if (end < 0) break;
    at = end + 1;
  }
  return shown < max;
}

/** Whether an answer is a bot challenge or block page. Its markers are read in the first 16 KiB (such pages are small). */
export function isChallenge(status: number, headers: Headers, body: Uint8Array): boolean {
  if ((headers.get('cf-mitigated') ?? '').toLowerCase() === 'challenge') return true;
  const answered = status >= 200 && status < 300;
  if (body.byteLength > 256 * 1024 && answered) return false;
  // UTF-8 without failing: the ASCII markers read the same in any ASCII-compatible charset, the Chinese ones in UTF-8.
  const decoder = new TextDecoder('utf-8');
  const head = decoder.decode(body.subarray(0, 16 * 1024));
  if (CHALLENGE_MARKERS.some((marker) => marker.test(head))) return true;
  if (!PRODUCT_MARKERS.some((marker) => marker.test(head))) return false;
  return !answered || showsLessThan(decoder.decode(body), CHALLENGE_TEXT_MAX);
}

/** The media types each source reads. A feed may come as XML of any label, a JSON Feed as JSON. */
export function contentTypeFits(source: SourceConfig, mediaType: string, markdownAllowed: boolean): boolean {
  const type = mediaType === '' ? 'application/octet-stream' : mediaType;
  const html = type === 'text/html' || type === 'application/xhtml+xml';
  switch (source.kind) {
    case 'html':
      return html || (markdownAllowed && type === 'text/markdown');
    case 'embedded':
      return html;
    case 'feed':
      return (
        /(?:^|\/|\+)(?:xml|json)$/.test(type) ||
        type === 'application/rss+xml' ||
        type === 'application/atom+xml' ||
        type === 'text/plain'
      );
    case 'json':
      return /(?:^|\/|\+)json$/.test(type) || type === 'text/plain' || type === 'text/javascript';
  }
}

/** Whether decoded text is mojibake: at least MOJIBAKE_MIN_COUNT U+FFFD and more than MOJIBAKE_RATIO of it. */
export function isMojibake(text: string): boolean {
  let bad = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 0xfffd) bad += 1;
  return bad >= MOJIBAKE_MIN_COUNT && bad / Math.max(1, text.length) > MOJIBAKE_RATIO;
}

/** Whether a page's extracted lines are too short to be the page (an empty app shell, an error stub). */
export function isTooShort(lines: readonly string[]): boolean {
  let chars = 0;
  for (const line of lines) {
    chars += line.trim().length;
    if (chars >= MIN_TEXT_CHARS) return false;
  }
  return true;
}

/** The failure of a final HTTP status, or null for 2xx and 304. */
export function statusFailure(status: number): FailureCode | null {
  if ((status >= 200 && status < 300) || status === 304) return null;
  if (status === 429 || status === 503) return 'RATE_LIMITED';
  return 'HTTP_ERROR';
}
