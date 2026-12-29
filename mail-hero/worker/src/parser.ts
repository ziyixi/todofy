import PostalMime, { type Attachment as MimeAttachment, type Email } from 'postal-mime';
import { parseFragment } from 'parse5';
import type { Env } from './types.ts';
import { MAX_RAW_BYTES } from './ingest.ts';
import {
  ATTACHMENT_BYTES,
  ATTACHMENT_METADATA_LIMIT,
  CONTENT_POLICY_VERSION,
  HTML_BYTES,
  MESSAGE_ATTACHMENT_BYTES,
  UI_TEXT_BYTES,
  truncateUTF8,
} from './content-policy.ts';

export interface Address {
  address: string;
  name: string;
}
export interface Attachment {
  part_id: string;
  filename: string;
  content_type: string;
  size: number;
  r2_key?: string;
  storage_status?: 'stored' | 'omitted';
  omitted_reason?: 'size_limit' | 'message_size_limit' | 'inline_image' | 'capacity';
}
export interface ParsedMail {
  subject: string;
  text: string;
  html: string;
  from: Address[];
  to: Address[];
  cc: Address[];
  reply_to: Address[];
  sent_at: string | null;
  rfc_message_id: string | null;
  headers: { key: string; value: string }[];
  attachments: Attachment[];
  needs_review: boolean;
  warnings: string[];
  text_truncated?: boolean;
  original_text_bytes?: number;
  html_omitted?: boolean;
  attachments_omitted_count?: number;
  content_policy_version?: string;
}
const utf8 = new TextEncoder();
const MAX_HEADERS = 256 * 1024;
export class ParseError extends Error {}

interface HTMLNode {
  nodeName: string;
  value?: string;
  attrs?: { name: string; value: string }[];
  childNodes?: HTMLNode[];
}
const allowed = new Set([
  'p',
  'br',
  'div',
  'span',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'blockquote',
  'pre',
  'code',
  'ul',
  'ol',
  'li',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'hr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'a',
]);
const hidden = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'option',
  'svg',
  'math',
  'template',
  'img',
  'video',
  'audio',
  'source',
  'link',
  'meta',
  'base',
]);
const blocks = new Set(['p', 'div', 'blockquote', 'pre', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'br', 'hr']);
const ENTITIES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
const escapeHTML = (value: string) => value.replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);
export function safeHTML(source: string): { html: string; text: string } {
  const tree = parseFragment(source) as HTMLNode;
  let count = 0;
  function visit(node: HTMLNode, depth: number): { html: string; text: string } {
    if (++count > 100_000 || depth > 100) throw new ParseError('html_limit');
    if (node.nodeName === '#text') return { html: escapeHTML(node.value ?? ''), text: node.value ?? '' };
    if (hidden.has(node.nodeName)) return { html: '', text: '' };
    const children = (node.childNodes ?? []).map((child) => visit(child, depth + 1));
    const inner = children.map((child) => child.html).join('');
    const text = children.map((child) => child.text).join('') + (blocks.has(node.nodeName) ? '\n' : '');
    if (!allowed.has(node.nodeName)) return { html: inner, text };
    let attrs = '';
    if (node.nodeName === 'a') {
      const href = node.attrs?.find((attr) => attr.name === 'href')?.value;
      if (href) {
        try {
          const url = new URL(href);
          if (['http:', 'https:', 'mailto:'].includes(url.protocol))
            attrs = ` href="${escapeHTML(url.href)}" target="_blank" rel="noopener noreferrer"`;
        } catch {
          /* Invalid/relative destinations are inert text. */
        }
      }
    }
    return {
      html: `<${node.nodeName}${attrs}>${inner}${['br', 'hr'].includes(node.nodeName) ? '' : `</${node.nodeName}>`}`,
      text,
    };
  }
  return visit(tree, 0);
}

/** The boundary a part's (unfolded) header declares; null when the part is not multipart. */
function boundaryOf(header: string): string | null {
  const type = /^content-type:\s*([^\r\n]*)/im.exec(header)?.[1] ?? '';
  if (!/^multipart\//i.test(type)) return null;
  const match = /(?:^|;)\s*boundary\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))/i.exec(type);
  const boundary = match?.[1]?.replace(/\\(.)/g, '$1') ?? match?.[2] ?? '';
  if (!boundary || boundary.length > 200) throw new ParseError('mime_boundary_invalid');
  return boundary;
}

/** Inspect the MIME boundaries before decoding attachments. Every header and
 * part is bounded; boundaries are ASCII and inspected without copying bodies. */
function inspectMIME(bytes: Uint8Array): void {
  let parts = 0;
  function lineEnd(at: number, end: number): number {
    let i = at;
    while (i < end && bytes[i] !== 10) i++;
    return i < end ? i + 1 : end;
  }
  /** Where a part's body starts: after the blank line that ends its header (its end when there is none). */
  function bodyStart(start: number, end: number): number {
    let body = start;
    while (body < end) {
      const next = lineEnd(body, end);
      if (next - start > MAX_HEADERS) throw new ParseError('mime_header_limit');
      const length = next - body;
      const blank = length === 1 || (length === 2 && bytes[body] === 13);
      body = next;
      if (blank) break;
    }
    return body;
  }
  /** The line from `pos` to `next` as a delimiter line: `open` (a part follows), `closing`, or null for neither. */
  function delimiterLine(pos: number, next: number, delimiter: Uint8Array): 'open' | 'closing' | null {
    let same = next - pos >= delimiter.length;
    for (let i = 0; same && i < delimiter.length; i++) if (bytes[pos + i] !== delimiter[i]) same = false;
    const suffix = bytes[pos + delimiter.length];
    const closing = suffix === 45 && bytes[pos + delimiter.length + 1] === 45;
    const ends = closing || suffix === 13 || suffix === 10 || suffix === 32 || suffix === 9 || suffix === undefined;
    if (!same || !ends) return null;
    return closing ? 'closing' : 'open';
  }
  function walk(start: number, end: number, depth: number): void {
    if (++parts > 200 || depth > 20) throw new ParseError('mime_structure_limit');
    const body = bodyStart(start, end);
    const header = new TextDecoder('utf-8').decode(bytes.subarray(start, body)).replace(/\r?\n[ \t]+/g, ' ');
    const boundary = boundaryOf(header);
    if (boundary === null) return;
    const delimiter = utf8.encode(`--${boundary}`);
    let partStart: number | null = null;
    for (let pos = body; pos < end;) {
      const next = lineEnd(pos, end);
      const line = delimiterLine(pos, next, delimiter);
      if (line !== null) {
        if (partStart !== null) walk(partStart, pos, depth + 1);
        if (line === 'closing') return;
        partStart = next;
      }
      pos = next;
    }
    if (partStart !== null) throw new ParseError('mime_boundary_unclosed');
  }
  walk(0, bytes.length, 0);
}
/** A name and one plain bracketed address. */
const NAME_ADDRESS = /^([^<>]*)<([^\s<>@"]+@[^\s<>@"]+)>$/;
/** From 4.2.2 on, postal-mime names no address when the name holds an unquoted `@` (`a@x.org via Docs <d@y.org>`): it
 * leaves the address empty and the whole text as the name. The bracketed address is the sender, as RFC 5322 and mail
 * programs read it, so it is taken from there; any text less plain than that keeps its empty address. */
function mailbox(address: string, name: string): Address {
  const [, words, bracketed] = (!address && NAME_ADDRESS.exec(name.trim())) || [];
  return bracketed ? { address: bracketed, name: words?.trim() ?? '' } : { address, name };
}
function addresses(items: unknown): Address[] {
  const result: Address[] = [];
  const list: readonly unknown[] = Array.isArray(items) ? items : items ? [items] : [];
  for (const item of list) {
    if (item && typeof item === 'object') {
      if ('group' in item) result.push(...addresses(item.group));
      else if ('address' in item && typeof item.address === 'string') {
        const name = 'name' in item ? item.name : undefined;
        result.push(mailbox(item.address, typeof name === 'string' ? name : ''));
      }
    }
  }
  return result;
}
/** The sanitized HTML and its text; html empty and `omitted` when the source, or its escaped output, is over the budget
 * or past the parser's limits. */
function renderHTML(source: string): { safe: { html: string; text: string }; omitted: boolean } {
  if (utf8.encode(source).length > HTML_BYTES) return { safe: { html: '', text: '' }, omitted: true };
  try {
    const safe = safeHTML(source);
    // Escaping can expand the output even when the original was small.
    if (utf8.encode(safe.html).length > HTML_BYTES) return { safe: { html: '', text: safe.text }, omitted: true };
    return { safe, omitted: false };
  } catch (error) {
    if (!(error instanceof ParseError)) throw error;
    return { safe: { html: '', text: '' }, omitted: true };
  }
}

function contentBytes(content: MimeAttachment['content']): Uint8Array {
  if (typeof content === 'string') return utf8.encode(content);
  return content instanceof Uint8Array ? content : new Uint8Array(content);
}

/** Attachment `index`'s file name: its last path segment, control characters replaced, at most 120 code points. */
function attachmentName(filename: string | null, index: number): string {
  const name = (filename || `attachment-${index + 1}`).replace(/\\/g, '/').split('/').at(-1) ?? '';
  // eslint-disable-next-line no-control-regex -- the control characters are what a stored file name must not carry
  return Array.from(name.replace(/[\u0000-\u001f\u007f]/g, '_'))
    .slice(0, 120)
    .join('');
}

/** One attachment within the metadata limit, and what its copy may use. */
interface AttachmentInput {
  readonly env: Env;
  readonly key: string;
  readonly index: number;
  readonly attachment: MimeAttachment;
  readonly content: Uint8Array;
  /** The bytes of this message's attachment copies so far. */
  readonly storedBytes: number;
  /** False when capacity allows no attachment copies at all. */
  readonly storeCopies: boolean;
}

/** Why the attachment's copy is not stored, or undefined when it is. */
function omittedReason(input: AttachmentInput, contentType: string): Attachment['omitted_reason'] {
  const { attachment, content } = input;
  const inlineImage =
    /^image\//i.test(contentType) && (attachment.disposition === 'inline' || attachment.related === true);
  if (inlineImage) return 'inline_image';
  if (content.byteLength > ATTACHMENT_BYTES) return 'size_limit';
  if (!input.storeCopies) return 'capacity';
  if (input.storedBytes + content.byteLength > MESSAGE_ATTACHMENT_BYTES) return 'message_size_limit';
  return undefined;
}

/** The attachment's metadata, with its copy written to R2 unless a policy or a budget omits it. */
async function attachmentItem(input: AttachmentInput): Promise<Attachment> {
  const { attachment, content, index, key } = input;
  const item: Attachment = {
    part_id: `1.${index + 1}`,
    filename: attachmentName(attachment.filename, index),
    content_type: attachment.mimeType || 'application/octet-stream',
    size: content.byteLength,
  };
  const reason = omittedReason(input, item.content_type);
  if (reason) {
    item.storage_status = 'omitted';
    item.omitted_reason = reason;
  } else {
    await input.env.MAIL_STORE.put(key, content, { httpMetadata: { contentType: 'application/octet-stream' } });
    item.storage_status = 'stored';
    item.r2_key = key;
  }
  return item;
}

/** PostalMime's parse with Mail Hero's limits; any failure is mime_parse_failed. */
async function mimeParse(raw: ArrayBuffer): Promise<Email> {
  try {
    return await PostalMime.parse(raw, {
      maxNestingDepth: 20,
      maxHeadersSize: MAX_HEADERS,
      forceRfc822Attachments: true,
      maxRfc822NestingDepth: 1,
      attachmentEncoding: 'arraybuffer',
    });
  } catch {
    throw new ParseError('mime_parse_failed');
  }
}

/** Adds the message's attachments to `mail` (metadata, copies within budget); answers the bytes copied. */
async function addAttachments(
  mail: ParsedMail,
  parsed: { attachments: MimeAttachment[] },
  context: { env: Env; prefix: string; storeCopies: boolean; decoded: number },
): Promise<number> {
  let decoded = context.decoded,
    storedBytes = 0,
    omittedCount = 0;
  for (const [index, attachment] of parsed.attachments.entries()) {
    const content = contentBytes(attachment.content);
    decoded += content.byteLength;
    if (decoded > 50 * 1024 * 1024) throw new ParseError('decoded_limit');
    if (/^(message\/rfc822|application\/(?:vnd\.ms-tnef|ms-tnef|pkcs7-mime))$/i.test(attachment.mimeType)) {
      mail.warnings.push('attached_or_opaque_message');
      mail.needs_review = true;
    }
    if (index >= ATTACHMENT_METADATA_LIMIT) {
      omittedCount++;
      continue;
    }
    const key = `${context.prefix}/attachment-${index + 1}`;
    const item = await attachmentItem({
      env: context.env,
      key,
      index,
      attachment,
      content,
      storedBytes,
      storeCopies: context.storeCopies,
    });
    if (item.storage_status === 'stored') storedBytes += content.byteLength;
    else mail.warnings.push('attachment_copies_omitted');
    mail.attachments.push(item);
  }
  mail.attachments_omitted_count = omittedCount;
  return storedBytes;
}

/** The message's fields before its attachments: its headers, the selected text and the sanitized HTML. */
function mailFields(
  parsed: Email,
  body: ReturnType<typeof truncateUTF8>,
  html: string,
  htmlOmitted: boolean,
): ParsedMail {
  return {
    subject: parsed.subject ?? '',
    text: body.text,
    html,
    from: addresses(parsed.from),
    to: addresses(parsed.to),
    cc: addresses(parsed.cc),
    reply_to: addresses(parsed.replyTo),
    sent_at: parsed.date && Number.isFinite(Date.parse(parsed.date)) ? new Date(parsed.date).toISOString() : null,
    rfc_message_id: parsed.messageId?.replace(/^<|>$/g, '') ?? null,
    headers: parsed.headers.map((h) => ({ key: h.key, value: h.value })),
    attachments: [],
    needs_review: false,
    warnings: [],
    text_truncated: body.truncated,
    original_text_bytes: body.original_bytes,
    html_omitted: htmlOmitted,
    attachments_omitted_count: 0,
    content_policy_version: CONTENT_POLICY_VERSION,
  };
}

export async function parseMail(
  raw: ArrayBuffer,
  env: Env,
  prefix: string,
  options: { storeAttachmentCopies?: boolean } = {},
): Promise<{ mail: ParsedMail; bytes: number }> {
  if (raw.byteLength < 1 || raw.byteLength > MAX_RAW_BYTES) throw new ParseError('raw_limit');
  inspectMIME(new Uint8Array(raw));
  const parsed = await mimeParse(raw);
  const sourceHTML = parsed.html ?? '';
  const { safe, omitted: htmlOmitted } = renderHTML(sourceHTML);
  const selectedText = parsed.text?.trim() || safe.text.trim();
  const body = truncateUTF8(selectedText, UI_TEXT_BYTES);
  const decoded = utf8.encode(parsed.text ?? '').length + utf8.encode(sourceHTML).length;
  if (decoded > 50 * 1024 * 1024) throw new ParseError('decoded_limit');
  if (parsed.attachments.length > 200) throw new ParseError('attachment_limit');
  const mail = mailFields(parsed, body, safe.html, htmlOmitted);
  if (body.truncated) mail.warnings.push('text_truncated');
  if (htmlOmitted) mail.warnings.push('html_omitted');
  if (utf8.encode(mail.subject).length > MAX_HEADERS) throw new ParseError('subject_limit');
  const storedBytes = await addAttachments(mail, parsed, {
    env,
    prefix,
    storeCopies: options.storeAttachmentCopies !== false,
    decoded,
  });
  if (mail.attachments_omitted_count) mail.warnings.push('attachment_metadata_limit');
  if (!mail.text && (!mail.subject.trim() || sourceHTML.trim())) {
    mail.warnings.push('no_readable_body');
    mail.needs_review = true;
  }
  mail.warnings = [...new Set(mail.warnings)];
  return { mail, bytes: storedBytes };
}
