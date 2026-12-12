/** Bounded, unmasked reading evidence. It never changes the comparison Content or evaluates the owner's intent. */
import type { SourceConfig } from './config.ts';
import { FETCH_MAX_BYTES } from './limits.ts';
import { decodeBody, detectCharset, mediaType } from './extract/charset.ts';
import { decodeEntities } from './extract/entities.ts';
import { HEAD_CONTENT, SKIP, VOID } from './extract/html.ts';
import { extract, type Extraction } from './extract/index.ts';

export const CAPTURE_TEXT_MAX = 256 * 1024;
export const CAPTURE_SCREENSHOT_MAX = 1024 * 1024;
const LINKS_MAX = 100;
const METADATA_MAX = 32;
const DEPTH_MAX = 128;
const ELEMENTS_MAX = 50_000;
const encoder = new TextEncoder();

export interface CaptureDocument {
  readonly title: string;
  readonly finalUrl: string;
  readonly markdown: string;
  readonly links: readonly { readonly text: string; readonly url: string }[];
  readonly metadata: readonly { readonly name: string; readonly content: string }[];
  readonly truncated: boolean;
  readonly errors: readonly string[];
  readonly screenshot: {
    readonly bytes: Uint8Array;
    readonly width: number;
    readonly height: number;
    readonly mimeType: 'image/jpeg';
  } | null;
}

/** UTF-8 limits never leave a partial code point. */
export function captureText(
  text: string,
  maxBytes = CAPTURE_TEXT_MAX,
): { readonly text: string; readonly truncated: boolean } {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return { text: new TextDecoder().decode(bytes.subarray(0, end)), truncated: true };
}

export function emptyCapture(finalUrl: string): CaptureDocument {
  return { title: '', finalUrl, markdown: '', links: [], metadata: [], truncated: false, errors: [], screenshot: null };
}

function linkUrl(href: string, base: string): string | null {
  if (href.trim() === '' || href.length > 2048) return null;
  try {
    const url = new URL(decodeEntities(href), base);
    return (url.protocol === 'https:' || url.protocol === 'http:') &&
      url.username === '' &&
      url.password === '' &&
      url.href.length <= 2048
      ? url.href
      : null;
  } catch {
    return null;
  }
}

/** Markdown stays readable without executing or fetching embedded HTML, links or images. */
function markdownLinks(text: string, base: string): CaptureDocument['links'] {
  const links: { text: string; url: string }[] = [];
  let start = 0;
  for (
    let close = text.indexOf('](', start);
    close !== -1 && links.length < LINKS_MAX;
    close = text.indexOf('](', start)
  ) {
    start = close + 2;
    const target = text.slice(start, start + 2049);
    const end = target.indexOf(')');
    if (end === -1) continue;
    const label = text.slice(Math.max(0, close - 512), close);
    const open = label.lastIndexOf('[');
    if (open === -1) continue;
    const url = linkUrl(target.slice(0, end).split(/\s/, 1)[0] ?? '', base);
    if (url !== null) links.push({ text: label.slice(open + 1), url });
  }
  return links;
}

const BLOCK = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'div',
  'dl',
  'dt',
  'dd',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'header',
  'main',
  'nav',
  'p',
  'section',
  'summary',
  'table',
  'ul',
  'ol',
]);
interface Frame {
  readonly parent: Frame | null;
  readonly tag: string;
  readonly href: string | null;
  readonly skipped: boolean;
  readonly landmark: boolean;
  included: boolean;
  excluded: boolean;
  optIn: boolean;
  opened: boolean;
  closed: boolean;
  text: string;
  cells: number;
  rows: number;
}

/** The HTML source a capture follows: its include and exclude selectors and whether landmarks count. */
type HtmlCaptureSource = Extract<SourceConfig, { kind: 'html' }>;

/**
 * One capture pass, fed by HTMLRewriter's handlers: the open elements (`top`, and `current`: the frame of the element
 * whose start tag the handlers are on), the Markdown written so far and its size, the links, metadata and title.
 */
class CaptureWriter {
  readonly parts: string[] = [];
  readonly links: { text: string; url: string }[] = [];
  readonly metadata: { name: string; content: string }[] = [];
  readonly config: HtmlCaptureSource | null;
  readonly finalUrl: string;
  title = '';
  nodeText = '';
  top: Frame | null = null;
  current: Frame | null = null;
  depth = 0;
  elements = 0;
  size = 0;
  failed = false;
  truncated = false;
  matched: boolean;

  constructor(config: HtmlCaptureSource | null, finalUrl: string) {
    this.config = config;
    this.finalUrl = finalUrl;
    this.matched = config === null || config.include.length === 0;
  }

  append(text: string): void {
    if (!text || this.size >= CAPTURE_TEXT_MAX) {
      if (text) this.truncated = true;
      return;
    }
    const kept = captureText(text, CAPTURE_TEXT_MAX - this.size);
    this.parts.push(kept.text);
    this.size += encoder.encode(kept.text).length;
    this.truncated ||= kept.truncated;
  }

  ancestor(tag: string): Frame | null {
    for (let frame = this.top; frame !== null; frame = frame.parent) if (frame.tag === tag) return frame;
    return null;
  }

  counted(): boolean {
    const config = this.config;
    let included = config === null || config.include.length === 0;
    let landmark = false;
    let optIn = false;
    for (let frame = this.top; frame !== null; frame = frame.parent) {
      if (frame.skipped || frame.excluded) return false;
      included ||= frame.included;
      landmark ||= frame.landmark;
      optIn ||= frame.optIn;
    }
    return included && (config === null || config.keepLandmarks || !landmark || optIn);
  }

  open(frame: Frame): void {
    if (frame.opened) return;
    if (frame.parent !== null) this.open(frame.parent);
    frame.opened = true;
    if (/^h[1-6]$/.test(frame.tag)) this.append(`\n\n${'#'.repeat(Number(frame.tag[1]))} `);
    else if (frame.tag === 'li') this.append('\n- ');
    else if (frame.tag === 'tr') this.append('\n');
    else if (frame.tag === 'td' || frame.tag === 'th') this.append('| ');
    else if (frame.tag === 'pre') this.append('\n\n```\n');
    else if (frame.tag === 'a' && frame.href !== null) this.append('[');
    else if (BLOCK.has(frame.tag))
      this.append(this.ancestor('td') !== null || this.ancestor('th') !== null ? ' ' : '\n\n');
  }

  close(frame: Frame): void {
    if (frame.closed) return;
    frame.closed = true;
    if (frame.opened) {
      if (frame.tag === 'a' && frame.href !== null) {
        this.append(`](${frame.href})`);
        if (this.links.length < LINKS_MAX) this.links.push({ text: frame.text.trim(), url: frame.href });
        else this.truncated = true;
      } else if (frame.tag === 'td' || frame.tag === 'th') {
        this.append(' ');
        const row = this.ancestor('tr');
        if (row !== null) row.cells++;
      } else if (frame.tag === 'tr') {
        this.append('|\n');
        const table = this.ancestor('table');
        if (table !== null && table.rows++ === 0) this.append(`${'| --- '.repeat(Math.min(frame.cells, 100))}|\n`);
      } else if (frame.tag === 'pre') this.append('\n```\n\n');
      else if (BLOCK.has(frame.tag) || /^h[1-6]$/.test(frame.tag)) this.append('\n\n');
    }
    if (this.top === frame) {
      this.top = frame.parent;
      this.depth--;
    }
  }

  element(element: Element): void {
    this.current = null;
    if (++this.elements > ELEMENTS_MAX || this.depth >= DEPTH_MAX) {
      this.failed = true;
      throw new Error('capture_structure_limit');
    }
    const tag = element.tagName.toLowerCase();
    const top = this.top;
    if (top?.tag === 'head' && !HEAD_CONTENT.has(tag)) this.close(top);
    if (tag === 'meta') this.meta(element);
    if (VOID.has(tag)) {
      this.voidElement(tag, element);
      return;
    }
    const frame = this.frameOf(element, tag);
    try {
      element.onEndTag(() => {
        this.close(frame);
      });
    } catch {
      return;
    } // A self-closed foreign element has no matching end tag.
    this.top = frame;
    this.current = frame;
    this.depth++;
  }

  /** A <meta> element's name (or property) and content, while there is room. */
  meta(element: Element): void {
    const name = element.getAttribute('name') ?? element.getAttribute('property');
    const content = element.getAttribute('content');
    if (!name || !content) return;
    if (this.metadata.length >= METADATA_MAX) {
      this.truncated = true;
      return;
    }
    const kept = captureText(decodeEntities(content), 2048);
    this.metadata.push({ name: name.slice(0, 100), content: kept.text });
    this.truncated ||= kept.truncated || name.length > 100;
  }

  /** A void element where text counts: a line break for <br> and <hr>, an image link for <img>. */
  voidElement(tag: string, element: Element): void {
    if (!this.counted()) return;
    if (this.top !== null) this.open(this.top);
    if (tag === 'br' || tag === 'hr') this.append('\n');
    if (tag === 'img') {
      const url = linkUrl(element.getAttribute('src') ?? '', this.finalUrl);
      const alt = decodeEntities(element.getAttribute('alt') ?? '').slice(0, 512);
      if (url !== null) this.append(`![${alt}](${url})`);
    }
  }

  frameOf(element: Element, tag: string): Frame {
    const role = element.getAttribute('role');
    return {
      parent: this.top,
      tag,
      href: tag === 'a' ? linkUrl(element.getAttribute('href') ?? '', this.finalUrl) : null,
      skipped:
        SKIP.has(tag) || element.getAttribute('hidden') !== null || element.getAttribute('aria-hidden') === 'true',
      landmark:
        tag === 'nav' ||
        role === 'navigation' ||
        role === 'banner' ||
        role === 'contentinfo' ||
        ((tag === 'header' || tag === 'footer') && this.top?.tag === 'body'),
      included: false,
      excluded: false,
      optIn: false,
      opened: false,
      closed: false,
      text: '',
      cells: 0,
      rows: 0,
    };
  }

  text(chunk: Text): void {
    this.nodeText += chunk.text;
    if (!chunk.lastInTextNode) return;
    const raw = decodeEntities(this.nodeText);
    this.nodeText = '';
    if (!this.counted() || this.top === null) return;
    this.open(this.top);
    const text = this.ancestor('pre') === null ? raw.replace(/\s+/g, ' ') : raw;
    this.append(text);
    const anchor = this.ancestor('a');
    if (anchor !== null && anchor.text.length < 512) anchor.text += text.slice(0, 512 - anchor.text.length);
  }

  titleText(chunk: Text): void {
    if (this.title.length < 4096) this.title += chunk.text.slice(0, 4096 - this.title.length);
    else this.truncated = true;
  }

  /** An include selector matched the current element: it counts, and opts in to the landmark it sits in. */
  include(): void {
    const current = this.current;
    if (current === null) return;
    this.matched = true;
    current.included = true;
    for (let frame = this.top; frame !== null; frame = frame.parent) if (frame.landmark) current.optIn = true;
  }

  exclude(): void {
    if (this.current !== null) this.current.excluded = true;
  }

  document(): CaptureDocument {
    const keptTitle = captureText(decodeEntities(this.title).trim(), 1024);
    const errors = this.failed ? ['EVIDENCE_STRUCTURE_LIMIT'] : this.matched ? [] : ['SELECTOR_MISS'];
    return {
      ...emptyCapture(this.finalUrl),
      title: keptTitle.text,
      markdown: this.parts
        .join('')
        .replace(/\n{3,}/g, '\n\n')
        .trim(),
      links: this.links,
      metadata: this.metadata,
      truncated: this.truncated || this.failed || keptTitle.truncated,
      errors,
    };
  }
}

/**
 * HTMLRewriter supplies parsing and selector matching; this pass only emits bounded reading Markdown. It stays apart
 * from extract/html.ts (headings, lists, tables, images and metadata here; the rules' plain lines there), sharing its
 * element sets, so the rules' lines never depend on the evidence format.
 */
async function htmlCapture(html: string, finalUrl: string, source: SourceConfig | undefined): Promise<CaptureDocument> {
  const writer = new CaptureWriter(source?.kind === 'html' ? source : null, finalUrl);
  const rewriter = new HTMLRewriter()
    .on('*', {
      element(element) {
        writer.element(element);
      },
    })
    .onDocument({
      text(chunk) {
        writer.text(chunk);
      },
    })
    .on('title', {
      text(chunk) {
        writer.titleText(chunk);
      },
    });
  for (const selector of writer.config?.include ?? [])
    rewriter.on(selector, {
      element() {
        writer.include();
      },
    });
  for (const selector of writer.config?.exclude ?? [])
    rewriter.on(selector, {
      element() {
        writer.exclude();
      },
    });
  try {
    await rewriter
      .transform(new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }))
      .arrayBuffer();
  } catch {
    writer.failed = true;
  }
  return writer.document();
}

/** The capture of a feed, JSON or embedded source: its rule extraction's lines (the pipeline parses it once). */
export function structuredCapture(result: Extraction, finalUrl: string): CaptureDocument {
  if (!result.ok) return { ...emptyCapture(finalUrl), errors: [result.failure] };
  const markdown = captureText(result.page.lines.join('\n\n'));
  return { ...emptyCapture(finalUrl), markdown: markdown.text, truncated: result.page.truncated || markdown.truncated };
}

export async function extractCapture(input: {
  readonly body: Uint8Array;
  readonly contentType: string | null;
  readonly finalUrl: string;
  readonly source?: SourceConfig;
}): Promise<CaptureDocument> {
  if (input.body.byteLength > FETCH_MAX_BYTES)
    return { ...emptyCapture(input.finalUrl), truncated: true, errors: ['EVIDENCE_BODY_TOO_LARGE'] };
  if (input.source !== undefined && input.source.kind !== 'html') {
    return structuredCapture(
      await extract({
        source: input.source,
        contentType: input.contentType,
        body: input.body,
        url: input.finalUrl,
        blocks: false,
      }),
      input.finalUrl,
    );
  }
  const type = mediaType(input.contentType);
  const text = decodeBody(input.body, detectCharset(input.contentType, input.body).label);
  if (type === 'text/html' || type === 'application/xhtml+xml' || type === '')
    return htmlCapture(text, input.finalUrl, input.source);
  const kept = captureText(text);
  if (type === 'text/markdown' || type === 'text/plain')
    return {
      ...emptyCapture(input.finalUrl),
      title: type === 'text/markdown' ? (/^#\s+([^\n]+)/m.exec(kept.text)?.[1]?.slice(0, 1024) ?? '') : '',
      markdown: kept.text,
      links: markdownLinks(kept.text, input.finalUrl),
      truncated: kept.truncated,
    };
  return { ...emptyCapture(input.finalUrl), errors: ['EVIDENCE_UNSUPPORTED_CONTENT_TYPE'] };
}
