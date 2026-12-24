import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import * as kit from '../src/index.ts';

// components.toml is the library's table of contents: every component once, with its class, its React exports and
// its Mac counterpart. These checks keep it, kit.css and index.ts saying the same thing.
interface Entry {
  id: string;
  name: string;
  group: string;
  css: string[];
  react: string[];
  dom?: string[];
  mac?: string[];
  summary: string;
}

const root = join(import.meta.dirname, '..');
const registry = (parse(readFileSync(join(root, 'components.toml'), 'utf8')) as unknown as { component: Entry[] })
  .component;
const css = readFileSync(join(root, 'src', 'kit.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const tokensCss = readFileSync(createRequire(import.meta.url).resolve('@ziyixi/ui-tokens/tokens.css'), 'utf8');

const GROUPS = ['操作', '选择', '输入', '浮层', '反馈', '展示'];
/** Classes every component shares rather than owns: a field's label line, and text for readers only. */
const SHARED = ['.pc-label', '.pc-hint', '.pc-error', '.pc-visually-hidden'];
/** Exports that are not components: the kit's own icon, the language scope for shared packages, pure helpers. */
const HELPERS = ['KitIcon', 'KitLanguageScope'];
/** Custom properties a component sets on an element for its own rule (a dot's colour). */
const LOCAL = ['pc-dot', 'pc-tag-color', 'pc-seg-color', 'pc-icon', 'pc-icon-color'];

const classes = [...new Set([...css.matchAll(/\.(pc-[a-z0-9-]+)/g)].map((match) => `.${match[1] as string}`))];

describe('component registry', () => {
  it('names each component once, in a known group, with a summary', () => {
    const ids = registry.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const entry of registry) {
      expect(entry.id).toMatch(/^[a-z]+(-[a-z]+)*$/);
      expect(GROUPS, entry.id).toContain(entry.group);
      expect(entry.name.length, entry.id).toBeGreaterThan(0);
      expect(entry.summary.length, entry.id).toBeGreaterThan(8);
      expect(entry.css.length, `${entry.id} has a class`).toBeGreaterThan(0);
    }
  });

  it('points at classes kit.css draws', () => {
    for (const entry of registry) {
      for (const name of entry.css) expect(classes, `${entry.id}: ${name}`).toContain(name);
    }
  });

  it('owns every class of kit.css through some component (a class starts with its component class)', () => {
    const owned = registry.flatMap((entry) => entry.css);
    const orphans = classes.filter(
      (name) => !SHARED.includes(name) && !owned.some((root) => name === root || name.startsWith(`${root}-`)),
    );
    expect(orphans).toEqual([]);
  });

  it('points at React exports that exist, and lists every exported component', () => {
    const exported = kit as Record<string, unknown>;
    for (const entry of registry) {
      for (const name of entry.react) expect(typeof exported[name], `${entry.id}: ${name}`).toBe('function');
    }
    const listed = new Set(registry.flatMap((entry) => entry.react));
    const components = Object.keys(kit).filter(
      (name) => typeof exported[name] === 'function' && /^(?:[A-Z]|use[A-Z])/.test(name) && !HELPERS.includes(name),
    );
    expect(components.filter((name) => !listed.has(name))).toEqual([]);
  });

  it('uses only tokens ui-tokens declares (or a component-local property)', () => {
    const declared = new Set([...tokensCss.matchAll(/--(pc-[a-z0-9-]+)\s*:/g)].map((match) => match[1] as string));
    const used = new Set([...css.matchAll(/var\(--([a-z0-9-]+)/g)].map((match) => match[1] as string));
    const unknown = [...used].filter((name) => !declared.has(name) && !LOCAL.includes(name));
    expect(unknown).toEqual([]);
  });

  it('keeps the action of a toast in one piece beside a long text', () => {
    expect(/\.pc-toast > \.pc-link \{([^}]*)\}/.exec(css)?.[1]).toMatch(/flex: none;/);
  });

  it("wraps a long name in a dialog's title instead of cutting it", () => {
    expect(css).toMatch(/\n\.pc-dialog-title\s*\{[^}]*overflow-wrap:\s*anywhere/);
  });

  it('scopes every rule to a kit class, so it never restyles an app’s own elements', () => {
    // Keyframe steps and at-rule preludes (@media, @keyframes) are not selectors.
    const rules = css.replace(/@keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '');
    const selectors = [...rules.matchAll(/(?:^|[{};])\s*([^{};]+?)\s*\{/g)]
      .map((match) => match[1] as string)
      .filter((selector) => !selector.startsWith('@'));
    expect(selectors.length).toBeGreaterThan(50);
    for (const list of selectors) {
      // `:is(.pc-a, .pc-b) > svg` (the one icon rule) is scoped by the classes it lists.
      const parts = list.startsWith(':is(') ? [list] : list.split(',');
      for (const selector of parts) expect(selector.trim(), selector).toMatch(/^(\.pc-|:is\(\s*\.pc-)/);
    }
  });
});
