/**
 * The kit's component registry (packages/ui-kit/components.toml), read as text at build time: the site has one page
 * per entry, in the registry's order, grouped as the registry groups them.
 */
import { parse } from 'smol-toml';
import source from '@ziyixi/ui-kit/components.toml?raw';

export const GROUPS = ['操作', '选择', '输入', '浮层', '反馈', '展示'] as const;

export type Group = (typeof GROUPS)[number];

export interface ComponentEntry {
  id: string;
  name: string;
  group: Group;
  /** Root classes in kit.css. */
  css: string[];
  /** React exports that draw it. */
  react: string[];
  /** @ziyixi/ui-dom builders. */
  dom: string[];
  /** The Mac kit's counterparts (empty: none yet). */
  mac: string[];
  summary: string;
}

function strings(value: unknown, field: string, id: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new Error(`components.toml: ${id}.${field} is not a list of strings`);
  }
  return value;
}

function text(value: unknown, field: string, id: string): string {
  if (typeof value !== 'string' || value === '') throw new Error(`components.toml: ${id}.${field} is missing`);
  return value;
}

/** The registry's entries, checked field by field (a malformed registry fails the build's tests, not the page). */
export function parseRegistry(toml: string): ComponentEntry[] {
  const document = parse(toml) as { component?: Record<string, unknown>[] };
  return (document.component ?? []).map((raw) => {
    const id = text(raw.id, 'id', '?');
    const group = text(raw.group, 'group', id);
    if (!(GROUPS as readonly string[]).includes(group)) throw new Error(`components.toml: ${id}.group ${group}`);
    return {
      id,
      name: text(raw.name, 'name', id),
      group: group as Group,
      css: strings(raw.css, 'css', id),
      react: strings(raw.react, 'react', id),
      dom: strings(raw.dom, 'dom', id),
      mac: strings(raw.mac, 'mac', id),
      summary: text(raw.summary, 'summary', id),
    };
  });
}

export const COMPONENTS: readonly ComponentEntry[] = parseRegistry(source);

export function componentById(id: string): ComponentEntry | undefined {
  return COMPONENTS.find((entry) => entry.id === id);
}
