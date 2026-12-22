/**
 * The private apps' switcher rows Home serves (src/shell-apps.ts): ShellApps answers the rows of its registration
 * (src/shell-rows.ts, through src/private-catalog.ts), none without one, and throws for an invalid one, so a caller
 * leaves its page as it was. Home's own page asks the same rows without a binding.
 */
import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env.ts';
import { ShellApps, ownShellApps, privateShellRows } from '../src/shell-apps.ts';
import fixture from './fixtures/private-catalog.json';

const env = (PRIVATE_CATALOG?: string) => ({ PRIVATE_CATALOG }) as unknown as Env;
const shell = (value: Env) => new ShellApps({} as ExecutionContext, value);

describe('ShellApps', () => {
  it('answers the rows of the registration, in the shape the switcher reads', async () => {
    const registration = JSON.stringify({
      ...fixture,
      switcher: [{ entry: 'demo-one', group: 'research', order: 3 }],
    });
    const rows = [
      {
        id: 'demo-one',
        name: '演示one',
        group: 'research',
        icon: 'database',
        hue: 'blue',
        host: 'demo-one',
        path: '/',
        order: 3,
      },
    ];
    expect(shell(env(registration)).privateApps()).toEqual(rows);
    expect(await ownShellApps(env(registration)).privateApps()).toEqual(rows);
    expect(privateShellRows(env(JSON.stringify(fixture)))).toEqual([]);
    expect(shell(env()).privateApps()).toEqual([]);
  });

  it("names the app behind each of the Model Router's private callers", () => {
    const registration = { ...fixture, callers: [{ caller: 'demo-app', entry: 'demo-one' }] };
    expect(shell(env(JSON.stringify(registration))).callerNames()).toEqual({ 'demo-app': '演示one' });
    expect(shell(env()).callerNames()).toEqual({});
    expect(() => shell(env('{')).callerNames()).toThrow();
  });

  it('throws for an invalid registration instead of answering no rows', () => {
    expect(() => shell(env('{')).privateApps()).toThrow();
    const unknownPage = JSON.stringify({ ...fixture, switcher: [{ entry: 'nope', group: 'research', order: 1 }] });
    expect(() => shell(env(unknownPage)).privateApps()).toThrow();
  });
});
