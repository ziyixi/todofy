/** The search in the open book: every place its words stand, by chapter, and on the strip where they lie. */
import { button, el, textField } from '@ziyixi/ui-dom';
import { draw } from '@ziyixi/ui-charts';
import { drawStrip } from '../charts/strip.ts';
import { find, printed, wordsOf, type Hit } from '../text.ts';
import type { PanelContext } from './panels.ts';

const SHOWN = 120;
const WAIT_MS = 200;

let asked = 0;

export function hitWords(hit: Pick<Hit, 'before' | 'match' | 'after'>): HTMLElement {
  return el('span', {}, hit.before, el('mark', {}, hit.match), hit.after);
}

function results(out: HTMLElement, context: PanelContext, hits: readonly Hit[], words: string): void {
  const { reader, marks, leave } = context;
  const { text } = reader;
  if (hits.length === 0) {
    out.replaceChildren(el('p', { class: 'quiet' }, '没有找到。'));
    return;
  }
  const count = `找到 ${String(hits.length)} 处${hits.length > SHOWN ? `，先列出 ${String(SHOWN)} 处` : ''}`;
  const strip = el('div', { class: 'strip-box' });
  const svg = draw(strip, 'svg', { class: 'strip', role: 'img', 'aria-label': '这些词在书里的位置' });
  out.replaceChildren(el('p', { class: 'quiet' }, count), strip);
  let chapter = -1;
  for (const hit of hits.slice(0, SHOWN)) {
    if (hit.chapter !== chapter) {
      chapter = hit.chapter;
      out.append(el('h3', {}, text.chapters[chapter]?.t ?? ''));
    }
    const page = printed(text, hit.page);
    const go = async (): Promise<void> => {
      const { block, letter } = hit;
      await reader.goTo({ chapter: hit.chapter, block, offset: 0, page: hit.page, letter });
      marks.flash(block, words);
    };
    const line = button(hitWords(hit), () => leave(go), { class: 'hit' });
    line.append(el('small', {}, page === null ? '' : `第 ${String(page)} 页`));
    out.append(line);
  }
  const letter = reader.spot?.letter;
  drawStrip(svg, text, { hits: reader.hits, spans: reader.reading.spans, ...(letter === undefined ? {} : { letter }) });
}

export function searchPanel(
  body: HTMLElement,
  context: PanelContext,
  words: string,
  keepWords: (words: string) => void,
): void {
  const { reader } = context;
  const input = el('input', {
    type: 'search',
    placeholder: '词或句子',
    autocomplete: 'off',
    enterkeyhint: 'search',
    'aria-label': '在这本书里搜索',
  });
  input.value = words;
  const out = el('div', { class: 'results' });
  body.replaceChildren(textField(input, { icon: 'search' }), out);
  const run = async (): Promise<void> => {
    const mine = ++asked;
    const wanted = input.value.trim();
    keepWords(input.value);
    if (wanted === '') {
      reader.hits = [];
      out.replaceChildren(el('p', { class: 'quiet' }, '大小写不分。'));
      return;
    }
    try {
      const hits = find(await wordsOf(reader.text), wanted);
      if (mine !== asked) return;
      reader.hits = hits.map(({ letter }) => letter);
      results(out, context, hits, wanted);
    } catch {
      if (mine === asked) out.replaceChildren(el('p', { class: 'quiet' }, '没有打开，检查一下网络再搜。'));
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => void run(), WAIT_MS);
  });
  void run();
  if (words === '' || matchMedia('(pointer: fine)').matches) input.focus();
}
