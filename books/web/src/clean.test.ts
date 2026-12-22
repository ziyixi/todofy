import { describe, expect, it } from 'vitest';
import { cleanRows } from './clean.ts';
import { lakeText } from './test/library.ts';

function cleaned(...rows: string[]): string {
  const box = document.createElement('div');
  box.append(cleanRows(rows, lakeText));
  return box.innerHTML;
}

describe('the HTML of a book', () => {
  it('keeps what the converter writes', () => {
    const row = '<p id="b7" data-p="3">A <em>calm</em> <a href="#b9">lake</a><sup class="fn">1</sup></p>';
    expect(cleaned(row)).toBe(row);
    expect(
      cleaned('<figure id="b8"><img src="f/a-1.webp" width="40" height="20" style="--w:12.5em" alt=""></figure>'),
    ).toBe(
      `<figure id="b8"><img src="/files/${lakeText.id}/2/f/a-1.webp" width="40" height="20" style="--w:12.5em" alt=""></figure>`,
    );
  });

  it('takes out what could run, load or restyle anything', () => {
    expect(cleaned('<p onclick="x()">a<script>x()</script></p>')).toBe('<p>a</p>');
    expect(cleaned('<p>a<iframe src="https://example.test"></iframe><svg><a href="#b1">b</a></svg></p>')).toBe(
      '<p>a</p>',
    );
    expect(cleaned('<img src="https://example.test/a.png"><img src="f/../../api.webp">')).toBe('<img><img>');
    expect(cleaned('<p style="position:fixed">a</p><p class="pc-card t">b</p>')).toBe('<p>a</p><p class="t">b</p>');
    expect(cleaned('<a href="javascript:x()">a</a>')).toBe('<a>a</a>');
  });

  it('keeps the words of an element it does not know', () => {
    expect(cleaned('<p>a <blink>b <em>c</em></blink></p>')).toBe('<p>a b <em>c</em></p>');
  });

  it('opens other sites in a window that knows nothing of this one', () => {
    expect(cleaned('<a href="https://example.test/">a</a>')).toBe(
      '<a href="https://example.test/" target="_blank" rel="noopener noreferrer">a</a>',
    );
  });
});
