import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { contrast, HUES, MARKET, parseTokens, resolveToken, SERIES, TONES } from '../src/index.ts';

// tokens.css measured as WCAG 2.1 contrast, and kept equal to the constants code uses.
const css = readFileSync(join(import.meta.dirname, '..', 'src', 'tokens.css'), 'utf8');
const tokens = parseTokens(css);
const colour = (name: string) => resolveToken(name, tokens);
const ratio = (foreground: string, background: string) => contrast(colour(foreground), colour(background));

const GROUNDS = ['pc-bg', 'pc-surface', 'pc-surface-2'];

describe('shared design tokens', () => {
  it('give every word colour 4.5:1 on the page, a card and a quiet panel', () => {
    const words = [
      'pc-fg',
      'pc-fg-2',
      'pc-muted',
      'pc-subtle',
      'pc-accent',
      'pc-accent-fg',
      'pc-gain',
      'pc-loss',
      ...TONES.map((tone) => `pc-${tone}`),
    ];
    for (const word of words) {
      for (const ground of GROUNDS) expect(ratio(word, ground), `--${word} on --${ground}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('give every status mark 3:1 on the page and a card', () => {
    for (const mark of [...TONES.map((tone) => `pc-${tone}-mark`), 'pc-neutral-mark', 'pc-focus']) {
      for (const ground of ['pc-surface', 'pc-bg'])
        expect(ratio(mark, ground), `--${mark} on --${ground}`).toBeGreaterThanOrEqual(3);
    }
  });

  it('keep a pill, a notice, a selected row and a primary button readable', () => {
    for (const tone of TONES) {
      expect(ratio(`pc-${tone}`, `pc-${tone}-bg`), `${tone} pill`).toBeGreaterThanOrEqual(4.5);
      expect(ratio('pc-fg', `pc-${tone}-bg`), `text in a ${tone} notice`).toBeGreaterThanOrEqual(4.5);
    }
    expect(ratio('pc-accent-fg', 'pc-accent-bg')).toBeGreaterThanOrEqual(4.5);
    expect(ratio('pc-fg', 'pc-hover')).toBeGreaterThanOrEqual(4.5);
    expect(ratio('pc-on-accent', 'pc-accent')).toBeGreaterThanOrEqual(4.5);
    expect(ratio('pc-on-accent', 'pc-danger-mark')).toBeGreaterThanOrEqual(4.5);
  });

  it("give every app's icon 3:1 on its chip, with the constants equal to the stylesheet", () => {
    for (const [hue, [ground, icon]] of Object.entries(HUES)) {
      expect(colour(`pc-hue-${hue}-bg`), hue).toBe(ground);
      expect(colour(`pc-hue-${hue}-fg`), hue).toBe(icon);
      expect(contrast(icon, ground), hue).toBeGreaterThanOrEqual(3);
    }
  });

  it('give chart series and the market pair the same values as the stylesheet, each 3:1 on a card', () => {
    SERIES.forEach((value, index) => {
      expect(colour(`pc-series-${index + 1}`)).toBe(value);
      // The last series is a quiet "other" fill drawn with an outline; every other one is a mark on its own.
      if (index < SERIES.length - 1)
        expect(contrast(value, colour('pc-surface')), `series ${index + 1}`).toBeGreaterThanOrEqual(3);
    });
    expect(colour('pc-gain')).toBe(MARKET.gain);
    expect(colour('pc-loss')).toBe(MARKET.loss);
  });

  it('use the primitive palette only inside tokens.css: every semantic colour is a reference to it', () => {
    const primitive = /^pc-(paper|ink|blue|green|amber|red|slate)-\d+$/;
    for (const [name, value] of Object.entries(tokens)) {
      if (primitive.test(name)) expect(value, `--${name}`).toMatch(/^#[0-9a-f]{6}$/);
    }
    for (const name of [
      'pc-bg',
      'pc-surface',
      'pc-fg',
      'pc-muted',
      'pc-subtle',
      'pc-accent',
      'pc-ok',
      'pc-warn',
      'pc-danger',
      'pc-info',
    ]) {
      expect(tokens[name], `--${name}`).toMatch(/^var\(--pc-[a-z]+-\d+\)$/);
    }
  });

  it('name every token --pc-* and declare it once', () => {
    const names = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/^\s*--([a-z0-9-]+)\s*:/gm)].map(
      (match) => match[1] as string,
    );
    for (const name of names) expect(name).toMatch(/^pc-/);
    const rootNames = Object.keys(tokens);
    expect(new Set(rootNames).size).toBe(rootNames.length);
    expect(css.match(/^:root \{/gm)?.length, 'one light :root block').toBe(1);
  });

  it('shrink type and controls in the compact density without new colours', () => {
    const compact = parseTokens(css, "[data-density='compact']");
    expect(compact['pc-text-m']).toBe('0.875rem');
    expect(compact['pc-control-h']).toBe('32px');
    for (const name of Object.keys(compact)) expect(tokens[name], `--${name} has a default`).toBeDefined();
    for (const value of Object.values(compact)) expect(value).not.toMatch(/#/);
  });

  it('stay light unless a page opts in, and offline: no external fonts or URLs', () => {
    expect(css).toMatch(/color-scheme:\s*light;/);
    expect(css.match(/prefers-color-scheme/g)?.length, 'only the opt-in night block').toBe(1);
    expect(css).toMatch(/@media \(prefers-color-scheme: dark\) \{\s*:root\[data-color-scheme='auto'\] \{/);
    expect(css).not.toMatch(/@import|@font-face|url\(/);
  });
});

describe('night scheme', () => {
  const night = parseTokens(css, ":root[data-color-scheme='auto']");
  const dark = (name: string) => resolveToken(name, night, tokens);
  const darkRatio = (foreground: string, background: string) => contrast(dark(foreground), dark(background));

  it('overrides only colours that exist in the light scheme', () => {
    for (const name of Object.keys(night)) expect(tokens[name], `--${name}`).toBeDefined();
    for (const name of ['pc-bg', 'pc-surface', 'pc-fg', 'pc-accent', ...TONES.map((tone) => `pc-${tone}`)])
      expect(night[name], name).toBeDefined();
  });

  it('gives every word colour 4.5:1 and every mark 3:1 on the night grounds', () => {
    const words = [
      'pc-fg',
      'pc-fg-2',
      'pc-muted',
      'pc-subtle',
      'pc-accent',
      'pc-accent-fg',
      'pc-gain',
      'pc-loss',
      ...TONES.map((tone) => `pc-${tone}`),
    ];
    for (const word of words) {
      for (const ground of GROUNDS)
        expect(darkRatio(word, ground), `--${word} on --${ground}`).toBeGreaterThanOrEqual(4.5);
    }
    for (const mark of [...TONES.map((tone) => `pc-${tone}-mark`), 'pc-neutral-mark', 'pc-focus']) {
      for (const ground of ['pc-surface', 'pc-bg'])
        expect(darkRatio(mark, ground), `--${mark} on --${ground}`).toBeGreaterThanOrEqual(3);
    }
  });

  it('keeps pills, notices, selection, the primary button and chips readable at night', () => {
    for (const tone of TONES) {
      expect(darkRatio(`pc-${tone}`, `pc-${tone}-bg`), `${tone} pill`).toBeGreaterThanOrEqual(4.5);
      expect(darkRatio('pc-fg', `pc-${tone}-bg`), `text in a ${tone} notice`).toBeGreaterThanOrEqual(4.5);
    }
    expect(darkRatio('pc-accent-fg', 'pc-accent-bg')).toBeGreaterThanOrEqual(4.5);
    expect(darkRatio('pc-fg', 'pc-hover')).toBeGreaterThanOrEqual(4.5);
    expect(darkRatio('pc-on-accent', 'pc-accent')).toBeGreaterThanOrEqual(4.5);
    for (const hue of Object.keys(HUES))
      expect(darkRatio(`pc-hue-${hue}-fg`, `pc-hue-${hue}-bg`), hue).toBeGreaterThanOrEqual(3);
    for (let index = 1; index < SERIES.length; index++)
      expect(darkRatio(`pc-series-${index}`, 'pc-surface'), `series ${index}`).toBeGreaterThanOrEqual(3);
  });
});

describe('token helpers', () => {
  it('follow references across stylesheets and refuse loops and gaps', () => {
    const app = parseTokens(':root { --accent: var(--pc-accent); --loop: var(--loop); }');
    expect(resolveToken('--accent', app, tokens)).toBe('#2b5c8a');
    expect(() => resolveToken('loop', app)).toThrow(/circular/);
    expect(() => resolveToken('missing', app)).toThrow(/no token/);
  });

  it('measure contrast like WCAG', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrast('#ffffff', '#ffffff')).toBe(1);
    expect(() => contrast('red', '#ffffff')).toThrow(/#rrggbb/);
  });
});
