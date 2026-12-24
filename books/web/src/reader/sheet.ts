/** A chapter set on a sheet: its nodes, its code line by line, and the spot after its last letter that counts the pages. */
import { el } from '@ziyixi/ui-dom';
import { cleanRows } from '../clean.ts';
import type { Setting } from '../device.ts';
import { chapterRows, type Text } from '../text.ts';
import { dress, fit, pageOf, type Geometry } from './geometry.ts';
import type { Leaf } from './position.ts';

const DEEPEST = 16;

/** Code in lines of their own, so that a line too long for the page goes on indented under itself. */
function setCode(code: Element): void {
  let line = el('span', { class: 'l' });
  const lines = [line];
  for (const node of [...code.childNodes]) {
    const kind = node instanceof Element ? node.className : '';
    if (kind === 'pg') {
      // No letters, but where the next page begins.
      line.append(node);
      continue;
    }
    (node.textContent ?? '').split('\n').forEach((piece, k) => {
      if (k > 0) {
        line = el('span', { class: 'l' });
        lines.push(line);
      }
      if (piece !== '') line.append(kind === '' ? piece : el('i', { class: kind }, piece));
    });
  }
  for (const each of lines) {
    const deep = each.textContent.search(/\S|$/);
    each.style.setProperty('--in', String(Math.min(deep, DEEPEST)));
    each.append('\n');
  }
  code.replaceChildren(...lines);
}

/** Tells every picture its shape, which holds its place on the page until it arrives. */
function shapePictures(text: HTMLElement): void {
  for (const image of text.querySelectorAll('img')) {
    const [width, height] = ['width', 'height'].map((side) => Number(image.getAttribute(side)));
    if (width !== undefined && height !== undefined && width > 0 && height > 0)
      image.style.setProperty('--ratio', (width / height).toFixed(4));
  }
}

/** Footnotes leave the middle of the text for the end of the chapter; their numbers in the text open them. */
function gatherNotes(text: HTMLElement): void {
  const notes = text.querySelectorAll(':scope > .fn');
  if (notes.length > 0) text.append(el('section', { class: 'notes' }, ...notes));
}

export async function sheetOf(book: Text, chapter: number): Promise<Leaf> {
  const text = el('div', { class: 'text' });
  text.append(cleanRows(await chapterRows(book, chapter), book));
  gatherNotes(text);
  text.append(el('span', { class: 'end' }));
  shapePictures(text);
  for (const code of text.querySelectorAll('pre > code')) setCode(code);
  const marks = el('div', { class: 'marks', 'aria-hidden': 'true' });
  return { chapter, sheet: el('div', { class: 'leaf' }, marks, text), text, marks, pages: 1 };
}

/** Sets a sheet that is on the stage, and counts its pages. */
export function lay(leaf: Leaf, language: string, set: Setting, geo: Geometry): void {
  dress(leaf.text, language, set, geo);
  fit(leaf.text, geo);
  const end = leaf.text.querySelector('.end');
  leaf.pages = end === null ? 1 : Math.max(1, pageOf(end.getBoundingClientRect(), leaf.text, geo) + 1);
  leaf.sheet.style.setProperty('--across', String(geo.upright ? 1 : leaf.pages));
  leaf.sheet.style.setProperty('--down', String(geo.upright ? leaf.pages : 1));
}
