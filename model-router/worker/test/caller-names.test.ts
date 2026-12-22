import { describe, expect, it } from 'vitest';
import { CALLER_NAMES_META, callerNames, withCallerNames } from '../src/caller-names.ts';

const page = () =>
  new Response('<html><head><title>x</title></head><body></body></html>', {
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
const home = (answer: unknown) => ({ privateApps: () => [], callerNames: () => answer });

describe("the private callers' names", () => {
  it('are written into the page from what Home answers', async () => {
    const html = await (await withCallerNames(page(), home(Promise.resolve({ 'demo-app': '演示' })))).text();
    expect(html).toContain(`<meta name="${CALLER_NAMES_META}" content="{&#34;demo-app&#34;:&#34;演示&#34;}"></head>`);
  });

  it('leave the page as it was without Home, or with one that fails or does not name callers yet', async () => {
    for (const source of [
      undefined,
      { privateApps: () => [] },
      home(Promise.reject(new Error('down'))),
      home({ 'demo-app': '<b>' }),
    ]) {
      const response = page();
      expect(await withCallerNames(response, source)).toBe(response);
    }
  });

  it('are only a short map of callers to names', () => {
    expect(callerNames({})).toEqual({});
    expect(callerNames({ 'demo-app': '演示' })).toEqual({ 'demo-app': '演示' });
    const many = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`demo-${index}`, '演示']));
    for (const answer of [undefined, null, 'x', ['demo'], { Demo: '演示' }, { demo: 1 }, { demo: '' }, many])
      expect(callerNames(answer)).toBeUndefined();
  });
});
