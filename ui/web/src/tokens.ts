/**
 * The design tokens as data, read from @ziyixi/ui-tokens' own stylesheet at build time: the foundation pages list
 * them with their values, and the site's pointer switch reuses the stylesheet's own touch values on an element
 * (tokens.css only applies them from a media query).
 */
import { contrast, parseTokens, resolveToken } from '@ziyixi/ui-tokens';
import source from '@ziyixi/ui-tokens/tokens.css?raw';

/** Each set by custom property name without its leading `--` (`pc-bg`), as @ziyixi/ui-tokens' parseTokens reads it. */
export interface TokenSets {
  /** Every token's value (the first `:root` rule). */
  base: Record<string, string>;
  /** The touch screen's larger controls. */
  touch: Record<string, string>;
  /** Dense pages. */
  compact: Record<string, string>;
}

/** The custom properties of the first `:root` rule inside `@media <query>`. */
export function mediaTokens(css: string, query: string): Record<string, string> {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const start = text.indexOf(`@media ${query}`);
  if (start < 0) return {};
  const rule = /:root[^{]*\{([^{}]*)\}/.exec(text.slice(start));
  const tokens: Record<string, string> = {};
  for (const declaration of (rule?.[1] ?? '').matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    tokens[declaration[1] as string] = (declaration[2] as string).trim().replace(/\s+/g, ' ');
  }
  return tokens;
}

export function tokenSets(css: string): TokenSets {
  return {
    base: parseTokens(css),
    touch: mediaTokens(css, '(pointer: coarse)'),
    compact: parseTokens(css, "[data-density='compact']"),
  };
}

export const TOKENS: TokenSets = tokenSets(source);

function declarations(tokens: Record<string, string>): string {
  return Object.entries(tokens)
    .map(([name, value]) => `--${name}: ${value};`)
    .join(' ');
}

/**
 * The stylesheet behind the site's switch: `data-pointer="touch"` / `"mouse"` gives an element the control sizes of
 * either pointer. Values come from tokens.css only, so the switch shows exactly what an app shows.
 */
export function switchStyles(sets: TokenSets): string {
  const mouse = Object.fromEntries(Object.keys(sets.touch).map((name) => [name, sets.base[name] ?? '']));
  return [
    `[data-pointer='touch'] { ${declarations(sets.touch)} }`,
    `[data-pointer='mouse'] { ${declarations(mouse)} }`,
  ].join('\n');
}

/** A token's value as written (`bg` → `var(--pc-paper-2)`), by its name without `--pc-`. */
export function token(name: string, set: keyof TokenSets = 'base', sets: TokenSets = TOKENS): string | undefined {
  return sets[set][`pc-${name}`];
}

/** A token's value with references followed (`var(--pc-paper-2)` → `#f3f1ec`), or null if it has none. */
export function tokenValue(name: string, sets: TokenSets = TOKENS): string | null {
  try {
    return resolveToken(`pc-${name}`, sets.base);
  } catch {
    return null;
  }
}

/** The contrast of two token values when both are plain #rrggbb colours, else null. */
export function ratio(foreground: string | null, background: string | null): number | null {
  const hex = /^#[0-9a-f]{6}$/i;
  if (foreground === null || background === null || !hex.test(foreground) || !hex.test(background)) return null;
  return contrast(foreground, background);
}

/** Every token name of a prefix without `--pc-`, in the stylesheet's order (`text-` → text-xs, text-s, …). */
export function namesWithPrefix(prefix: string, sets: TokenSets = TOKENS): string[] {
  return Object.keys(sets.base)
    .filter((name) => name.startsWith(`pc-${prefix}`))
    .map((name) => name.slice('pc-'.length));
}
