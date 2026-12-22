import { describe, expect, it } from 'vitest';
import { APPS, GROUPS, type ShellApp } from '../src/index.ts';
import { SHELL_ROWS_MAX, shellAppRow, shellAppRows, shellApps, shellAppsMeta } from '../src/rows.ts';

const row = (patch: Partial<Record<keyof ShellApp, unknown>> = {}) => ({
  id: 'lab',
  name: '实验',
  group: 'money',
  icon: 'database',
  hue: 'teal',
  host: 'lab',
  path: '/',
  order: 1,
  ...patch,
});

describe('a private row', () => {
  it('takes exactly the eight fields, each in shape', () => {
    expect(shellAppRow(row())).toEqual(row());
    for (const [field, value] of [
      ['id', 'Lab'],
      ['id', ''],
      ['name', ''],
      ['name', 'x'.repeat(41)],
      ['name', '<b>'],
      ['name', 'a\nb'],
      ['group', 'apps'],
      ['group', 'daily'],
      ['icon', 'spaceship'],
      ['hue', 'red'],
      ['host', 'lab.example.org'],
      ['host', '-lab'],
      ['path', 'lab'],
      ['path', '/a?b'],
      ['path', '//evil.example/'],
      ['order', 1.5],
      ['order', -1],
      ['order', 100],
      ['order', '1'],
    ] as const) {
      expect(shellAppRow(row({ [field]: value })), `${field}=${String(value)}`).toBeUndefined();
    }
    expect(shellAppRow({ ...row(), extra: 1 })).toBeUndefined();
    const { order: _order, ...unordered } = row();
    expect(shellAppRow(unordered)).toBeUndefined();
    expect(shellAppRow(null)).toBeUndefined();
    expect(shellAppRow([row()])).toBeUndefined();
  });

  it('is all or nothing: one bad row, a duplicate or a public app gives no rows', () => {
    expect(shellAppRows([row(), row({ id: 'lab-2', name: '实验 2', order: 2 })])).toHaveLength(2);
    expect(shellAppRows([row(), row({ id: 'Bad' })])).toEqual([]);
    expect(shellAppRows([row(), row({ name: '另一个' })])).toEqual([]);
    expect(shellAppRows([row(), row({ id: 'lab-2' })])).toEqual([]);
    expect(shellAppRows([row({ id: APPS[0]?.id })])).toEqual([]);
    expect(shellAppRows([row({ name: APPS[0]?.name })])).toEqual([]);
    expect(
      shellAppRows(Array.from({ length: SHELL_ROWS_MAX + 1 }, (_, i) => row({ id: `p${i}`, name: `p${i}` }))),
    ).toEqual([]);
    expect(shellAppRows({})).toEqual([]);
  });
});

describe('the merged list', () => {
  it('puts each row in its group by order, after the public list and before a row without an order', () => {
    const late: ShellApp = {
      id: 'late',
      name: '后来',
      group: 'money',
      icon: 'globe',
      hue: 'rose',
      host: 'late',
      path: '/',
    };
    const second = row({ id: 'second', name: '第二', order: 2 }) as ShellApp;
    const first = row({ id: 'first', name: '第一', order: 1 }) as ShellApp;
    const tools = row({ id: 'tools', name: '工具', group: 'platform', order: 0 }) as ShellApp;
    const apps = shellApps([second, tools], [late, first]);
    expect(apps.filter((app) => app.group === 'money').map((app) => app.id)).toEqual([
      'first',
      'money',
      'second',
      'late',
    ]);
    expect(apps.filter((app) => app.group === 'platform')[0]?.id).toBe('tools');
    const groups = apps.map((app) => GROUPS.findIndex((group) => group.id === app.group));
    expect(groups).toEqual([...groups].sort((a, b) => a - b));
    expect(shellApps().map((app) => app.id)).toEqual(APPS.map((app) => app.id));
  });

  it('lists an id once, the public list and the page rows first', () => {
    const own = row({ id: 'first', name: '自己的', order: 9 }) as ShellApp;
    const given = row({ id: 'first', name: '第一', order: 1 }) as ShellApp;
    const apps = shellApps([given], [own, { ...(APPS[0] as ShellApp), name: '冒名' }]);
    expect(apps.filter((app) => app.id === 'first')).toEqual([given]);
    expect(apps.filter((app) => app.id === APPS[0]?.id)).toEqual([APPS[0]]);
  });
});

describe('the page meta', () => {
  it('escapes every markup character in the JSON', () => {
    const meta = shellAppsMeta([row()]);
    expect(meta).toMatch(/^<meta name="pc-shell-apps" content="[^<>"']*">$/);
    expect(meta).toContain('&#34;id&#34;:&#34;lab&#34;');
  });
});
