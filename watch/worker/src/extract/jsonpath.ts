/**
 * The JSONPath subset of JsonSource.path and EmbeddedSource.path: `$`, then at most JSON_PATH_STEPS_MAX steps of
 * `.name`, `['name']` (or `["name"]`), `[n]` (a non-negative index) or `[*]` / `.*` (every element or value). No
 * filters, slices, recursion or scripts: anything else is refused at save time (INVALID_SOURCE), never guessed.
 */
import { ITEMS_MAX, JSON_PATH_STEPS_MAX, LINE_MAX, LINES_MAX } from '../limits.ts';
import { longLines } from './long.ts';

export type PathStep =
  | { readonly kind: 'name'; readonly name: string }
  | { readonly kind: 'index'; readonly index: number }
  | { readonly kind: 'all' };

/** The steps of a path, or null when it is outside the subset. An empty path is the whole document. */
export function parsePath(path: string): PathStep[] | null {
  const text = path.trim();
  if (text === '' || text === '$') return [];
  if (!text.startsWith('$')) return null;
  const steps: PathStep[] = [];
  let i = 1;
  while (i < text.length) {
    if (steps.length >= JSON_PATH_STEPS_MAX) return null;
    const rest = text.slice(i);
    let match: RegExpExecArray | null;
    if ((match = /^\.\*/.exec(rest)) !== null || (match = /^\[\*\]/.exec(rest)) !== null) {
      steps.push({ kind: 'all' });
    } else if ((match = /^\.([A-Za-z_$][A-Za-z0-9_$-]{0,99})/.exec(rest)) !== null) {
      steps.push({ kind: 'name', name: match[1] ?? '' });
    } else if ((match = /^\[(0|[1-9][0-9]{0,6})\]/.exec(rest)) !== null) {
      steps.push({ kind: 'index', index: Number(match[1]) });
    } else if ((match = /^\[(['"])((?:(?!\1)[^\\]|\\.){1,100})\1\]/.exec(rest)) !== null) {
      steps.push({ kind: 'name', name: (match[2] ?? '').replace(/\\(.)/g, '$1') });
    } else {
      return null;
    }
    i += match[0].length;
  }
  return steps;
}

/** The values at `steps` in `document`, in document order, at most ITEMS_MAX (`truncated`: there are more). */
export function evaluatePath(
  document: unknown,
  steps: readonly PathStep[],
): { readonly values: unknown[]; readonly truncated: boolean } {
  let current: unknown[] = [document];
  let truncated = false;
  for (const step of steps) {
    const next: unknown[] = [];
    for (const value of current) {
      if (step.kind === 'name') {
        if (typeof value === 'object' && value !== null && !Array.isArray(value) && Object.hasOwn(value, step.name))
          next.push((value as Record<string, unknown>)[step.name]);
      } else if (step.kind === 'index') {
        if (Array.isArray(value) && step.index < value.length) next.push(value[step.index]);
      } else if (Array.isArray(value)) {
        next.push(...(value as unknown[]));
      } else if (typeof value === 'object' && value !== null) {
        next.push(...(Object.values(value) as unknown[]));
      }
      if (next.length > ITEMS_MAX) break;
    }
    truncated ||= next.length > ITEMS_MAX;
    current = next.slice(0, ITEMS_MAX);
  }
  return { values: current, truncated };
}

/** Compact JSON with object keys sorted, so the same value always reads the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  return value === undefined ? 'null' : JSON.stringify(value);
}

/** The members of a value too long for one line, as `path: value` lines (a list's elements share the path `name[]`). */
function memberLines(value: unknown, path: string, lines: string[]): void {
  if (lines.length > LINES_MAX) return;
  const whole = typeof value === 'string' ? value : canonicalJson(value);
  const line = path === '' ? whole : `${path}: ${whole}`;
  if (line.length <= LINE_MAX) lines.push(line);
  else if (Array.isArray(value)) for (const element of value) memberLines(element, `${path}[]`, lines);
  else if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    for (const name of Object.keys(record).sort())
      memberLines(record[name], path === '' ? name : `${path}.${name}`, lines);
  } else for (const part of longLines(whole)) lines.push(path === '' ? part : `${path}: ${part}`);
}

/** A value as lines: a string as itself, any other value as canonical JSON; by its members when that is too long. */
export function valueLines(value: unknown): string[] {
  const lines: string[] = [];
  memberLines(value, '', lines);
  return lines;
}

/**
 * A value's item key: an object's `id`, `url`, `key` or `slug` when it has one, else its text. A string without a space
 * (an id, a link) names itself too.
 */
export function valueKey(value: unknown): { readonly key: string; readonly named: boolean } {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const name of ['id', 'url', 'key', 'slug']) {
      const key = record[name];
      if (typeof key === 'string' || typeof key === 'number')
        return { key: `${name}:${String(key)}`.slice(0, LINE_MAX), named: true };
    }
  }
  return { key: valueLines(value).join(' '), named: typeof value === 'string' && !/\s/.test(value) };
}
