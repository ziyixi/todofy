/** Every highlight and note of the book, in its order: one colour or all of them, and all of them as text. */
import { button, el, emptyState, kitButton } from '@ziyixi/ui-dom';
import { draw } from '@ziyixi/ui-charts';
import { drawStrip } from '../charts/strip.ts';
import type { MarkColour } from '../device.ts';
import { MARK_COLOURS, type Mark } from '../reading.ts';
import { chapterAt, printed, type Text } from '../text.ts';
import { COLOUR_NAMES, copyWords } from './marks.ts';
import type { PanelContext } from './panels.ts';

let only: MarkColour | null = null;

const pageWords = (text: Text, mark: Mark): string => {
  const page = printed(text, mark.page);
  return page === null ? '' : `第 ${String(page)} 页`;
};

/** The notes as Markdown, by chapter. */
export function notesText(text: Text, marks: readonly Mark[]): string {
  const lines = [`# ${text.title}`];
  let chapter = -1;
  for (const mark of marks) {
    const at = chapterAt(text, mark.letter);
    if (at !== chapter) {
      chapter = at;
      lines.push('', `## ${text.chapters[chapter]?.t ?? ''}`);
    }
    const page = pageWords(text, mark);
    lines.push('', `> ${mark.quote}${page === '' ? '' : `（${page}）`}`);
    if (mark.note !== '') lines.push('', mark.note);
  }
  return lines.join('\n');
}

export function notesPanel(body: HTMLElement, context: PanelContext): void {
  const { reader, marks: drawn, leave, again } = context;
  const { text } = reader;
  const { marks, spans } = reader.reading;
  if (marks.length === 0) {
    body.replaceChildren(emptyState('还没有划线', '按住文字选一段，选个颜色就划上了，也可以接着写笔记。'));
    return;
  }
  const used = MARK_COLOURS.filter((colour) => marks.some((mark) => mark.colour === colour));
  if (only !== null && !used.includes(only)) only = null;
  const strip = el('div', { class: 'strip-box' });
  const svg = draw(strip, 'svg', { class: 'strip', role: 'img', 'aria-label': '划线在书里的位置' });
  const chips = el(
    'div',
    { class: 'swatches' },
    ...used.map((colour) =>
      button(
        '',
        () => {
          only = only === colour ? null : colour;
          again();
        },
        {
          class: 'swatch',
          'data-colour': colour,
          'aria-label': `只看${COLOUR_NAMES[colour]}`,
          'aria-pressed': String(only === colour),
        },
      ),
    ),
    kitButton('全部复制', () => void copyWords(notesText(text, marks)), { size: 's' }),
  );
  body.replaceChildren(strip, chips);
  let chapter = -1;
  for (const mark of marks.filter(({ colour }) => only === null || colour === only)) {
    const at = chapterAt(text, mark.letter);
    if (at !== chapter) {
      chapter = at;
      body.append(el('h3', {}, text.chapters[chapter]?.t ?? ''));
    }
    const go = async (): Promise<void> => {
      const { startBlock: block, startOffset: offset, page, letter } = mark;
      await reader.goTo({ chapter: mark.chapter, block, offset, page, letter });
      drawn.edit(mark.id);
    };
    const line = button(el('span', { class: 'quote-words' }, mark.quote), () => leave(go), {
      class: 'quote',
      'data-colour': mark.colour,
    });
    if (mark.note !== '') line.append(el('b', {}, mark.note));
    line.append(el('small', {}, pageWords(text, mark)));
    body.append(line);
  }
  const letter = reader.spot?.letter;
  drawStrip(svg, text, {
    marks: marks.map((mark) => mark.letter),
    spans,
    ...(letter === undefined ? {} : { letter }),
  });
}
