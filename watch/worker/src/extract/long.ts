/**
 * A text longer than a line may be (LINE_MAX), as several lines (../../../docs/design.md §5, stage 2): cut after its
 * sentences, so that one edit changes one line and not every line after it; a sentence that is still too long is cut at
 * a space, or anywhere when it has none. Nothing is dropped here: LINES_MAX bounds the whole page. Pure and linear.
 */
import { LINE_MAX } from '../limits.ts';

/** Where a sentence ends: after a Chinese full stop, or a Latin one before a space. */
const SENTENCE_END = /(?<=[。！？；])|(?<=[.!?;]) /;

export function longLines(text: string): string[] {
  if (text.length <= LINE_MAX) return [text];
  const lines: string[] = [];
  for (const sentence of text.split(SENTENCE_END)) {
    let rest = sentence.trim();
    while (rest.length > LINE_MAX) {
      const space = rest.lastIndexOf(' ', LINE_MAX);
      const cut = space > LINE_MAX / 2 ? space : LINE_MAX;
      lines.push(rest.slice(0, cut));
      rest = rest.slice(cut).trimStart();
    }
    if (rest !== '') lines.push(rest);
  }
  return lines;
}
