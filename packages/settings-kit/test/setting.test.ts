/** The version in force: read again when it is old, and the last accepted one over a refused or unreadable one. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PushedSetting, SettingRefused, type Published } from '../src/index.ts';

const TTL = 30_000;
const version = (body: string, revision = '1'.repeat(40)): Published => ({ body, revision, publishedMs: 5 });

/** Accepts numbers below 100. */
function parse(body: string): number {
  const value = Number(body);
  if (Number.isNaN(value)) throw new TypeError(`not a number: ${body}`);
  if (value >= 100) throw new SettingRefused('limit_exceeded');
  return value;
}

/** What is published, and a setting that reads it. */
function published(first: Published | null, kept: { version?: Published } = {}) {
  const state = { newest: first, down: false, reads: 0 };
  const parsed = vi.fn(parse);
  const setting = new PushedSetting({
    id: 'cap',
    parse: parsed,
    ttlMs: TTL,
    read: () => {
      state.reads += 1;
      return state.down ? Promise.reject(new Error('synthetic outage')) : Promise.resolve(state.newest);
    },
    kept: {
      get: () => kept.version,
      put: (accepted) => {
        if (accepted.body === '13') throw new Error('synthetic outage');
        kept.version = accepted;
      },
    },
  });
  return { state, setting, parsed };
}

let warnings: unknown[];
beforeEach(() => {
  warnings = [];
  vi.spyOn(console, 'warn').mockImplementation((line: unknown) => warnings.push(line));
});
afterEach(() => {
  vi.restoreAllMocks();
});

it('takes a new version once the one it holds is old, and reads a text it holds no second time', async () => {
  const { state, setting, parsed } = published(version('7'));
  expect(await setting.current(1000)).toBe(7);
  state.newest = version('8', '2'.repeat(40));
  expect(await setting.current(1000 + TTL - 1)).toBe(7);
  expect(state.reads).toBe(1);
  expect(await setting.current(1000 + TTL)).toBe(8);
  expect(setting.active).toEqual(state.newest);
  expect(await setting.current(1000 + 2 * TTL)).toBe(8);
  expect(setting.checkedMs).toBe(1000 + 2 * TTL);
  expect(parsed).toHaveBeenCalledTimes(2);
  expect(setting.refusal).toBeNull();
});

it('goes on with the version in force when the newest is refused, and says why and since when', async () => {
  const { state, setting, parsed } = published(version('7'));
  await setting.current(0);
  const refused = version('150', '2'.repeat(40));
  state.newest = refused;
  expect(await setting.current(TTL)).toBe(7);
  expect(await setting.current(2 * TTL)).toBe(7);
  expect(setting.refusal).toEqual({ version: refused, reason: 'limit_exceeded', sinceMs: TTL });
  expect(parsed).toHaveBeenCalledTimes(2);
  expect(warnings).toEqual([
    JSON.stringify({ event: 'setting_refused', setting: 'cap', reason: 'limit_exceeded', revision: '2'.repeat(40) }),
  ]);
  state.newest = version('secret text');
  expect(await setting.current(3 * TTL)).toBe(7);
  expect(setting.refusal).toMatchObject({ reason: 'invalid', sinceMs: 3 * TTL });
  expect(JSON.stringify(warnings)).not.toContain('secret');
  state.newest = version('7');
  expect(await setting.current(4 * TTL)).toBe(7);
  expect(setting.refusal).toBeNull();
});

it('goes on with the version in force when nothing can be read, and asks again no sooner than usual', async () => {
  const { state, setting } = published(version('7'));
  await setting.current(0);
  state.down = true;
  expect(await setting.current(TTL)).toBe(7);
  expect(await setting.current(TTL + 1)).toBe(7);
  expect(state.reads).toBe(2);
  expect(setting.checkedMs).toBe(0);
  state.down = false;
  state.newest = null;
  expect(await setting.current(2 * TTL)).toBe(7);
  expect(setting.checkedMs).toBe(2 * TTL);
});

it('keeps the active value during a read outage even when it could not persist the update', async () => {
  const { state, setting } = published(version('13'), { version: version('7') });
  expect(await setting.current(0)).toBe(13);
  state.down = true;
  expect(await setting.current(TTL)).toBe(13);
  expect(setting.active).toEqual(version('13'));
  expect(setting.checkedMs).toBe(0);
});

it('gives every call that arrives before the first read has ended a value of its own', async () => {
  const { state, setting } = published(version('7'));
  expect(await Promise.all([setting.current(0), setting.current(0), setting.current(1)])).toEqual([7, 7, 7]);
  expect(state.reads).toBe(3);
  state.newest = version('8');
  expect(await Promise.all([setting.current(TTL + 1), setting.current(TTL + 1)])).toEqual([8, 7]);
  expect(state.reads).toBe(4);
});

it('has no value before it accepted one, and asks again at once only after a read that failed', async () => {
  const { state, setting } = published(null);
  state.down = true;
  expect(await setting.current(0)).toBeNull();
  state.down = false;
  expect(await setting.current(1)).toBeNull();
  state.newest = version('9');
  expect(await setting.current(TTL)).toBeNull();
  expect(state.reads).toBe(2);
  expect(await setting.current(TTL + 1)).toBe(9);
});

it('starts with the version it kept while the newest is refused or cannot be read', async () => {
  const kept: { version?: Published } = {};
  await published(version('7'), kept).setting.current(0);
  expect(kept.version).toEqual(version('7'));
  const refused = published(version('150'), kept);
  expect(await refused.setting.current(0)).toBe(7);
  expect(refused.setting.active).toEqual(version('7'));
  expect(kept.version).toEqual(version('7'));
  const down = published(null, kept);
  down.state.down = true;
  expect(await down.setting.current(0)).toBe(7);
  // One that could not be kept is in force all the same.
  expect(await published(version('13'), kept).setting.current(0)).toBe(13);
  expect(warnings).toContainEqual(expect.stringContaining('setting_not_kept'));
  // A release may refuse what the one before it accepted.
  expect(await published(null, { version: version('150') }).setting.current(0)).toBeNull();
});
