import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import skill from '../../plugin/skills/personal-cloud/SKILL.md';
import { SKILL_PAGE, SKILL_PAGES, SKILL_VERSION } from '../src/assistant-tools.ts';

it('names its own version, so that an old copy in an assistant shows', () => {
  const line = /^技能版本：[0-9a-f]{8}/m;
  expect(skill.match(new RegExp(line, 'gm'))).toHaveLength(1);
  const version = createHash('sha256').update(skill.replace(line, '技能版本：00000000')).digest('hex').slice(0, 8);
  expect(SKILL_VERSION, `Write 技能版本：${version} in plugin/skills/personal-cloud/SKILL.md`).toBe(version);
});

it('is handed over whole, in pages a client can take', () => {
  expect(SKILL_PAGES.join('')).toBe(skill);
  expect(SKILL_PAGES.length).toBeGreaterThan(1);
  for (const page of SKILL_PAGES) expect(page.length).toBeLessThanOrEqual(SKILL_PAGE);
});

it('names no assistant, so that any of them can use it', () => {
  expect(skill).not.toMatch(/\b(Duet|ChatGPT|Dot|Gemini)\b/);
});
