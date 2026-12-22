/**
 * The copies the private ops policy's inventory check reads: src/item-codes.json, exactly HOME_ITEM_CODES, so that a
 * code Home starts to raise reaches that check with the change that raises it, and src/stage-codes.json, exactly
 * STAGE_CODES, so that a code a flow stage starts to claim does too.
 * `UPDATE_GOLDEN=1 npx vitest run test/item-codes.test.ts` rewrites both.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HOME_ITEM_CODES, STAGE_CODES } from '../src/item-codes.ts';

/** A file path next to this test (the Workers URL type is not Node's, so paths are strings). */
const COPY = decodeURIComponent(new URL('../src/item-codes.json', import.meta.url).pathname);
const STAGE_COPY = decodeURIComponent(new URL('../src/stage-codes.json', import.meta.url).pathname);

/** `codes` as its committed copy holds it, which UPDATE_GOLDEN=1 rewrites. */
function golden(path: string, codes: Readonly<Record<string, readonly string[]>>): void {
  const text = `${JSON.stringify(codes, null, 2)}\n`;
  if (process.env.UPDATE_GOLDEN === '1') writeFileSync(path, text);
  expect(readFileSync(path, 'utf8')).toBe(text);
}

/** Sources are entry ids or `*`, codes are ops-v1 codes, and each list is sorted and without duplicates. */
function wellFormed(codesBySource: Readonly<Record<string, readonly string[]>>): void {
  for (const [source, codes] of Object.entries(codesBySource)) {
    expect(source).toMatch(/^(\*|[a-z][a-z0-9-]{0,31})$/);
    for (const code of codes) expect(code).toMatch(/^[a-z][a-z0-9_]{0,47}$/);
    expect([...new Set(codes)].sort()).toEqual(codes);
  }
}

describe("Home's item codes", () => {
  it('are the committed copy, byte for byte', () => {
    golden(COPY, HOME_ITEM_CODES);
  });

  it('name sources by id and codes as ops-v1 codes, each list sorted and without duplicates', () => {
    wellFormed(HOME_ITEM_CODES);
    expect(Object.keys(HOME_ITEM_CODES)).toEqual(expect.arrayContaining(['*', 'cloudflare', 'dashboard']));
    expect(HOME_ITEM_CODES.dashboard).toEqual(expect.arrayContaining(['restore_drill_failed', 'actions_ci_failed']));
    expect(HOME_ITEM_CODES.cloudflare).toEqual(expect.arrayContaining(['do_requests_projected_high']));
    expect(HOME_ITEM_CODES.cloudflare).not.toContain('ai_neurons_exhaustion');
  });
});

describe("The flow stages' and the platform's codes", () => {
  it('are the committed copy, byte for byte', () => {
    golden(STAGE_COPY, STAGE_CODES);
  });

  it("list each stage's signals under its entry and the platform's under *", () => {
    wellFormed(STAGE_CODES);
    expect(STAGE_CODES['*']).toEqual(['guard_shed', 'op_paused', 'setting_refused', 'status_unavailable']);
    expect(STAGE_CODES['mail-hero']).toEqual(expect.arrayContaining(['parse_failed', 'delivery_failed']));
    expect(Object.keys(STAGE_CODES)).not.toContain('dashboard');
  });
});
