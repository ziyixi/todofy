/** SVG elements from tags and attributes (text is only ever set as text), and the chart colours by name. */

const SVG = 'http://www.w3.org/2000/svg';

export type SvgAttributes = Readonly<Record<string, string | number | undefined>>;

/** An SVG element appended to `parent`; an undefined attribute is left out. */
export function draw<K extends keyof SVGElementTagNameMap>(
  parent: Element,
  tag: K,
  attributes: SvgAttributes = {},
  text?: string,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value !== undefined) node.setAttribute(name, String(value));
  }
  if (text !== undefined) node.textContent = text;
  parent.append(node);
  return node;
}

/**
 * A colour by its job. A number is a series slot (`--pc-series-N`) for telling things apart; a word is a status or a
 * neutral. A status colour never stands for a series.
 */
export type Colour = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 'ok' | 'ok-soft' | 'warn' | 'danger' | 'neutral' | 'quiet';

/**
 * The order series take their colour in. Neighbours stay apart for colour-blind readers, which is why
 * teal (slot 2, too close to green and slate) is left out and the two greys come last, for 其他.
 */
export const SERIES_ORDER = [1, 4, 3, 5, 6, 8, 7] as const satisfies readonly Colour[];

const NAMED = {
  ok: 'var(--pc-ok-bar)',
  'ok-soft': 'color-mix(in srgb, var(--pc-ok-bar) 38%, var(--pc-surface))',
  warn: 'var(--pc-warn-bar)',
  danger: 'var(--pc-danger-bar)',
  neutral: 'var(--pc-neutral-dash)',
  quiet: 'var(--pc-line)',
} as const;

/** The CSS colour of `colour`. */
export function ink(colour: Colour): string {
  return typeof colour === 'number' ? `var(--pc-series-${colour})` : NAMED[colour];
}

/** The colour of the series at `index`; everything past the seventh shares the neutral. */
export function seriesColour(index: number): Colour {
  return SERIES_ORDER[index] ?? 'neutral';
}

/** How much of its size a character is wide: a Chinese one is square, the charts' figures are all as wide as a zero. */
function share(character: string): number {
  if ((character.codePointAt(0) ?? 0) > 0x2e7f) return 1;
  return character >= '0' && character <= '9' ? 0.64 : 0.58;
}

/** Roughly how wide `text` draws at `size` pixels. */
export function textWidth(text: string, size = 12): number {
  let width = 0;
  for (const character of text) width += size * share(character);
  return Math.ceil(width);
}

/** Where words end, in Chinese too, which writes no spaces between them. */
const WORDS = new Intl.Segmenter('zh', { granularity: 'word' });

/**
 * `text` cut to `room` pixels with an ellipsis, after a whole word where one fits: half a word is another word, for a
 * reader and for the check that a name on the page is part of the name read out.
 */
export function fitText(text: string, room: number, size = 12): string {
  if (textWidth(text, size) <= room) return text;
  let kept = '';
  for (const character of text) {
    if (textWidth(`${kept}${character}…`, size) > room) break;
    kept += character;
  }
  let whole = 0;
  for (const { index, segment } of WORDS.segment(text)) {
    if (index + segment.length > kept.length) break;
    whole = index + segment.length;
  }
  return `${text.slice(0, whole).replace(/[\s\p{P}]+$/u, '') || kept}…`;
}

/**
 * A row's name in `room` pixels, as a group a mark can be: a name cut short is not read out, since its first half is not
 * the name; what the group is called says it whole.
 */
export function rowName(svg: SVGElement, text: string, y: number, room: number, x = 0): SVGGElement {
  const group = draw(svg, 'g', { class: 'pc-chart-name' });
  const shown = fitText(text, room);
  const drawn = draw(group, 'text', { x, y }, shown);
  if (shown !== text) drawn.setAttribute('aria-hidden', 'true');
  return group;
}
