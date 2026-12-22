/**
 * Staves that were not found: worn away, bent too far, or in a size of their own. Nothing can be read of them, but their
 * ink must not be gone from the screen without a word.
 */
import type { Ink } from './ink.ts';
import { between, wide, type Box } from './marks.ts';
import type { Core } from './share.ts';
import { linesUnder } from './spread.ts';

/**
 * About where such staves lie, on a page from which those that were found are taken away. What is not half as wide as
 * they are is an example among words.
 */
export function missedOf(ink: Ink, cores: readonly Core[]): Box[] {
  const widths = cores.map(({ staff }) => wide(staff)).sort((a, b) => a - b);
  const usual = widths[widths.length >> 1] ?? 0;
  const gap = cores[0]?.gap ?? 1;
  const step = Math.max(1, Math.round(gap / 2));
  const lines: { readonly x: number; readonly y: number }[] = [];
  for (let x = 0; x < ink.w; x += step)
    for (let y = linesUnder(ink, x, 0, gap); y !== undefined; y = linesUnder(ink, x, y, gap)) lines.push({ x, y });
  const groups: { x: number; y: number }[][] = [];
  for (const line of lines.sort((a, b) => a.y - b.y)) {
    const last = groups.at(-1);
    if (last !== undefined && line.y - (last.at(-1)?.y ?? 0) < 2 * gap) last.push(line);
    else groups.push([line]);
  }
  return groups
    .filter((group) => group.length * step > usual / 4)
    .map((group) => ({
      left: Math.min(...group.map(({ x }) => x)),
      right: Math.max(...group.map(({ x }) => x)),
      top: (group[0]?.y ?? 0) - 3 * gap,
      bottom: (group.at(-1)?.y ?? 0) + gap,
    }))
    .filter((box) => wide(box) > usual / 2);
}

/** The system a missed staff stands nearest to, the one over it when two are as near. */
export function nearestTo(box: Box, cores: readonly Core[]): Core | undefined {
  return [...cores].sort((a, b) => between(box, a.staff) - between(box, b.staff))[0];
}
