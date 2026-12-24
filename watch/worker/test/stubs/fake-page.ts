/**
 * What the program inside a rendered page (../../page, tested in a real browser there) answers about a page of the fake
 * browser (./browser-state.ts, ../runtime/harness.ts): each test says it, and this plays it as the CDP session
 * browser-page.ts talks to.
 */
import type { BlockKind, Fingerprint, FoundHow, PageBlock, PictureDifference } from '../../src/page-types.ts';

export interface FakeParts {
  /** The watched block; none: the page does not have it (`how` says whether some are like it). */
  readonly block?: { readonly selector: string; readonly text: string; readonly kind?: BlockKind };
  /** How it is found (default: at its selector, or not at all). */
  readonly how?: FoundHow;
  /** Every block, for CapturePage, and which of them the watched one is. */
  readonly blocks?: readonly PageBlock[];
  readonly found?: readonly number[];
  /** The block's picture as a shade from 0 to 100: two pictures differ by as many percent. */
  readonly shade?: number;
  /** The share of the picture that moves by itself. */
  readonly moving?: number;
  /** The answer's content type (default: HTML). */
  readonly type?: string;
  /** The browser would save the answer: it aborts the navigation once that came. */
  readonly saved?: boolean;
}

const base = { v: 1, id: '', cls: [], head: '', next: '', fs: 16, w: 0.2, h: 24, x: 0.5, y: 0.1 } as const;

/** A fingerprint as the program makes them. */
export function printOf(kind: BlockKind, label: string, text: string, tag = 'P'): Fingerprint {
  const labels = label === '' ? [] : [{ t: label, raw: label, d: 1 }];
  return { ...base, kind, tag, text, shape: text.replace(/\d[\d,.]*/g, '0'), labels, name: text };
}

/** The shade of a picture this file made, from its base64. */
const shadeOf = (jpeg: string): number => atob(jpeg).charCodeAt(2);

export class FakePage {
  private readonly parts: FakeParts;
  private readonly html: string;

  constructor(parts: FakeParts, html: string) {
    this.parts = parts;
    this.html = html;
  }

  /** The three CDP methods browser-page.ts uses. */
  send(method: string, params: { readonly expression?: string } = {}): Promise<unknown> {
    if (method === 'Page.getFrameTree') return Promise.resolve({ frameTree: { frame: { id: 'main' } } });
    if (method === 'Page.createIsolatedWorld') return Promise.resolve({ executionContextId: 1 });
    if (method !== 'Runtime.evaluate') return Promise.reject(new Error(`unexpected ${method}`));
    return Promise.resolve({ result: { value: this.evaluate(params.expression ?? '') } });
  }

  picture(): Uint8Array {
    return Uint8Array.of(0xff, 0xd8, this.parts.shade ?? 0, 0xff, 0xd9);
  }

  private evaluate(expression: string): unknown {
    const call = /^watchPage\.(\w+)\((.*)\)$/s.exec(expression);
    if (call !== null) {
      const args = JSON.parse(`[${call[2] ?? ''}]`) as unknown[];
      if (call[1] === 'find') return this.find(args[0] as Fingerprint);
      if (call[1] === 'list') return this.list();
      if (call[1] === 'compare') return this.compare(args[1] as readonly string[]);
      return undefined;
    }
    if (expression.startsWith('document.')) return this.html;
    // The marked block alone; anything else is the program itself.
    if (!expression.startsWith('(() => {\n')) return undefined;
    const text = this.parts.block?.text ?? '';
    return `<!doctype html><html><head><title>P</title></head><body><p data-watch-block="">${text}</p></body></html>`;
  }

  private find(print: Fingerprint) {
    const { block, how } = this.parts;
    if (block === undefined) return { how: how ?? 'lost', block: null };
    const { selector, text, kind = print.kind } = block;
    return {
      how: how ?? 'selector',
      block: { rect: [40, 80, 200, 24], kind, text, selector, print: { ...print, text } },
    };
  }

  private list() {
    const { blocks = [], found = [], how = null } = this.parts;
    return { title: 'P', width: 1280, height: 900, blocks, truncated: false, found, how };
  }

  private compare(before: readonly string[]): PictureDifference {
    const { shade = 0, moving = 0 } = this.parts;
    return { moving, differs: before.map((jpeg) => Math.abs(shadeOf(jpeg) - shade)) };
  }
}
