/** What a service answers of its settings. */
import { expect, it } from 'vitest';
import { listSettings, PushedSetting, refusedSettings, type Published } from '../src/index.ts';

const version = (digit: string, body = '1'): Published => ({
  body,
  revision: digit.repeat(40),
  publishedMs: Date.UTC(2026, 11, 1),
});

/** A setting whose published versions are `versions`, one a read; the last one stays. */
async function setting(id: string, ...versions: (Published | null)[]) {
  const held = new PushedSetting({
    id,
    parse: (body) => {
      if (!/^\d+$/.test(body)) throw new Error('synthetic');
      return Number(body);
    },
    read: () => Promise.resolve((versions.length > 1 ? versions.shift() : versions[0]) ?? null),
    ttlMs: 0,
    kept: { get: () => undefined, put: () => undefined },
  });
  while (versions.length > 1) await held.current();
  return held;
}

it('lists the settings by name with the versions in use, the refused one and no value', async () => {
  const policy = await setting('policy', version('b'), version('c', 'a secret text'));
  const answer = await listSettings(
    [{}],
    [policy, await setting('fresh', null), await setting('budget', version('a'))],
  );
  expect(answer.settings?.map(({ name }) => name)).toEqual(['settings/budget', 'settings/fresh', 'settings/policy']);
  const [budget, fresh, refused] = answer.settings ?? [];
  expect(budget?.active?.revision).toBe('a'.repeat(40));
  expect(Date.parse(budget?.active?.publish_time ?? '')).toBe(Date.UTC(2026, 11, 1));
  expect(budget?.refusal).toBeUndefined();
  expect(fresh?.active).toBeUndefined();
  expect(Date.parse(fresh?.check_time ?? '')).toBeGreaterThan(Date.UTC(2026, 11, 1));
  expect(refused?.active?.revision).toBe('b'.repeat(40));
  expect(refused?.refusal).toMatchObject({ reason: 'invalid', version: { revision: 'c'.repeat(40) } });
  expect(answer.next_page_token ?? '').toBe('');
  expect(JSON.stringify(answer)).not.toContain('secret');
});

it('answers page by page', async () => {
  const settings = [await setting('a', null), await setting('b', null), await setting('c', null)];
  const first = await listSettings([{ page_size: 2 }], settings);
  expect(first.settings).toHaveLength(2);
  const second = await listSettings([{ page_size: 2, page_token: first.next_page_token }], settings);
  expect(second.settings?.map(({ name }) => name)).toEqual(['settings/c']);
  expect(second.next_page_token ?? '').toBe('');
  await expect(listSettings([{ page_token: 'x' }], settings)).rejects.toThrow();
  await expect(listSettings([{ filter: 'x' }], settings)).rejects.toThrow();
});

it('counts the refused settings, with the time the oldest was published', () => {
  const held = { active: null, checkedMs: 0 };
  const refused = (id: string, publishedMs: number) => ({
    ...held,
    id,
    refusal: { version: { ...version('c'), publishedMs }, reason: 'invalid', sinceMs: 9_000 },
  });
  expect(refusedSettings([{ ...held, id: 'taken', refusal: null }])).toBeNull();
  expect(refusedSettings([refused('a', 8_000), refused('b', 3_000)])).toEqual({ count: 2, sinceMs: 3_000 });
});
