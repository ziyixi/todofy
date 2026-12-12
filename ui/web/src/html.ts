/**
 * The markup an example drew, as indented HTML: the HTML tab of every example, read from the live DOM, so the class
 * contract a page without React writes is exactly what the kit renders.
 */
const VOID = new Set(['area', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const TEXT = 3;
const ELEMENT = 1;

function escapeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttribute(value: string): string {
  return escapeText(value).replace(/"/g, '&quot;');
}

function attributes(element: Element): string {
  return Array.from(element.attributes)
    .map((attribute) =>
      attribute.value === '' ? ` ${attribute.name}` : ` ${attribute.name}="${escapeAttribute(attribute.value)}"`,
    )
    .join('');
}

function words(node: Node): string {
  return (node.textContent ?? '').trim().replace(/\s+/g, ' ');
}

/** The nodes worth printing: elements, and text that is not only white space. */
function children(node: Node): Node[] {
  return Array.from(node.childNodes).filter(
    (child) => child.nodeType === ELEMENT || (child.nodeType === TEXT && words(child) !== ''),
  );
}

/** An inline SVG on one line: its paths are data, not structure. */
function oneLine(element: Element): string {
  const inner = Array.from(element.children)
    .map((child) => `<${child.tagName.toLowerCase()}${attributes(child)}/>`)
    .join('');
  return `<svg${attributes(element)}>${inner}</svg>`;
}

function write(node: Node, depth: number, lines: string[]): void {
  const pad = '  '.repeat(depth);
  if (node.nodeType === TEXT) {
    lines.push(pad + escapeText(words(node)));
    return;
  }
  const element = node as Element;
  const tag = element.tagName.toLowerCase();
  const open = `<${tag}${attributes(element)}>`;
  if (VOID.has(tag)) {
    lines.push(pad + open);
    return;
  }
  if (tag === 'svg') {
    lines.push(pad + oneLine(element));
    return;
  }
  const inside = children(element);
  const only = inside[0];
  if (only === undefined) {
    lines.push(`${pad}${open}</${tag}>`);
  } else if (inside.length === 1 && only.nodeType === TEXT) {
    lines.push(`${pad}${open}${escapeText(words(only))}</${tag}>`);
  } else {
    lines.push(pad + open);
    for (const child of inside) write(child, depth + 1, lines);
    lines.push(`${pad}</${tag}>`);
  }
}

/** The children of `root` as indented HTML, two spaces a level. */
export function formatHtml(root: Element): string {
  const lines: string[] = [];
  for (const child of children(root)) write(child, 0, lines);
  return lines.join('\n');
}
