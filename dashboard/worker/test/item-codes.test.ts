/**
 * The copy of Home's item codes the private ops policy's inventory check reads (src/item-codes.json): exactly
 * HOME_ITEM_CODES, so that a code Home starts to raise reaches that check with the change that raises it.
 * `UPDATE_GOLDEN=1 npx vitest run test/item-codes.test.ts` rewrites it.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HOME_ITEM_CODES } from '../src/item-codes.ts';

/** A file path next to this test (the Workers URL type is not Node's, so paths are strings). */
const COPY = decodeURIComponent(new URL('../src/item-codes.json', import.meta.url).pathname);

describe("Home's item codes", () => {
  it('are the committed copy, byte for byte', () => {
    const text = `${JSON.stringify(HOME_ITEM_CODES, null, 2)}\n`;
    if (process.env.UPDATE_GOLDEN === '1') writeFileSync(COPY, text);
    expect(readFileSync(COPY, 'utf8')).toBe(text);
  });

  it('name sources by id and codes as ops-v1 codes, each list sorted and without duplicates', () => {
    for (const [source, codes] of Object.entries(HOME_ITEM_CODES)) {
      expect(source).toMatch(/^(\*|[a-z][a-z0-9-]{0,31})$/);
      for (const code of codes) expect(code).toMatch(/^[a-z][a-z0-9_]{0,47}$/);
      expect([...new Set(codes)].sort()).toEqual(codes);
    }
    expect(Object.keys(HOME_ITEM_CODES)).toEqual(expect.arrayContaining(['*', 'cloudflare', 'dashboard']));
    expect(HOME_ITEM_CODES.dashboard).toEqual(expect.arrayContaining(['restore_drill_failed', 'actions_ci_failed']));
    expect(HOME_ITEM_CODES.cloudflare).toEqual(expect.arrayContaining(['do_requests_projected_high']));
    expect(HOME_ITEM_CODES.cloudflare).not.toContain('ai_neurons_exhaustion');
  });
});
