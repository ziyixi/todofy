/**
 * Stage 2 of the noise pipeline (../../../docs/design.md §5): from an answer's bytes to the source's raw lines (and
 * items), with the parts of the health gate that need the decoded text (wrong content type, selector miss, too short,
 * mojibake, parse errors). Every source kind goes through here, for a check and for PreviewWatch alike.
 *
 * The charset is decided first (charset.ts): the header's, else a BOM, else the `<meta charset>` of the first 2 KiB,
 * and an HTML body is handed to HTMLRewriter relabelled with it, so a GBK page that names its encoding only in a meta
 * tag decodes. A wrong label still shows: U+FFFD over the mojibake threshold fails the check.
 */
import type { SourceConfig } from '../config.ts';
import { contentTypeFits, isMojibake, isTooShort, type FailureCode } from '../health.ts';
import { asUtf8, detectCharset, decodeBody, mediaType, relabelled, type Charset } from './charset.ts';
import { parseFeed } from './feed.ts';
import { extractHtml, scriptTexts, type HtmlBlock } from './html.ts';
import { markdownLines } from './markdown.ts';
import { jsonValues, parseJson, readJsonLd, type Item } from './structured.ts';

export type { Item } from './structured.ts';

/** What a source yields before normalization. */
export interface RawPage {
  /** The lines in document order (entities decoded; whitespace and masks are stage 3's). */
  readonly lines: string[];
  /** Feed and JSON items with their keys; null for a page's text (its lines are its items). */
  readonly items: Item[] | null;
  /** The schema.org availability (JSON-LD), or null. */
  readonly availability: string | null;
  /** Lines beyond LINES_MAX, or items beyond ITEMS_MAX, were dropped. */
  readonly truncated: boolean;
}

export interface ExtractInfo {
  readonly charset: Charset;
  readonly mediaType: string;
  /** The site answered markdown. */
  readonly markdown: boolean;
  /** The page's blocks (HTML only, when asked for). */
  readonly blocks: HtmlBlock[];
}

export type Extraction =
  | { readonly ok: true; readonly page: RawPage; readonly info: ExtractInfo }
  | { readonly ok: false; readonly failure: FailureCode; readonly info: ExtractInfo };

export interface ExtractOptions {
  readonly source: SourceConfig;
  readonly contentType: string | null;
  readonly body: Uint8Array;
  /** The page's final URL (links resolve against it). */
  readonly url: string;
  /** Collect the blocks of an HTML page (PreviewWatch). */
  readonly blocks: boolean;
}

/** Whether a source accepts a markdown answer (the Accept header of config.ts acceptFor). */
function markdownAllowed(source: SourceConfig): boolean {
  return source.kind === 'html' && source.include.length === 0 && source.exclude.length === 0;
}

/**
 * Stage 2 with its health checks. A body no parser can read is PARSE_ERROR (a health failure with its code), never an
 * exception: the page decides what reaches here.
 */
export async function extract(options: ExtractOptions): Promise<Extraction> {
  const type = mediaType(options.contentType);
  const charset = detectCharset(options.contentType, options.body);
  const info: { charset: Charset; mediaType: string; markdown: boolean; blocks: HtmlBlock[] } = {
    charset,
    mediaType: type,
    markdown: false,
    blocks: [],
  };
  try {
    const page = await extractAs(options, type, info);
    return typeof page === 'string' ? { ok: false, failure: page, info } : { ok: true, page, info };
  } catch {
    return { ok: false, failure: 'PARSE_ERROR', info };
  }
}

/** A page's lines: its own Markdown rendering, or its elements through the selectors; or why it has none. */
async function htmlPage(
  options: ExtractOptions,
  source: Extract<SourceConfig, { kind: 'html' }>,
  { body, label }: { body: Uint8Array; label: string },
  type: string,
  info: { markdown: boolean; blocks: HtmlBlock[] },
): Promise<RawPage | FailureCode> {
  if (type === 'text/markdown') {
    info.markdown = true;
    const text = decodeBody(body, label);
    if (isMojibake(text)) return 'MOJIBAKE';
    const { lines, truncated } = markdownLines(text, source.keepLinks, options.url);
    if (isTooShort(lines)) return 'TOO_SHORT';
    return { lines, items: null, availability: null, truncated };
  }
  const result = await extractHtml(relabelled(body, label), {
    include: source.include,
    exclude: source.exclude,
    keepLinks: source.keepLinks,
    keepLandmarks: source.keepLandmarks,
    blocks: options.blocks,
    baseUrl: options.url,
  });
  info.blocks = result.blocks;
  if (isMojibake(result.lines.join('\n'))) return 'MOJIBAKE';
  if (!result.includeMatched) return 'SELECTOR_MISS';
  // A whole page must be long enough to be the page; a selected part (a price) only must not be empty.
  if (source.include.length === 0 ? isTooShort(result.lines) : result.lines.length === 0) return 'TOO_SHORT';
  return { lines: result.lines, items: null, availability: null, truncated: result.truncated };
}

async function extractAs(
  options: ExtractOptions,
  type: string,
  info: { charset: Charset; mediaType: string; markdown: boolean; blocks: HtmlBlock[] },
): Promise<RawPage | FailureCode> {
  const { source } = options;
  const { charset } = info;
  // HTMLRewriter reads ASCII-compatible encodings only: a UTF-16 body is handed on as UTF-8.
  const { bytes: body, label } = asUtf8(options.body, charset.label);
  if (!contentTypeFits(source, type, markdownAllowed(source))) return 'WRONG_CONTENT_TYPE';

  switch (source.kind) {
    case 'html':
      return htmlPage(options, source, { body, label }, type, info);
    case 'embedded': {
      const selector = source.embedded === 'json_ld' ? 'script[type="application/ld+json"]' : 'script#__NEXT_DATA__';
      const texts = await scriptTexts(relabelled(body, label), selector, 50);
      if (texts.some(isMojibake)) return 'MOJIBAKE';
      const structured =
        source.embedded === 'json_ld'
          ? readJsonLd(texts, source.path)
          : texts[0] === undefined
            ? null
            : jsonValuesOf(parseJson(texts[0]), source.path);
      if (structured === null || structured.lines.length === 0) return 'PARSE_ERROR';
      return {
        lines: structured.lines,
        items: structured.items,
        availability: structured.availability,
        truncated: structured.truncated,
      };
    }
    case 'feed': {
      const text = decodeBody(body, label);
      if (isMojibake(text)) return 'MOJIBAKE';
      const feed = parseFeed(text, source.includeSummaries);
      if (!feed.ok) return 'PARSE_ERROR';
      return {
        lines: feed.items.map((item) => item.text),
        items: feed.items,
        availability: null,
        truncated: feed.truncated,
      };
    }
    case 'json': {
      const text = decodeBody(body, label);
      const values = jsonValuesOf(parseJson(text), source.path);
      if (values === null || values.lines.length === 0) return 'PARSE_ERROR';
      if (isMojibake(values.lines.join('\n'))) return 'MOJIBAKE';
      return { lines: values.lines, items: values.items, availability: null, truncated: values.truncated };
    }
  }
}

function jsonValuesOf(document: unknown, path: string): ReturnType<typeof jsonValues> {
  return document === undefined ? null : jsonValues(document, path);
}
