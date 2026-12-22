import { describe, expect, it } from 'vitest';
import { forgetFiles } from '../text.ts';
import { lakeText } from '../test/library.ts';
import { serve } from '../test/server.ts';
import { sheetOf } from './sheet.ts';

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
});
