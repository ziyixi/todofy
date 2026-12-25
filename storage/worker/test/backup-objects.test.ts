/**
 * BackupObjects' allowlist (src/backup-callers.ts): BACKUP_OBJECT_CALLERS read strictly, one namespace per app and one
 * app per namespace, and a caller's namespace only when its binding props match a pair exactly. The workerd suite
 * (test/runtime/backup-objects.test.ts) calls the real entrypoint through bindings with props.
 */
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import { parse } from 'smol-toml';
import { describe, expect, it, vi } from 'vitest';
import { callerNamespace, callers, heldNamespaces, MAX_CALLERS, retentionNamespaces } from '../src/backup-callers.ts';

describe('the BackupObjects allowlist', () => {
  it('pairs each app with one namespace, and admits no caller for anything else', () => {
    expect([...callers('{"home":"home-copies","tasks":"tasks-copies"}')]).toEqual([
      ['home', 'home-copies'],
      ['tasks', 'tasks-copies'],
    ]);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const value of [
      'not json',
      '[]',
      '"home"',
      'null',
      '{"home":1}',
      '{"Home":"home-copies"}',
      '{"home":"Home"}',
      '{"home":"shared","tasks":"shared"}',
      '{"storage":"storage-copies"}',
      '{"other":"storage-copies"}',
      JSON.stringify(
        Object.fromEntries(
          Array.from({ length: MAX_CALLERS + 1 }, (_, index) => ['app' + String(index), 'ns' + String(index)]),
        ),
      ),
    ])
      expect(callers(value).size, value).toBe(0);
    // Only the event name is logged, never the value.
    expect(error.mock.calls.every(([line]) => line === '{"event":"backup_objects_callers_invalid"}')).toBe(true);
    expect(callers(undefined).size).toBe(0);
    expect(callers('').size).toBe(0);
  });

  it("answers a caller's namespace only for its exact pair", () => {
    const internal = heldNamespaces(undefined, 'storage-copies');
    expect(internal.get('storage')).toBe('storage-copies');
    expect(callerNamespace(internal, { app: 'storage', namespace: 'storage-copies' })).toBeNull();
    const allowlist = callers('{"home":"home-copies"}');
    expect(callerNamespace(allowlist, { app: 'home', namespace: 'home-copies' })).toBe('home-copies');
    for (const props of [
      { app: 'home', namespace: 'sample' },
      { app: 'tasks', namespace: 'home-copies' },
      { app: 'home' },
      { namespace: 'home-copies' },
      {},
      undefined,
      { app: ['home'], namespace: 'home-copies' },
    ])
      expect(callerNamespace(allowlist, props)).toBeNull();
  });

  it('puts under rolling retention only namespaces the allowlist gives a caller', () => {
    const allowlist = callers('{"home":"home-copies","mail-hero":"mail-hero-copies"}');
    expect([...retentionNamespaces('["mail-hero-copies"]', allowlist)]).toEqual(['mail-hero-copies']);
    expect([...retentionNamespaces('["mail-hero-copies","kv-copies"]', allowlist, ['kv-copies'])]).toEqual([
      'mail-hero-copies',
      'kv-copies',
    ]);
    expect(retentionNamespaces(undefined, allowlist).size).toBe(0);
    expect(retentionNamespaces('', allowlist).size).toBe(0);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const value of [
      'not json',
      '{}',
      '"mail-hero-copies"',
      '["sample"]',
      '["mail-hero-copies","mail-hero-copies"]',
      '[1]',
    ]) {
      expect(retentionNamespaces(value, allowlist).size, value).toBe(0);
    }
    expect(error.mock.calls.every(([line]) => line === '{"event":"backup_objects_retention_invalid"}')).toBe(true);
    error.mockRestore();
  });

  it('reads the deployed values whole, and still does when every place in the allowlist is taken', () => {
    const { vars } = parse(readFileSync(new NodeURL('../../wrangler.toml', import.meta.url), 'utf8')) as unknown as {
      readonly vars: { readonly BACKUP_OBJECT_CALLERS: string; readonly BACKUP_ROLLING_RETENTION: string };
    };
    const apps = JSON.parse(vars.BACKUP_OBJECT_CALLERS) as Record<string, string>;
    const rolling = JSON.parse(vars.BACKUP_ROLLING_RETENTION) as string[];
    const fixed = ['code-copies', 'kv-copies', 'vps-copies', 'storage-copies'];
    expect(Object.values(apps)).not.toContain('storage-copies');
    expect(callers(vars.BACKUP_OBJECT_CALLERS).size).toBe(Object.keys(apps).length);
    const read = retentionNamespaces(vars.BACKUP_ROLLING_RETENTION, callers(vars.BACKUP_OBJECT_CALLERS), fixed);
    expect([...read]).toEqual(rolling);

    const free = MAX_CALLERS - Object.keys(apps).length;
    expect(free).toBeGreaterThan(0);
    const next = Array.from({ length: free }, (_, index) => `next${String(index)}`);
    const full = callers(JSON.stringify({ ...apps, ...Object.fromEntries(next.map((app) => [app, `${app}-copies`])) }));
    const all = [...rolling, ...next.map((app) => `${app}-copies`)];
    expect([...retentionNamespaces(JSON.stringify(all), full, fixed)]).toEqual(all);
  });
});
