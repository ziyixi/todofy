/**
 * A chapter's HTML made into nodes. The converter wrote it out of a file from anywhere, so only the elements, classes and
 * addresses it writes are let through: the text is parsed in a document that loads and runs nothing, and what is not on
 * the list is taken apart into its words.
 */
import { fileUrl, type Text } from './text.ts';

const TAGS = new Set(
  (
    'P H1 H2 H3 H4 H5 H6 UL OL LI TABLE THEAD TBODY TR TD TH FIGURE FIGCAPTION PRE CODE I B EM STRONG U S SUP SUB A IMG ' +
    'ASIDE SECTION BLOCKQUOTE HR BR SPAN DIV'
  ).split(' '),
);
/** Gone with everything in them. */
const DROPPED = new Set('SCRIPT STYLE TEMPLATE IFRAME OBJECT EMBED SVG MATH LINK META TITLE NOSCRIPT'.split(' '));
const CLASSES = new Set('fn eqi tb tw cap no pg c k t s n m f'.split(' '));
const ATTRIBUTES: Readonly<Record<string, RegExp>> = {
  id: /^b\d{1,7}$/,
  'data-p': /^\d{1,6}$/,
  'data-n': /^.{1,8}$/,
  colspan: /^\d{1,3}$/,
  rowspan: /^\d{1,3}$/,
  value: /^-?\d{1,6}$/,
  type: /^[1aAiI]$/,
  width: /^\d{1,5}$/,
  height: /^\d{1,5}$/,
  alt: /^/,
  loading: /^lazy$/,
  href: /^(#b\d{1,7}|https?:\/\/\S+|mailto:\S+)$/i,
  src: /^f\/[a-z0-9-]{1,60}\.webp$/,
  style: /^--w:\d{1,3}(\.\d{1,3})?em;?$/,
};

function cleanAttributes(from: Element, text: Text): void {
  for (const { name, value } of [...from.attributes]) {
    if (name === 'class') {
      const allowed = value.split(/\s+/).filter((each) => CLASSES.has(each));
      if (allowed.length > 0) from.setAttribute('class', allowed.join(' '));
      else from.removeAttribute('class');
    } else if (!(ATTRIBUTES[name]?.test(value) ?? false)) from.removeAttribute(name);
  }
  const src = from.getAttribute('src');
  if (src !== null) from.setAttribute('src', fileUrl(text.id, text.revision, src));
  if (/^(https?|mailto):/i.test(from.getAttribute('href') ?? '')) {
    from.setAttribute('target', '_blank');
    from.setAttribute('rel', 'noopener noreferrer');
  }
}

function clean(parent: Element, text: Text): void {
  for (const node of [...parent.childNodes]) {
    if (node.nodeType === Node.TEXT_NODE) continue;
    if (!(node instanceof Element) || DROPPED.has(node.tagName.toUpperCase())) {
      node.remove();
      continue;
    }
    clean(node, text);
    if (TAGS.has(node.tagName)) cleanAttributes(node, text);
    else node.replaceWith(...node.childNodes);
  }
}

/** The rows of a chapter as nodes of this page. */
export function cleanRows(rows: readonly string[], text: Text): DocumentFragment {
  const parsed = new DOMParser().parseFromString(`<!doctype html><body>${rows.join('')}</body>`, 'text/html');
  clean(parsed.body, text);
  const nodes = document.createDocumentFragment();
  nodes.append(...parsed.body.childNodes);
  return nodes;
}
