import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// jsdom has no layout, so the rules a phone and a narrow desktop depend on are pinned here as CSS invariants (the
// measured check at 390/720/960/1280/1440 px is in docs/verification.md).
const base = readFileSync(join(import.meta.dirname, 'base.css'), 'utf8');
const app = readFileSync(join(import.meta.dirname, 'app.css'), 'utf8');

/** The declarations of `selector { ... }` at the top level of `css` (outside every media block). */
function topRules(css: string, selector: string): string[] {
  const out: string[] = [];
  const media = /@media[^{]+\{/g;
  const blocks: [number, number][] = [];
  let match: RegExpExecArray | null;
  while ((match = media.exec(css)) !== null) {
    let level = 1;
    let i = media.lastIndex;
    for (; i < css.length && level > 0; i++) level += css[i] === '{' ? 1 : css[i] === '}' ? -1 : 0;
    blocks.push([match.index, i]);
  }
  const rule = new RegExp(`(?:^|[}\\s,])${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'g');
  while ((match = rule.exec(css)) !== null) {
    const at = match.index;
    if (!blocks.some(([from, to]) => at > from && at < to)) out.push(match[1] as string);
  }
  return out;
}

/** The declarations of every `selector { ... }` inside the media blocks whose query contains `query`. */
function rulesIn(css: string, query: string, selector: string): string[] {
  const out: string[] = [];
  const media = /@media\s*([^{]+)\{/g;
  let match: RegExpExecArray | null;
  while ((match = media.exec(css)) !== null) {
    if (!match[1]!.includes(query)) continue;
    let depth = 1;
    let i = media.lastIndex;
    for (; i < css.length && depth > 0; i++) depth += css[i] === '{' ? 1 : css[i] === '}' ? -1 : 0;
    const body = css.slice(media.lastIndex, i - 1);
    const rule = new RegExp(`(?:^|[}\\s,])${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'g');
    let found: RegExpExecArray | null;
    while ((found = rule.exec(body)) !== null) out.push(found[1]!);
  }
  return out;
}

describe('the tabs on a phone and from 720 px', () => {
  it('make the phone bar four (首页、事项、应用、更多), the other three hidden there and shown from 720 px', () => {
    expect(topRules(base, '.tabs').join('\n')).toMatch(/grid-template-columns:\s*repeat\(4,\s*1fr\)/);
    expect(topRules(base, '.tab-secondary').join('\n')).toMatch(/display:\s*none/);
    expect(rulesIn(base, 'min-width: 720px', '.tab-secondary').join('\n')).toMatch(/display:\s*flex/);
    expect(base).toMatch(/@media \(min-width: 720px\) \{[^@]*\.tab-more,\s*\.tab-menu \{\s*display:\s*none;/);
  });

  it('never break a tab label inside a word, and keep the brand from being squeezed under the tabs', () => {
    expect(rulesIn(base, 'min-width: 720px', '.tab').join('\n')).toMatch(/white-space:\s*nowrap/);
    expect(base).toMatch(/\.brand\s*\{[^}]*flex:\s*none/);
  });
});

describe('words and numbers that must not break', () => {
  it('keeps a level word, a time and a number whole', () => {
    expect(topRules(base, '.level-word').join('\n')).toMatch(/white-space:\s*nowrap/);
    expect(topRules(base, '.nowrap').join('\n')).toMatch(/white-space:\s*nowrap/);
    expect(topRules(base, '.row-at').join('\n')).toMatch(/white-space:\s*nowrap/);
    expect(app).toMatch(/\.breakdown-value\s*\{[^}]*flex:\s*none;[^}]*white-space:\s*nowrap/);
  });
});

describe('the base components on a phone', () => {
  it('turn a table into label and value rows, never a sideways scroll', () => {
    expect(rulesIn(base, 'max-width: 719px', '.table td::before').join('\n')).toMatch(/content:\s*attr\(data-label\)/);
    expect(rulesIn(base, 'max-width: 719px', '.table tr').join('\n')).toMatch(/display:\s*block/);
  });

  it('wrap a few actions evenly, two to a row, never one left alone', () => {
    expect(topRules(base, '.btn-grid').join('\n')).toMatch(
      /grid-template-columns:\s*repeat\(auto-fill,\s*minmax\(min\(100%,\s*128px\),\s*1fr\)\)/,
    );
  });

  it('put the two columns of a wide page into one on a phone, in the same order', () => {
    expect(topRules(base, '.cols').join('\n')).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(rulesIn(base, 'min-width: 960px', '.cols').join('\n')).toMatch(
      /grid-template-columns:\s*minmax\(0,\s*1\.2fr\)\s*minmax\(0,\s*1fr\)/,
    );
  });
});

describe('the PR21 polish (screens/h21)', () => {
  it("draws the daily chart's labels at the page's own small size, on a plot as tall on a phone as it is readable", () => {
    for (const selector of ['.usage-xtick', '.usage-ytick'])
      expect(topRules(app, selector).join('\n')).toMatch(/font-size:\s*var\(--text-xs\)/);
    expect(topRules(app, '.usage-plot').join('\n')).toMatch(/height:\s*1[6-9]\dpx/);
    expect(rulesIn(app, 'min-width: 720px', '.usage-plot').join('\n')).toMatch(/height:\s*2\d\dpx/);
    // The last day's label ends at the plot's right edge, never past it.
    expect(topRules(app, '.usage-xtick-end').join('\n')).toMatch(/translateX\(-100%\)/);
    expect(topRules(app, '.usage-legend li').join('\n')).toMatch(/white-space:\s*nowrap/);
  });

  it('never starts a wrapped line of facts with its separator, and keeps the whole focus ring', () => {
    expect(topRules(base, '.dots-wrap').join('\n')).toMatch(/overflow:\s*hidden/);
    // The ring reaches 4px out (2px outline, 2px offset): the clip sits that far out.
    expect(topRules(base, '.dots-wrap').join('\n')).toMatch(/padding:\s*var\(--space-1\)/);
    expect(topRules(base, '.dots').join('\n')).toMatch(/margin-left:\s*-1em/);
    expect(topRules(base, '.dots > li::before').join('\n')).toMatch(/left:\s*0/);
  });

  it('keeps a card head on one line: the title wraps beside its pill, the pill never drops below it', () => {
    expect(topRules(base, '.card-head').join('\n')).not.toMatch(/flex-wrap:\s*wrap/);
    expect(base).toMatch(/\.card-head > \.pill,\s*\.card-head > \.cluster \{\s*flex:\s*none;/);
    expect(topRules(app, '.flow-head').join('\n')).not.toMatch(/flex-wrap:\s*wrap/);
    expect(topRules(app, '.btn.btn-toggle').join('\n')).toMatch(/flex:\s*none/);
  });

  it('says 数据 before the data age on a phone too, and shows a focus ring only for the keyboard', () => {
    expect(base).not.toMatch(/\.top-age-word\s*\{\s*display:\s*none/);
    expect(base).not.toMatch(/\.tab-menu a:focus\b(?!-visible)/);
    expect(base).toMatch(/:focus-visible \{/);
  });

  it("shows 应用's descriptions on a phone too, two lines at most, and gives a small card's chevron to its name there", () => {
    expect(topRules(base, '.card-desc').join('\n')).toMatch(/-webkit-line-clamp:\s*2/);
    expect(topRules(base, '.card-desc').join('\n')).not.toMatch(/display:\s*none/);
    expect(rulesIn(base, 'min-width: 720px', '.card-desc').join('\n')).toMatch(/display:\s*block/);
    expect(rulesIn(base, 'max-width: 719px', 'a.card-link.card-compact > .chevron').join('\n')).toMatch(
      /display:\s*none/,
    );
  });
});

describe('the small items after the join (STACK「第三波 C/D/E 完成」)', () => {
  it('wraps the parts of a line whole, dropping the "·" that would start or end a line, and keeps the focus ring', () => {
    expect(topRules(base, '.parts').join('\n')).toMatch(/overflow:\s*hidden/);
    expect(topRules(base, '.parts').join('\n')).toMatch(/padding:\s*var\(--space-1\)/);
    expect(topRules(base, '.parts-row').join('\n')).toMatch(/margin-left:\s*-1em/);
    expect(topRules(base, '.part').join('\n')).toMatch(/word-break:\s*keep-all/);
    expect(topRules(base, '.part::before').join('\n')).toMatch(/left:\s*0/);
  });

  it('keeps a quota row level, its amount on one line, and a margin right of the daily chart', () => {
    expect(topRules(app, '.quota').join('\n')).toMatch(/align-content:\s*flex-start/);
    expect(topRules(app, '.quota-meta').join('\n')).toMatch(/flex:\s*1 1 auto/);
    expect(topRules(app, '.usage-chart').join('\n')).toMatch(/padding:\s*0 var\(--space-3\) 0 4\.5em/);
  });

  it("puts a flow's 已监测 n/m on its own line on a phone", () => {
    expect(rulesIn(app, 'max-width: 719px', '.flow-coverage').join('\n')).toMatch(/flex-basis:\s*100%/);
  });

  it('wraps long timeline pills instead of overflowing sideways on a phone', () => {
    const timelinePill = topRules(base, '.rows-timeline .pill').join('\n');
    expect(timelinePill).toMatch(/white-space:\s*normal/);
    expect(timelinePill).toMatch(/min-width:\s*0/);
    expect(timelinePill).toMatch(/overflow-wrap:\s*anywhere/);
  });
});
