import { describe, expect, it, vi } from 'vitest';
import { setting } from '../device.ts';
import { forgetFiles } from '../text.ts';
import { lakeText } from '../test/library.ts';
import { serve } from '../test/server.ts';
import type { Geometry } from './geometry.ts';
import { lay, sheetOf } from './sheet.ts';

async function text(...rows: string[]): Promise<HTMLElement> {
  forgetFiles();
  serve({ [`GET /files/${lakeText.id}/2/c/0.json`]: rows });
  return (await sheetOf(lakeText, 0)).text;
}

describe('a chapter on its sheet', () => {
  it('sets code line by line, indented as it is, with its colours', async () => {
    const set = await text('<pre id="b1"><code><b class="k">if</b> x:\n    <i class="k">pass</i>\n\nend</code></pre>');
    const lines = [...set.querySelectorAll<HTMLElement>('.l')];
    expect(lines.map((line) => line.textContent)).toEqual(['if x:\n', '    pass\n', '\n', 'end\n']);
    expect(lines.map((line) => line.style.getPropertyValue('--in'))).toEqual(['0', '4', '0', '0']);
    expect(set.querySelectorAll('.l > i.k')).toHaveLength(2);
  });

  it('keeps where the next page begins inside code', async () => {
    const set = await text('<pre id="b1" data-p="3"><code>one\ntw<a class="pg" data-p="4"></a>o</code></pre>');
    expect(set.querySelectorAll('.l')[1]?.innerHTML).toBe('tw<a class="pg" data-p="4"></a>o\n');
  });

  it('tells pictures their shape before they arrive', async () => {
    const set = await text(
      '<p id="b1"><img src="f/a.webp" width="300" height="200" alt=""></p>',
      '<img src="f/b.webp">',
    );
    const shapes = [...set.querySelectorAll('img')].map((image) => image.style.getPropertyValue('--ratio'));
    expect(shapes).toEqual(['1.5000', '']);
  });

  it('moves footnotes to the end of the chapter', async () => {
    const set = await text('<aside class="fn" id="b1">note</aside>', '<p id="b2">text</p>');
    expect([...set.children].map(({ tagName, className }) => `${tagName} ${className}`.trim())).toEqual([
      'P',
      'SECTION notes',
      'SPAN end',
    ]);
  });

  it('has paper under every page of the chapter, which pictures blend with', async () => {
    forgetFiles();
    serve({ [`GET /files/${lakeText.id}/2/c/0.json`]: ['<p id="b1">text</p>'] });
    const leaf = await sheetOf(lakeText, 0);
    const end = leaf.text.querySelector('.end');
    const flat: Geometry = {
      w: 400,
      h: 700,
      cols: 1,
      side: 20,
      top: 40,
      upright: false,
      columnW: 360,
      textH: 600,
      step: 400,
    };
    vi.spyOn(end as Element, 'getBoundingClientRect').mockReturnValue(new DOMRect(830, 1450, 1, 1));
    const paper = (): string[] => ['--across', '--down'].map((side) => leaf.sheet.style.getPropertyValue(side));
    lay(leaf, 'en', setting(), flat);
    expect([leaf.pages, ...paper()]).toEqual([3, '3', '1']);
    lay(leaf, 'zh', setting(), { ...flat, upright: true, step: 700 });
    expect([leaf.pages, ...paper()]).toEqual([3, '1', '3']);
  });
});
