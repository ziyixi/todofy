import source from '@ziyixi/ui-tokens/tokens.css?raw';
import { describe, expect, it } from 'vitest';
import { mediaTokens, namesWithPrefix, ratio, switchStyles, token, tokenSets, tokenValue } from './tokens.ts';

describe('the token sets', () => {
  const sets = tokenSets(source);

  it('read the values, and the touch and compact replacements, from tokens.css', () => {
    expect(token('bg', 'base', sets)).toBe('var(--pc-paper-2)');
    expect(token('button-h', 'touch', sets)).not.toBe(token('button-h', 'base', sets));
    expect(Object.keys(sets.compact)).toContain('pc-text-s');
  });

  it('follow references to a final value', () => {
    expect(tokenValue('bg', sets)).toBe(tokenValue('paper-2', sets));
    expect(tokenValue('no-such-token', sets)).toBeNull();
  });

  it('measure contrast only between two plain colours', () => {
    expect(ratio('#000000', '#ffffff')).toBeCloseTo(21);
    expect(ratio('rgb(0 0 0 / 50%)', '#ffffff')).toBeNull();
    expect(ratio(null, '#ffffff')).toBeNull();
    // Every word colour reaches 4.5 : 1 on the ground (the site shows these numbers).
    for (const name of ['fg', 'fg-2', 'muted', 'subtle', 'accent']) {
      expect(ratio(tokenValue(name, sets), tokenValue('bg', sets)), name).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('list a scale in the stylesheet order', () => {
    expect(namesWithPrefix('space-', sets)).toEqual([
      'space-1',
      'space-2',
      'space-3',
      'space-4',
      'space-5',
      'space-6',
      'space-7',
    ]);
  });
});

describe('the switch styles', () => {
  it('give an element the touch or mouse values from the stylesheet alone', () => {
    const css = switchStyles(tokenSets(source));
    expect(css).toMatch(/\[data-pointer='touch'\] \{ [^}]*--pc-button-h: 40px;/);
    expect(css).toMatch(/\[data-pointer='mouse'\] \{ [^}]*--pc-button-h: 30px;/);
  });

  it('take the first :root rule inside a media query, ignoring comments', () => {
    const css = '/* a { } */ :root { --x: 1; } @media (pointer: coarse) { /* bigger */ :root { --x: 2; --y: 3px; } }';
    expect(mediaTokens(css, '(pointer: coarse)')).toEqual({ x: '2', y: '3px' });
    expect(mediaTokens(css, '(hover: none)')).toEqual({});
  });
});
