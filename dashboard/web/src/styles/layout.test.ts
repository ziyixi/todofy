import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// jsdom has no layout, so the rules a phone and a narrow desktop depend on are pinned here as CSS invariants (the
// measured check at 390/720/960/1280/1440 px is in docs/verification.md).
const base = readFileSync(join(import.meta.dirname, 'base.css'), 'utf8')
const app = readFileSync(join(import.meta.dirname, 'app.css'), 'utf8')

/** The declarations of `selector { ... }` at the top level of `css` (outside every media block). */
function topRules(css: string, selector: string): string[] {
  const out: string[] = []
  const media = /@media[^{]+\{/g
  const blocks: [number, number][] = []
  let match: RegExpExecArray | null
  while ((match = media.exec(css)) !== null) {
    let level = 1
    let i = media.lastIndex
    for (; i < css.length && level > 0; i++) level += css[i] === '{' ? 1 : css[i] === '}' ? -1 : 0
    blocks.push([match.index, i])
  }
  const rule = new RegExp(`(?:^|[}\\s,])${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'g')
  while ((match = rule.exec(css)) !== null) {
    const at = match.index
    if (!blocks.some(([from, to]) => at > from && at < to)) out.push(match[1] as string)
  }
  return out
}

/** The declarations of every `selector { ... }` inside the media blocks whose query contains `query`. */
function rulesIn(css: string, query: string, selector: string): string[] {
  const out: string[] = []
  const media = /@media\s*([^{]+)\{/g
  let match: RegExpExecArray | null
  while ((match = media.exec(css)) !== null) {
    if (!match[1]!.includes(query)) continue
    let depth = 1
    let i = media.lastIndex
    for (; i < css.length && depth > 0; i++) depth += css[i] === '{' ? 1 : css[i] === '}' ? -1 : 0
    const body = css.slice(media.lastIndex, i - 1)
    const rule = new RegExp(`(?:^|[}\\s,])${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'g')
    let found: RegExpExecArray | null
    while ((found = rule.exec(body)) !== null) out.push(found[1]!)
  }
  return out
}

describe('the tabs on a phone and from 720 px', () => {
  it('make the phone bar four (首页、事项、应用、更多), the other three hidden there and shown from 720 px', () => {
    expect(topRules(base, '.tabs').join('\n')).toMatch(/grid-template-columns:\s*repeat\(4,\s*1fr\)/)
    expect(topRules(base, '.tab-secondary').join('\n')).toMatch(/display:\s*none/)
    expect(rulesIn(base, 'min-width: 720px', '.tab-secondary').join('\n')).toMatch(/display:\s*flex/)
    expect(base).toMatch(/@media \(min-width: 720px\) \{[^@]*\.tab-more,\s*\.tab-menu \{\s*display:\s*none;/)
  })

  it('never break a tab label inside a word, and keep the brand from being squeezed under the tabs', () => {
    expect(rulesIn(base, 'min-width: 720px', '.tab').join('\n')).toMatch(/white-space:\s*nowrap/)
    expect(base).toMatch(/\.brand\s*\{[^}]*flex:\s*none/)
  })
})

describe('words and numbers that must not break', () => {
  it('keeps a level word, a time and a number whole', () => {
    expect(topRules(base, '.level-word').join('\n')).toMatch(/white-space:\s*nowrap/)
    expect(topRules(base, '.nowrap').join('\n')).toMatch(/white-space:\s*nowrap/)
    expect(topRules(base, '.row-at').join('\n')).toMatch(/white-space:\s*nowrap/)
    expect(app).toMatch(/\.breakdown-value\s*\{[^}]*flex:\s*none;[^}]*white-space:\s*nowrap/)
  })
})

describe('the base components on a phone', () => {
  it('turn a table into label and value rows, never a sideways scroll', () => {
    expect(rulesIn(base, 'max-width: 719px', '.table td::before').join('\n')).toMatch(/content:\s*attr\(data-label\)/)
    expect(rulesIn(base, 'max-width: 719px', '.table tr').join('\n')).toMatch(/display:\s*block/)
  })

  it('wrap a few actions evenly, two to a row, never one left alone', () => {
    expect(topRules(base, '.btn-grid').join('\n')).toMatch(/grid-template-columns:\s*repeat\(auto-fill,\s*minmax\(min\(100%,\s*128px\),\s*1fr\)\)/)
  })

  it('put the two columns of a wide page into one on a phone, in the same order', () => {
    expect(topRules(base, '.cols').join('\n')).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)/)
    expect(rulesIn(base, 'min-width: 960px', '.cols').join('\n')).toMatch(/grid-template-columns:\s*minmax\(0,\s*1\.2fr\)\s*minmax\(0,\s*1fr\)/)
  })
})
