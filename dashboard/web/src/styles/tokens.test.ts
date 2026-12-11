import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { contrast as ratio, parseTokens, resolveToken } from '@ziyixi/ui-tokens';
import { describe, expect, it } from 'vitest';

// The design tokens (tokens.css, each a reference to the shared @ziyixi/ui-tokens) measured as WCAG 2.1 contrast:
// every word colour reaches 4.5:1 on each ground it is written on, every status shape 3:1 (a non-text mark, always
// beside its word), in the light scheme and in the shared night scheme the page opts in to.
const here = import.meta.dirname;
const tokens = readFileSync(join(here, 'tokens.css'), 'utf8');
const home = parseTokens(tokens);
const shared = readFileSync(createRequire(import.meta.url).resolve('@ziyixi/ui-tokens/tokens.css'), 'utf8');
const light = parseTokens(shared);
const SCHEMES = [
  ['light', light],
  ['night', { ...light, ...parseTokens(shared, ":root[data-color-scheme='auto']") }],
] as const;

const GROUNDS = ['surface', 'bg', 'surface-2'];

describe.each(SCHEMES)('design tokens (%s)', (_scheme, pc) => {
  function contrast(foreground: string, background: string): number {
    return ratio(resolveToken(foreground, home, pc), resolveToken(background, home, pc));
  }

  it('give every word colour 4.5:1 on the page, a card and a quiet panel', () => {
    for (const word of [
      'fg',
      'fg-2',
      'muted',
      'accent',
      'accent-fg',
      'ok-text',
      'warn-text',
      'danger-text',
      'info-text',
    ]) {
      for (const ground of GROUNDS)
        expect(contrast(word, ground), `--${word} on --${ground}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('give every status shape 3:1 on the page and a card', () => {
    for (const shape of ['ok', 'warn', 'danger', 'info', 'neutral']) {
      for (const ground of ['surface', 'bg'])
        expect(contrast(shape, ground), `--${shape} on --${ground}`).toBeGreaterThanOrEqual(3);
    }
  });

  it('keep a pill, a notice, a pressed button and a primary button readable', () => {
    for (const tone of ['ok', 'warn', 'danger', 'info']) {
      expect(contrast(`${tone}-text`, `${tone}-bg`), `${tone} pill`).toBeGreaterThanOrEqual(4.5);
      expect(contrast('fg', `${tone}-bg`), `text in a ${tone} notice`).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast('accent-fg', 'accent-bg')).toBeGreaterThanOrEqual(4.5);
    expect(contrast('on-accent', 'accent')).toBeGreaterThanOrEqual(4.5);
    expect(contrast('on-accent', 'danger')).toBeGreaterThanOrEqual(4.5);
  });

  it("give every entry's icon 3:1 on its chip", () => {
    for (const accent of ['blue', 'green', 'teal', 'rose', 'violet', 'slate', 'amber']) {
      expect(contrast(`accent-${accent}-fg`, `accent-${accent}-bg`), accent).toBeGreaterThanOrEqual(3);
    }
  });

  it('name only shared tokens: every Home token is a reference to an existing --pc-* value', () => {
    for (const [name, value] of Object.entries(home)) {
      expect(value, `--${name}`).toMatch(/^var\(--pc-[a-z0-9-]+\)$/);
      expect(() => resolveToken(name, home, pc), `--${name}`).not.toThrow();
    }
  });
});

describe('schemes', () => {
  it('follow the system through the shared night scheme, with no dark values of their own', () => {
    expect(tokens).not.toMatch(/^\s*color-scheme:/m);
    for (const file of ['tokens.css', 'base.css', 'app.css']) {
      expect(readFileSync(join(here, file), 'utf8'), file).not.toMatch(/prefers-color-scheme/);
    }
    const page = readFileSync(join(here, '..', '..', 'index.html'), 'utf8');
    expect(page).toMatch(/<html lang="zh-CN" data-color-scheme="auto">/);
    expect(page).toMatch(/<meta name="color-scheme" content="light dark" \/>/);
  });
});
