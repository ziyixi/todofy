/**
 * BackupObjects' allowlist (src/backup-callers.ts): BACKUP_OBJECT_CALLERS read strictly, one namespace per app and one
 * app per namespace, and a caller's namespace only when its binding props match a pair exactly. The workerd suite
 * (test/runtime/backup-objects.test.ts) calls the real entrypoint through bindings with props.
 */
import { describe, expect, it, vi } from 'vitest';
import { callerNamespace, callers, MAX_CALLERS } from '../src/backup-callers.ts';

describe('the BackupObjects allowlist', () => {
  it('pairs each app with one namespace, and admits no caller for anything else', () => {
    expect([...callers('{"home":"home-copies","tasks":"tasks-copies"}')]).toEqual([['home', 'home-copies'], ['tasks', 'tasks-copies']]);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const value of [
      'not json', '[]', '"home"', 'null', '{"home":1}', '{"Home":"home-copies"}', '{"home":"Home"}', '{"home":"shared","tasks":"shared"}',
      JSON.stringify(Object.fromEntries(Array.from({ length: MAX_CALLERS + 1 }, (_, index) => ['app' + String(index), 'ns' + String(index)]))),
    ]) expect(callers(value).size, value).toBe(0);
    // Only the event name is logged, never the value.
    expect(error.mock.calls.every(([line]) => line === '{"event":"backup_objects_callers_invalid"}')).toBe(true);
    expect(callers(undefined).size).toBe(0);
    expect(callers('').size).toBe(0);
  });

  it("answers a caller's namespace only for its exact pair", () => {
    const allowlist = callers('{"home":"home-copies"}');
    expect(callerNamespace(allowlist, { app: 'home', namespace: 'home-copies' })).toBe('home-copies');
    for (const props of [{ app: 'home', namespace: 'quant' }, { app: 'tasks', namespace: 'home-copies' }, { app: 'home' }, { namespace: 'home-copies' }, {},
      undefined, { app: ['home'], namespace: 'home-copies' }]) expect(callerNamespace(allowlist, props)).toBeNull();
  });
});
