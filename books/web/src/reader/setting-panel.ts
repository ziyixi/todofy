/** How the pages are set on this device: letters, lines, margins, typeface and paper. */
import { button, el, kitButton, segmented } from '@ziyixi/ui-dom';
import { changeSetting, LINES, setting, SIZES, type Paper, type Setting } from '../device.ts';
import { clamp } from '../text.ts';
import { isChinese } from './geometry.ts';
import type { PanelContext } from './panels.ts';

export const PAPERS: Readonly<Record<Paper, string>> = { white: '白纸', warm: '暖纸', straw: '米黄', leaf: '淡绿' };

function row(name: string, ...controls: Node[]): HTMLElement {
  return el('div', { class: 'setting-row' }, el('span', {}, name), el('div', {}, ...controls));
}

export function settingPanel({ reader, again }: PanelContext): HTMLElement {
  const now = setting();
  const chinese = isChinese(reader.text.lang);
  const change = (values: Partial<Setting>): void => {
    changeSetting(values);
    reader.frame.root.dataset['paper'] = setting().paper;
    reader.relay();
    again();
  };
  const step = (
    [less, more]: readonly [Node | string, Node | string],
    name: string,
    [value, by, bounds]: readonly [number, number, { readonly from: number; readonly to: number }],
    set: (value: number) => void,
  ): Node[] => {
    const to = (next: number) => () => set(Math.round(clamp(next, bounds.from, bounds.to) * 10) / 10);
    return [
      kitButton(less, to(value - by), { 'aria-label': `${name}小一点`, disabled: value <= bounds.from }),
      el('output', {}, by < 1 ? value.toFixed(1) : String(value)),
      kitButton(more, to(value + by), { 'aria-label': `${name}大一点`, disabled: value >= bounds.to }),
    ];
  };
  const papers = el(
    'div',
    { class: 'papers', role: 'group', 'aria-label': '纸色' },
    ...(Object.entries(PAPERS) as [Paper, string][]).map(([paper, name]) =>
      button(name, () => change({ paper }), {
        class: 'paper',
        'data-paper': paper,
        'aria-pressed': String(paper === now.paper),
      }),
    ),
  );
  const letters = [el('small', {}, 'A'), el('b', {}, 'A')] as const;
  return el(
    'div',
    { class: 'settings' },
    row('字号', ...step(letters, '字', [now.size, 1, SIZES], (size) => change({ size }))),
    row('行距', ...step(['−', '+'], '行距', [now.line, 0.1, LINES], (line) => change({ line }))),
    row(
      '页边',
      segmented<Setting['margin']>(
        '页边',
        [
          [0, '窄'],
          [1, '适中'],
          [2, '宽'],
        ],
        now.margin,
        (margin) => change({ margin }),
      ),
    ),
    row(
      '字体',
      segmented<Setting['face']>(
        '字体',
        [
          ['serif', chinese ? '宋体' : '衬线'],
          ['sans', chinese ? '黑体' : '无衬线'],
        ],
        now.face,
        (face) => change({ face }),
      ),
    ),
    row('纸色', papers),
    chinese
      ? row(
          '方向',
          segmented<boolean>(
            '方向',
            [
              [false, '横排'],
              [true, '竖排'],
            ],
            now.upright,
            (upright) => change({ upright }),
          ),
        )
      : row(
          '右边',
          segmented<boolean>(
            '右边',
            [
              [false, '自然'],
              [true, '对齐'],
            ],
            now.justify,
            (justify) => change({ justify }),
          ),
        ),
  );
}
