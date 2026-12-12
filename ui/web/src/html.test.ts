import { describe, expect, it } from 'vitest';
import { formatHtml } from './html.ts';

function stage(markup: string): HTMLDivElement {
  const parser = new DOMParser();
  const root = document.createElement('div');
  root.append(...Array.from(parser.parseFromString(markup, 'text/html').body.childNodes));
  return root;
}

describe('the HTML tab', () => {
  it('indents nested elements and keeps short text on its line', () => {
    const root = stage(
      '<div class="pc-seg" role="group"><button type="button" aria-pressed="true">列表</button></div>',
    );
    expect(formatHtml(root)).toBe(
      ['<div class="pc-seg" role="group">', '  <button type="button" aria-pressed="true">列表</button>', '</div>'].join(
        '\n',
      ),
    );
  });

  it('writes void elements, empty attributes and empty elements plainly', () => {
    const root = stage(
      '<label class="pc-check"><input type="checkbox" checked><span class="pc-check-box"></span></label>',
    );
    expect(formatHtml(root)).toBe(
      [
        '<label class="pc-check">',
        '  <input type="checkbox" checked>',
        '  <span class="pc-check-box"></span>',
        '</label>',
      ].join('\n'),
    );
  });

  it('puts an inline SVG on one line and escapes text and attributes', () => {
    const root = stage(
      '<button title="a &quot;b&quot;"><svg viewBox="0 0 24 24"><path d="M1 1"></path></svg>1 &lt; 2 &amp; 3</button>',
    );
    expect(formatHtml(root)).toBe(
      [
        '<button title="a &quot;b&quot;">',
        '  <svg viewBox="0 0 24 24"><path d="M1 1"/></svg>',
        '  1 &lt; 2 &amp; 3',
        '</button>',
      ].join('\n'),
    );
  });

  it('drops white space between elements', () => {
    expect(formatHtml(stage('  <i></i>\n  <b>x</b>  '))).toBe('<i></i>\n<b>x</b>');
  });
});
