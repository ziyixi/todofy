import { describe, expect, it } from 'vitest';
import { COMPONENTS, GROUPS, parseRegistry } from './registry.ts';

const ONE = `
[[component]]
id = "button"
name = "按钮"
group = "操作"
css = [".pc-btn"]
react = ["Button"]
summary = "一个动作。"
`;

describe('the registry', () => {
  it('reads every entry of the kit, each in a known group', () => {
    expect(COMPONENTS.length).toBeGreaterThan(20);
    for (const entry of COMPONENTS) {
      expect(GROUPS, entry.id).toContain(entry.group);
      expect(entry.css.length, entry.id).toBeGreaterThan(0);
    }
    expect(new Set(COMPONENTS.map((entry) => entry.id)).size).toBe(COMPONENTS.length);
  });

  it('fills the optional lists with nothing', () => {
    expect(parseRegistry(ONE)).toEqual([
      {
        id: 'button',
        name: '按钮',
        group: '操作',
        css: ['.pc-btn'],
        react: ['Button'],
        dom: [],
        mac: [],
        summary: '一个动作。',
      },
    ]);
  });

  it('refuses an unknown group, a missing field or a list of the wrong kind', () => {
    expect(() => parseRegistry(ONE.replace('操作', '其他'))).toThrow(/button\.group/);
    expect(() => parseRegistry(ONE.replace('summary = "一个动作。"', ''))).toThrow(/button\.summary/);
    expect(() => parseRegistry(ONE.replace('react = ["Button"]', 'react = "Button"'))).toThrow(/button\.react/);
  });
});
