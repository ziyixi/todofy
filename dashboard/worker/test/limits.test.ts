import { describe, expect, it } from 'vitest';
import limitsDoc from '../../docs/limits.md?raw';
import { QUOTA_RESOURCES } from '../src/idl.ts';
import { ALLOWANCES } from '../src/limits.ts';

/** A §1 table of docs/limits.md: resource id → its cells. */
function documentedRows(sectionHeading: string): Map<string, string[]> {
  const after = limitsDoc.split(sectionHeading, 2)[1] ?? '';
  const body = after.split(/\n###? /, 1)[0] ?? '';
  const rows = new Map<string, string[]>();
  for (const line of body.split('\n')) {
    const match = /^\| `([a-z0-9_]+)` \|(.*)\|$/.exec(line);
    if (match?.[1] === undefined || match[2] === undefined) continue;
    rows.set(
      match[1],
      match[2].split('|').map((cell) => cell.trim()),
    );
  }
  return rows;
}

describe('docs/limits.md and limits.ts', () => {
  const documented = documentedRows('## 1. Configured quota rows');

  it('documents every quota resource and nothing else', () => {
    expect([...documented.keys()].sort()).toEqual([...QUOTA_RESOURCES].sort());
  });

  it.each(Object.entries(ALLOWANCES))('%s has the same value and source', (id, allowance) => {
    const [, , value, source] = documented.get(id) ?? [];
    expect(Number(value)).toBe(allowance.limit);
    expect(source).toContain(`(${allowance.source})`);
  });
});
