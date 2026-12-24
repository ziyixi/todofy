/** The reader's own signs, drawn as lines on 24 by 24; the kit's and the shell's sets have no words for a book. */
import { draw } from '@ziyixi/ui-charts';

const PATHS = {
  back: 'M15 5l-7 7 7 7',
  next: 'M9 5l7 7-7 7',
  close: 'M6 6l12 12M18 6L6 18',
  contents: 'M5 6h14M5 12h14M5 18h9',
  search: 'M11 17a6 6 0 1 0 0-12 6 6 0 0 0 0 12zM15.5 15.5L20 20',
  notes: 'M5 19l1-4L16 5l3 3L9 18l-4 1zM14 7l3 3',
  setting: 'M3 18L8 6l5 12M5 14h6M14.5 18l3-7 3 7M15.5 16h4',
  page: 'M6 4h8l4 4v12H6zM14 4v4h4M9 12h6M9 16h6',
  sliders: 'M4 8h9M17 8h3M4 16h3M11 16h9M15 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM9 18a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
  more: 'M5 11v2h1v-2zM11.5 11v2h1v-2zM18 11v2h1v-2z',
  add: 'M12 5v14M5 12h14',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
} as const;

export type Sign = keyof typeof PATHS;

export function sign(name: Sign): SVGSVGElement {
  const holder = document.createElement('span');
  const svg = draw(holder, 'svg', { viewBox: '0 0 24 24', class: 'sign', 'aria-hidden': 'true', focusable: 'false' });
  draw(svg, 'path', { d: PATHS[name] });
  return svg;
}
