import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// jsdom has no layout, so the breakpoints are pinned as CSS invariants: at 960 px an issue's record moves under it; at
// 860 px the side-by-side cards stack; at 600 px (phones) the model calls become cards, and nothing needs a horizontal
// page scroll. The feed's cards go by the width beside its list instead. The frame of the other pages is
// @ziyixi/ui-charts's, which tests its own. Screenshots at 1440 and 390 px were checked by eye when the pages were built.
const css = readFileSync(join(import.meta.dirname, '..', 'style.css'), 'utf8');

/** The declarations of every `selector { ... }` block inside the media and container blocks whose query contains `query`. */
function rulesIn(query: string, selector: string): string {
  const out: string[] = [];
  const media = /@(?:media|container)\s*([^{]+)\{/g;
  let match: RegExpExecArray | null;
  while ((match = media.exec(css)) !== null) {
    if (!match[1]!.includes(query)) continue;
    let depth = 1;
    let i = media.lastIndex;
    for (; i < css.length && depth > 0; i++) depth += css[i] === '{' ? 1 : css[i] === '}' ? -1 : 0;
    const body = css.slice(media.lastIndex, i - 1);
    const rule = new RegExp(`(?:^|[}\\s,])${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[,{]([^}]*)\\}`, 'g');
    let found: RegExpExecArray | null;
    while ((found = rule.exec(body)) !== null) out.push(found[1]!);
  }
  return out.join('\n');
}

describe('at 960 px', () => {
  it("moves an issue's record under the issue, so the email keeps its width", () => {
    expect(rulesIn('max-width: 960px', '.issue-layout')).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\)/);
    expect(rulesIn('max-width: 960px', '.reader-rail')).toMatch(/position:\s*static/);
  });
});

describe('at 860 px', () => {
  it('stacks the side-by-side cards', () => {
    expect(rulesIn('max-width: 860px', '.pair')).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\)/);
  });

  it('puts the must-know headlines and reference in one column', () => {
    expect(rulesIn('max-width: 860px', '.must-grid')).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\)/);
  });
});

describe('the feed', () => {
  it('goes by the width it has, not by the page: as many columns as fit, one on a phone', () => {
    expect(css).toMatch(/\.feed-main\s*\{[^}]*container:\s*feed \/ inline-size/);
    expect(css).toMatch(/\.story-grid\s*\{[^}]*repeat\(auto-fill, minmax\(min\(100%, 238px\), 1fr\)\)/);
    expect(rulesIn('feed (width < 492px)', '.lead')).toBe('');
  });
});

describe('at 600 px', () => {
  it('shows each model call as a card instead of a wide table', () => {
    expect(rulesIn('max-width: 600px', '.call-table thead')).toMatch(/display:\s*none/);
    expect(css).toMatch(/\.call-table td::before\s*\{[^}]*content:\s*attr\(data-label\)/);
  });

  it("shows each funnel direction as a card, its counts under their columns' names", () => {
    expect(rulesIn('max-width: 600px', '.funnel-table thead')).toMatch(/display:\s*none/);
    expect(rulesIn('max-width: 600px', '.funnel-table tr')).toMatch(/repeat\(4,/);
    expect(css).toMatch(/\.funnel-table td::before\s*\{[^}]*content:\s*attr\(data-label\)/);
  });

  it('keeps the reader and the email inside the phone: one column of record, a shorter frame', () => {
    expect(rulesIn('max-width: 600px', '.rail')).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\)/);
    expect(rulesIn('max-width: 600px', '.mail-frame')).toMatch(/height:/);
    expect(css).toMatch(/\.mail-frame\s*\{[^}]*width:\s*100%/);
    expect(css).toMatch(/\.mail-text\s*\{[^}]*white-space:\s*pre-wrap/);
  });

  // The tabs are the shared app bar's (@ziyixi/ui-shell); its own test keeps them on one line and scrolling.
  it('keeps every wide block inside the page: tables scroll in their own box', () => {
    expect(css).toMatch(/\.table-scroll\s*\{[^}]*overflow-x:\s*auto/);
    expect(css).toMatch(/\.card\s*\{[^}]*min-width:\s*0/);
  });
});
