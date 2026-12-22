/**
 * The words of a saved reading (Snapshot.markdown), on one line as a picked block's text is. The Worker writes the
 * reading as Markdown (evidence-extract.ts): headings, lists, table rows, links and pictures get their marks there, and
 * the page's own text is not escaped, so a bracket that opens no link stays as it is.
 */

/**
 * Where a link or a picture opens, where it ends with its address (of at most 2,048 characters, which also keeps a
 * hostile text cheap to read), and any other closing bracket.
 */
const BRACKETS = /!?\[|\]\(https?:\/\/[^\s()]*(?:\([^\s()]*\)[^\s()]*)*\)|\]\(https?:\/\/[^\s)]{0,2048}\)|\]/g;

/** `text` with each link as its words, and without pictures. */
function withoutLinks(text: string): string {
  const parts: string[] = [];
  const open: number[] = [];
  let from = 0;
  for (const { 0: mark, index } of text.matchAll(BRACKETS)) {
    parts.push(text.slice(from, index));
    from = index + mark.length;
    if (mark.endsWith('[')) {
      open.push(parts.push(mark) - 1);
      continue;
    }
    const start = open.pop();
    if (mark === ']') parts.push(mark);
    else if (start !== undefined && parts[start] === '![') parts.length = start;
    else if (start !== undefined) parts[start] = '';
  }
  return parts.join('') + text.slice(from);
}

/** One line without the mark of a heading, a list item, a table row or a code block. */
function plainLine(line: string): string {
  const text = line.trim();
  if (text === '```' || /^(?:\| --- )+\|$/.test(text)) return '';
  if (text.startsWith('| ') && text.endsWith('|')) return text.slice(1, -1).split(' | ').join(' ');
  return line.trimStart().replace(/^(?:#{1,6}|-) /, '');
}

export function wordsOf(markdown: string): string {
  return withoutLinks(markdown).split('\n').map(plainLine).join(' ').replace(/\s+/g, ' ').trim();
}
