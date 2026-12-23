import { describe, expect, it } from 'vitest';
import { wordsOf } from './words.ts';

describe('the words of a saved reading', () => {
  it('writes a link as its words, whatever its address holds', () => {
    expect(wordsOf('[Get Editor 4.2](https://a.example.com/get/editor-42/)')).toBe('Get Editor 4.2');
    expect(wordsOf('See [Tea (drink)](https://a.example.com/Tea_(drink)) (new)')).toBe('See Tea (drink) (new)');
    expect(wordsOf('[Odd](https://a.example.com/a(b) end')).toBe('Odd end');
    expect(wordsOf('Tea[[1]](https://a.example.com/#n1) and [[b]](https://a.example.com/b)')).toBe('Tea[1] and [b]');
  });

  it('leaves pictures out, also one inside a link', () => {
    expect(wordsOf('![Logo 7](https://a.example.com/7.png)3,900 yuan')).toBe('3,900 yuan');
    expect(wordsOf('[![A [b] c](https://a.example.com/i.png) Read on](https://a.example.com/on)')).toBe('Read on');
    expect(wordsOf('![Logo](https://a.example.com/7.png)')).toBe('');
  });

  it('leaves out the marks of headings, lists, tables and code, on one line', () => {
    expect(wordsOf('## 3,900 yuan\n\n- one\n- two')).toBe('3,900 yuan one two');
    expect(wordsOf('| Name | Price |\n| --- | --- |\n\n| Tea | ¥5 |')).toBe('Name Price Tea ¥5');
    expect(wordsOf('```\nnpm  install\n```')).toBe('npm install');
    expect(wordsOf('## ![Logo](https://a.example.com/7.png)\n\n- \n- two')).toBe('two');
  });

  it("keeps the page's own brackets and signs", () => {
    expect(wordsOf('a [b] c] [d (e) -5 #3 |x|')).toBe('a [b] c] [d (e) -5 #3 |x|');
    expect(wordsOf('[ open [Read](https://a.example.com/)')).toBe('[ open Read');
    expect(wordsOf('-5 degrees')).toBe('-5 degrees');
    expect(wordsOf('-')).toBe('-');
  });

  // Growth, not a time: a busy machine slows both readings alike. A text four times as long costs about four times as
  // much; were an address of any length read on, it would cost more than ten times as much.
  it('reads a hostile text in time that grows with its length alone', () => {
    const hostile = ['[', '](https://', '](https://a(', '![', '((((', '](https://a(b)'];
    const cost = (length: number) => {
      const started = process.threadCpuUsage();
      for (const piece of hostile) wordsOf(piece.repeat(length / piece.length));
      return process.threadCpuUsage(started).user;
    };
    const short = cost(50_000);
    expect(cost(200_000) / short).toBeLessThan(8);
  });
});
