/**
 * What the capture script reads from a page (../../docs/design.md §3.4), in the page's isolated world: where the
 * document is now (an SPA may have moved to another route since the capture was claimed), the title, the meta
 * description, `document.body.innerText` cut to 64 KiB of UTF-8 at a character boundary, and whether a visible password
 * or other sensitive field is on the page (then no text is read at all, and the service worker takes no screenshot).
 * A sensitive field is a visible input or textarea whose autocomplete asks for a card number, card code, one-time code
 * or new password, or that holds a word shaped like a pasted key or token (secretShaped). No HTML is read. The service
 * worker scrubs it all.
 */
import { cutUtf8, DOCUMENT_MAX_BYTES } from '../../shared/url.ts';

export interface PageText {
  /** The build of the script that read it: the service worker drops a result of another build. */
  readonly build: string;
  readonly documentId?: string;
  readonly visible?: boolean;
  /** The document's URL when it was read (location.href). */
  readonly url: string;
  readonly title: string;
  readonly description: string;
  readonly text: string;
  readonly textTruncated: boolean;
  /** A visible password field, or another sensitive field (the module comment): no text, no screenshot. */
  readonly hasPasswordField: boolean;
}

const visible = (field: Element): boolean =>
  typeof field.checkVisibility === 'function' ? field.checkVisibility() : field.getClientRects().length > 0;

/** Autocomplete tokens of fields whose page is treated like one with a password field. */
const SENSITIVE_AUTOCOMPLETE = ['cc-number', 'cc-csc', 'one-time-code', 'new-password'];
const SENSITIVE_SELECTOR = SENSITIVE_AUTOCOMPLETE.map((token) => `[autocomplete~="${token}" i]`).join(', ');

/**
 * A value shaped like a pasted key or token: 24 to 8192 characters without whitespace, a URL scheme or an e-mail
 * address's shape, letters and digits both, and at least 3.5 bits of Shannon entropy per character (random base64 or
 * hex, not a word, a date or an order number).
 */
export function secretShaped(raw: string): boolean {
  const value = raw.trim();
  if (value.length < 24 || value.length > 8192 || /\s/.test(value) || value.includes('://')) return false;
  if (/^[^@]+@[^@]+\.[^@]+$/.test(value)) return false;
  if (!/[A-Za-z]/.test(value) || !/[0-9]/.test(value)) return false;
  const counts = new Map<string, number>();
  for (const character of value) counts.set(character, (counts.get(character) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) bits -= (count / value.length) * Math.log2(count / value.length);
  return bits >= 3.5;
}

/** Whether a field's value (its first 64 Ki characters, word by word: a pasted PEM key has lines) holds a secret. */
const holdsSecret = (value: unknown): boolean =>
  typeof value === 'string' && value.slice(0, 65_536).split(/\s+/).some(secretShaped);

/** A visible field asking for a card, a one-time code or a new password, or holding a secret-shaped value. */
function hasSensitiveField(doc: Document): boolean {
  if (Array.from(doc.querySelectorAll(SENSITIVE_SELECTOR)).some(visible)) return true;
  return Array.from(doc.querySelectorAll('input, textarea')).some(
    (field) => holdsSecret((field as HTMLInputElement | HTMLTextAreaElement).value) && visible(field),
  );
}

export function readPage(doc: Document, build: string): PageText {
  const hasPasswordField =
    Array.from(doc.querySelectorAll('input[type="password" i]')).some(visible) || hasSensitiveField(doc);
  const description = doc.querySelector('meta[name="description" i]')?.getAttribute('content') ?? '';
  // A document without a body (an XML document, a frameset) has no text.
  const body = doc.querySelector('body');
  const text = hasPasswordField ? { text: '', truncated: false } : cutUtf8(body?.innerText ?? '', DOCUMENT_MAX_BYTES);
  const probe = globalThis.recallPageProbe;
  return {
    build,
    ...(probe === undefined
      ? {}
      : { documentId: probe.documentId, visible: probe.visible && doc.visibilityState === 'visible' }),
    url: doc.location.href,
    title: doc.title,
    description,
    text: text.text,
    textTruncated: text.truncated,
    hasPasswordField,
  };
}

/** Whether a value is a PageText (an executeScript result is whatever the page's world left). */
export function isPageText(value: unknown): value is PageText {
  if (typeof value !== 'object' || value === null) return false;
  const text = value as Record<string, unknown>;
  return (
    typeof text['build'] === 'string' &&
    typeof text['url'] === 'string' &&
    typeof text['title'] === 'string' &&
    typeof text['description'] === 'string' &&
    typeof text['text'] === 'string' &&
    typeof text['textTruncated'] === 'boolean' &&
    typeof text['hasPasswordField'] === 'boolean'
  );
}
