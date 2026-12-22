/**
 * Stage 2 for HTML sources (../../../docs/design.md §5): a page's visible text, one line per block, from one streaming
 * HTMLRewriter pass, and (for PreviewWatch) the blocks with a selector each.
 *
 * What HTMLRewriter does and does not do (measured in workerd, test/runtime/extract.test.ts):
 * - text chunks are source text: character references stay encoded (decoded here, entities.ts), and the text of
 *   `<script>`, `<style>` and the other dropped elements still arrives: a depth counter keeps it out;
 * - it builds no tree: an element closed implicitly (`<p>one<p>two`, `<li>` without `</li>`) is closed only when its
 *   parent's end tag comes, so the next `<p>` is its child. Its own selector matching uses that same tree, and so do
 *   the frames here (one per start tag, popped in `onEndTag`), so a selector made from them matches what they saw;
 * - `onEndTag` on a void element (`<br>`, `<img>`, a self-closed SVG child) throws: such elements are never pushed.
 * - `</head>` is optional in HTML (minifiers drop it): a start tag that cannot be in `head` (`body`, `p`, ...) while
 *   the head's frame is open closes that frame here, as a parser would; its end tag, if one comes later, is ignored.
 *
 * Dropped: `head`, `script`, `style`, `noscript`, `template`, `svg`, `iframe`, `textarea` and every attribute; the
 * landmark regions (`nav`, `role` navigation, banner or contentinfo, and the body's own `header` and `footer`) unless
 * HtmlSource.keep_landmarks, or unless an include selector matched inside the landmark (the owner picked that block:
 * an explicit opt-in; an include around a landmark does not count it). With include selectors only text inside one
 * of them counts; text inside an exclude selector never does. A line ends at the start or end of a block element and
 * at `<br>`/`<hr>`.
 */
import { LINES_MAX, PREVIEW_BLOCKS_MAX, PREVIEW_TEXT_MAX } from '../limits.ts';
import { longLines } from './long.ts';
import { decodeEntities } from './entities.ts';

export interface HtmlOptions {
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  readonly keepLinks: boolean;
  readonly keepLandmarks: boolean;
  /** Collect PreviewWatch's blocks too (a little more work per element). */
  readonly blocks: boolean;
  /** The page's URL, to resolve link addresses. */
  readonly baseUrl: string;
}

export interface HtmlBlock {
  readonly selector: string;
  readonly tag: string;
  readonly text: string;
  readonly lineCount: number;
  readonly counted: boolean;
  readonly landmark: boolean;
}

export interface HtmlExtraction {
  /** The counted lines (raw: entities decoded, whitespace not yet normalized). */
  readonly lines: string[];
  /** An include selector matched at least one element (true without include selectors). */
  readonly includeMatched: boolean;
  readonly blocks: HtmlBlock[];
  /** More lines than LINES_MAX: the rest were dropped. */
  readonly truncated: boolean;
}

/** Elements whose content is never text the owner reads. */
export const SKIP = new Set(['head', 'script', 'style', 'noscript', 'template', 'svg', 'iframe', 'textarea', 'object']);
/** Elements without an end tag (onEndTag throws for them). */
export const VOID = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'keygen',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);
/** Elements that start a new line. */
const BLOCK = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'body',
  'caption',
  'dd',
  'details',
  'dialog',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'li',
  'main',
  'nav',
  'ol',
  'option',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
  'html',
  'legend',
]);
const LANDMARK_ROLES = new Set(['navigation', 'banner', 'contentinfo']);
/** What may stand inside `head`; any other start tag closes an open head (its end tag is optional). */
export const HEAD_CONTENT = new Set(['base', 'link', 'meta', 'noscript', 'script', 'style', 'template', 'title']);
/** An id that looks generated (a long number, a hash, a CSS-module or BEM name) makes a poor selector; `reviews` does not. */
const UNSTABLE_NAME =
  /\d{3,}|(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{8,}|^[a-z]{1,4}-(?=[a-z0-9]*\d)[a-z0-9]{4,}$|__|--/i;
const SELECTOR_MAX_CHARS = 200;

export interface Frame {
  readonly tag: string;
  readonly id: string;
  readonly parent: Frame | null;
  /** 1-based position among the parent's children of the same tag (HTMLRewriter's :nth-of-type). */
  readonly nthOfType: number;
  readonly typeCounts: Map<string, number>;
  readonly block: boolean;
  readonly serial: number;
  skip: boolean;
  landmark: boolean;
  include: boolean;
  /** An include that matched inside a landmark: the landmark's text under it counts. */
  optIn: boolean;
  exclude: boolean;
  /** Closed before its end tag (a head closed by a body element). */
  closed: boolean;
  href: string | null;
  selector: string | null;
}

/** A selector for `frame` in HTMLRewriter's subset: an id anchor or `body`, then child steps with :nth-of-type. */
export function selectorOf(frame: Frame): string {
  const steps: string[] = [];
  let node: Frame = frame;
  for (;;) {
    if (node.id !== '' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(node.id) && !UNSTABLE_NAME.test(node.id)) {
      steps.unshift(`${node.tag}#${node.id}`);
      break;
    }
    if (node.tag === 'body' || node.parent === null) {
      steps.unshift(node.tag);
      break;
    }
    steps.unshift(`${node.tag}:nth-of-type(${String(node.nthOfType)})`);
    node = node.parent;
  }
  const selector = steps.join(' > ');
  if (selector.length <= SELECTOR_MAX_CHARS) return selector;
  // Too deep: the element's own step under its nearest anchor, as a descendant.
  return `${steps[0] ?? 'body'} ${steps[steps.length - 1] ?? frame.tag}`.slice(0, SELECTOR_MAX_CHARS);
}

/** Whether HTMLRewriter accepts `selector` (it throws at registration for anything outside its subset). */
export function supportedSelector(selector: string): boolean {
  if (selector.trim() === '' || selector.length > SELECTOR_MAX_CHARS) return false;
  try {
    new HTMLRewriter().on(selector, {});
    return true;
  } catch {
    return false;
  }
}

interface Block {
  selector: string;
  tag: string;
  text: string;
  lineCount: number;
  counted: boolean;
  landmark: boolean;
  serial: number;
}

/**
 * One extraction pass, fed by HTMLRewriter's handlers. It keeps the open elements (`top`, and `current`: the frame of
 * the element whose start tag the handlers are on, null for a void element, which the selectors mark), how many open
 * elements are skipped, included, excluded, landmarks or picked inside one, and the line being collected (its raw
 * source text, and the block frame it belongs to).
 */
class HtmlPass {
  readonly lines: string[] = [];
  readonly blocks: Block[] = [];
  truncated = false;
  includeMatched: boolean;
  top: Frame | null = null;
  current: Frame | null = null;
  serial = 0;
  skipDepth = 0;
  includeDepth = 0;
  excludeDepth = 0;
  landmarkDepth = 0;
  optInDepth = 0;
  raw = '';
  lineFrame: Frame | null = null;
  lineCounted = false;
  lineLandmark = false;
  readonly options: HtmlOptions;

  constructor(options: HtmlOptions) {
    this.options = options;
    this.includeMatched = options.include.length === 0;
  }

  counted(): boolean {
    return (
      this.skipDepth === 0 &&
      (this.options.include.length === 0 || this.includeDepth > 0) &&
      this.excludeDepth === 0 &&
      (this.options.keepLandmarks || this.landmarkDepth === 0 || this.optInDepth > 0)
    );
  }

  close(frame: Frame): void {
    // Pops `frame` (its end tag, or its implicit close).
    if (frame.closed) return;
    frame.closed = true;
    if (frame.skip) this.skipDepth -= 1;
    if (frame.include) this.includeDepth -= 1;
    if (frame.optIn) this.optInDepth -= 1;
    if (frame.exclude) this.excludeDepth -= 1;
    if (frame.landmark) this.landmarkDepth -= 1;
    this.top = frame.parent;
  }

  blockFrame(): Frame | null {
    let node = this.top;
    while (node !== null && !node.block) node = node.parent;
    return node;
  }

  endLine(): void {
    const text = decodeEntities(this.raw).replace(/\s+/g, ' ').trim();
    this.raw = '';
    if (text === '') return;
    for (const line of longLines(text)) this.pushLine(line);
  }

  private pushLine(line: string): void {
    if (this.lineCounted) {
      if (this.lines.length < LINES_MAX) this.lines.push(line);
      else this.truncated = true;
    }
    const frame = this.lineFrame;
    if (!this.options.blocks || frame === null) return;
    const last = this.blocks[this.blocks.length - 1];
    if (last?.serial === frame.serial && last.counted === this.lineCounted) {
      last.lineCount += 1;
      if (last.text.length < PREVIEW_TEXT_MAX) last.text = `${last.text} ${line}`.slice(0, PREVIEW_TEXT_MAX);
    } else if (this.blocks.length < PREVIEW_BLOCKS_MAX) {
      frame.selector ??= selectorOf(frame);
      this.blocks.push({
        selector: frame.selector,
        tag: frame.tag,
        text: line.slice(0, PREVIEW_TEXT_MAX),
        lineCount: 1,
        counted: this.lineCounted,
        landmark: this.lineLandmark,
        serial: frame.serial,
      });
    }
  }

  element(element: Element): void {
    const tag = element.tagName.toLowerCase();
    // An omitted </head>: the first element that cannot be in head closes it.
    if (this.top?.tag === 'head' && !HEAD_CONTENT.has(tag)) this.close(this.top);
    if (tag === 'br' || tag === 'hr' || BLOCK.has(tag)) this.endLine();
    this.current = null;
    if (VOID.has(tag)) return;
    const frame = this.frameOf(element, tag);
    try {
      element.onEndTag(() => {
        if (frame.closed) return;
        if (frame.href !== null && this.counted()) this.raw += ` <${resolveHref(frame.href, this.options.baseUrl)}>`;
        if (frame.block) this.endLine();
        this.close(frame);
      });
    } catch {
      // A self-closed foreign element (`<path/>` in SVG): no end tag, so it is not a frame.
      return;
    }
    this.top = frame;
    this.current = frame;
    if (frame.skip) this.skipDepth += 1;
    if (frame.landmark) this.landmarkDepth += 1;
  }

  frameOf(element: Element, tag: string): Frame {
    const parent = this.top;
    const nth = (parent?.typeCounts.get(tag) ?? 0) + 1;
    parent?.typeCounts.set(tag, nth);
    const role = (element.getAttribute('role') ?? '').trim().toLowerCase();
    return {
      tag,
      id: (element.getAttribute('id') ?? '').trim(),
      parent,
      nthOfType: nth,
      typeCounts: new Map(),
      block: BLOCK.has(tag),
      serial: ++this.serial,
      skip: SKIP.has(tag),
      landmark:
        tag === 'nav' || LANDMARK_ROLES.has(role) || ((tag === 'header' || tag === 'footer') && parent?.tag === 'body'),
      include: false,
      optIn: false,
      exclude: false,
      closed: false,
      href: this.options.keepLinks && tag === 'a' ? element.getAttribute('href') : null,
      selector: null,
    };
  }

  text(chunk: Text): void {
    // The text of a dropped element (a script inside a paragraph) never touches the line.
    if (chunk.text === '' || this.skipDepth > 0) return;
    const frame = this.blockFrame();
    const isCounted = this.counted();
    if (this.raw !== '' && (frame !== this.lineFrame || isCounted !== this.lineCounted)) this.endLine();
    if (this.raw === '') {
      this.lineFrame = frame;
      this.lineCounted = isCounted;
      this.lineLandmark = this.landmarkDepth > 0;
    }
    this.raw += chunk.text;
  }

  mark(key: 'include' | 'exclude'): void {
    // The selectors run after '*' for the same element, so the frame they mark is the one just pushed.
    const frame = this.current;
    if (frame === null || frame[key]) return;
    frame[key] = true;
    if (key === 'exclude') {
      this.excludeDepth += 1;
      return;
    }
    this.includeDepth += 1;
    this.includeMatched = true;
    // Picked inside a landmark (or the landmark itself): the owner asked for it.
    if (this.landmarkDepth > 0) {
      frame.optIn = true;
      this.optInDepth += 1;
    }
  }
}

/** Runs the extraction over a response whose Content-Type names the body's charset (charset.ts relabelled). */
export async function extractHtml(response: Response, options: HtmlOptions): Promise<HtmlExtraction> {
  const pass = new HtmlPass(options);
  const rewriter = new HTMLRewriter()
    .on('*', {
      element(element) {
        pass.element(element);
      },
    })
    .onDocument({
      text(chunk) {
        pass.text(chunk);
      },
    });
  for (const selector of options.include)
    rewriter.on(selector, {
      element() {
        pass.mark('include');
      },
    });
  for (const selector of options.exclude)
    rewriter.on(selector, {
      element() {
        pass.mark('exclude');
      },
    });
  await rewriter.transform(response).arrayBuffer();
  pass.endLine();
  return {
    lines: pass.lines,
    includeMatched: pass.includeMatched,
    truncated: pass.truncated,
    blocks: pass.blocks.map((block) => ({
      selector: block.selector,
      tag: block.tag,
      text: block.text,
      lineCount: block.lineCount,
      counted: block.counted,
      landmark: block.landmark,
    })),
  };
}

/** An `<a href>` as an absolute http(s) URL for the line, or the value as written when it is not one. */
function resolveHref(href: string, base: string): string {
  try {
    const url = new URL(decodeEntities(href.trim()), base);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : href.trim();
  } catch {
    return href.trim();
  }
}

/** The text of every element matching `selector` (script contents included), joined per element; at most `max`. */
export async function scriptTexts(response: Response, selector: string, max: number): Promise<string[]> {
  const texts: string[] = [];
  let current: string | null = null;
  let total = 0;
  await new HTMLRewriter()
    .on(selector, {
      element(element) {
        current = '';
        try {
          element.onEndTag(() => {
            if (current !== null && texts.length < max) texts.push(current);
            current = null;
          });
        } catch {
          current = null;
        }
      },
      text(chunk) {
        if (current === null || total > 2 * 1024 * 1024) return;
        current += chunk.text;
        total += chunk.text.length;
      },
    })
    .transform(response)
    .arrayBuffer();
  return texts;
}
