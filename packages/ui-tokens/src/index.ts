/**
 * @ziyixi/ui-tokens: the shared design tokens (tokens.css) for code. Apps import the stylesheet for their pages and
 * this module for SVG/canvas colours and for their own contrast tests. No runtime dependencies.
 */

/** Chart series colours, in order; equal to --pc-series-1..8 in tokens.css. */
export const SERIES = ['#2b5c8a', '#1b6a64', '#b07512', '#9c3450', '#56419a', '#2e8a57', '#6b7688', '#b9ae98'] as const;

/** The market pair (gain green, loss red), equal to --pc-gain and --pc-loss; never used for status. */
export const MARKET = { gain: '#1d7348', loss: '#a8322a' } as const;

/** The identity hues of app.toml entries: [chip ground, icon colour], equal to --pc-hue-<name>-bg/-fg. */
export const HUES = {
  blue: ['#e3ebf5', '#2b5c8a'],
  green: ['#e0efe6', '#1f6b45'],
  teal: ['#dceeec', '#1b6a64'],
  rose: ['#f5e3e8', '#9c3450'],
  violet: ['#eae5f5', '#56419a'],
  slate: ['#e5e8ec', '#46536a'],
  amber: ['#f6ead3', '#855509'],
} as const satisfies Record<string, readonly [string, string]>;

export type Hue = keyof typeof HUES;

/** The status tones every app shares; each has a word colour, a mark, a bar, a ground and a border token. */
export const TONES = ['ok', 'warn', 'danger', 'info'] as const;

export type Tone = (typeof TONES)[number];

/**
 * The custom properties declared in the first rule whose selector is exactly `selector` (default `:root`), by name
 * without the leading `--`. Values are trimmed; comments are ignored.
 */
export function parseTokens(css: string, selector = ':root'): Record<string, string> {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const tokens: Record<string, string> = {};
  for (const rule of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if ((rule[1] ?? '').trim() !== selector) continue;
    for (const declaration of (rule[2] ?? '').matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/g)) {
      tokens[declaration[1] as string] = (declaration[2] as string).trim().replace(/\s+/g, ' ');
    }
    break;
  }
  return tokens;
}

/**
 * A token's final value: follows `var(--name)` references (each `tokens` map may come from a different stylesheet,
 * searched in order) until a value that is not a bare reference. Throws on a missing or circular reference.
 */
export function resolveToken(name: string, ...tokens: Record<string, string>[]): string {
  const seen = new Set<string>();
  let current = name.replace(/^--/, '');
  for (;;) {
    if (seen.has(current)) throw new Error(`circular token --${current}`);
    seen.add(current);
    const value = tokens.map((map) => map[current]).find((candidate) => candidate !== undefined);
    if (value === undefined) throw new Error(`no token --${current}`);
    const reference = /^var\(--([a-z0-9-]+)\)$/.exec(value);
    if (reference === null) return value;
    current = reference[1] as string;
  }
}

function luminance(hex: string): number {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) throw new Error(`not a #rrggbb colour: ${hex}`);
  const channel = (offset: number) => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** WCAG 2.1 contrast ratio of two #rrggbb colours (1 to 21). */
export function contrast(foreground: string, background: string): number {
  const [light, dark] = [luminance(foreground), luminance(background)].sort((a, b) => b - a) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}
