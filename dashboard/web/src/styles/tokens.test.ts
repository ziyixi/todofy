import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// The design tokens (tokens.css) measured as WCAG 2.1 contrast: every word colour reaches 4.5:1 on each ground it is
// written on, every status shape 3:1 (a non-text mark, always beside its word), and Home has one, light, scheme.
const here = import.meta.dirname
const tokens = readFileSync(join(here, 'tokens.css'), 'utf8')
const colours = Object.fromEntries([...tokens.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-f]{6})\b/g)].map((match) => [match[1] as string, match[2] as string]))

function luminance(hex: string): number {
  const channel = (offset: number) => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
}

function contrast(foreground: string, background: string): number {
  const fg = colours[foreground]
  const bg = colours[background]
  if (fg === undefined || bg === undefined) throw new Error(`no token --${fg === undefined ? foreground : background}`)
  const [light, dark] = [luminance(fg), luminance(bg)].sort((a, b) => b - a) as [number, number]
  return (light + 0.05) / (dark + 0.05)
}

const GROUNDS = ['surface', 'bg', 'surface-2']

describe('design tokens', () => {
  it('give every word colour 4.5:1 on the page, a card and a quiet panel', () => {
    for (const word of ['fg', 'fg-2', 'muted', 'accent', 'accent-fg', 'ok-text', 'warn-text', 'danger-text', 'info-text']) {
      for (const ground of GROUNDS) expect(contrast(word, ground), `--${word} on --${ground}`).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('give every status shape 3:1 on the page and a card', () => {
    for (const shape of ['ok', 'warn', 'danger', 'info', 'neutral']) {
      for (const ground of ['surface', 'bg']) expect(contrast(shape, ground), `--${shape} on --${ground}`).toBeGreaterThanOrEqual(3)
    }
  })

  it('keep a pill, a notice, a pressed button and a primary button readable', () => {
    for (const tone of ['ok', 'warn', 'danger', 'info']) {
      expect(contrast(`${tone}-text`, `${tone}-bg`), `${tone} pill`).toBeGreaterThanOrEqual(4.5)
      expect(contrast('fg', `${tone}-bg`), `text in a ${tone} notice`).toBeGreaterThanOrEqual(4.5)
    }
    expect(contrast('accent-fg', 'accent-bg')).toBeGreaterThanOrEqual(4.5)
    expect(contrast('on-accent', 'accent')).toBeGreaterThanOrEqual(4.5)
    expect(contrast('on-accent', 'danger')).toBeGreaterThanOrEqual(4.5)
  })

  it("give every entry's icon 3:1 on its chip", () => {
    for (const accent of ['blue', 'green', 'teal', 'rose', 'violet', 'slate', 'amber']) {
      expect(contrast(`accent-${accent}-fg`, `accent-${accent}-bg`), accent).toBeGreaterThanOrEqual(3)
    }
  })

  it('have one light scheme: no dark tokens, no dark media query anywhere', () => {
    expect(tokens).toMatch(/color-scheme:\s*light;/)
    for (const file of ['tokens.css', 'base.css', 'app.css']) {
      expect(readFileSync(join(here, file), 'utf8'), file).not.toMatch(/prefers-color-scheme/)
    }
    expect(readFileSync(join(here, '..', '..', 'index.html'), 'utf8')).toMatch(/<meta name="color-scheme" content="light" \/>/)
  })
})
