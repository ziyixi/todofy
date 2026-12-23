import { expect, it } from 'vitest';
import { alarmPrompt, ALARM_PROMPT } from '../src/alarms.ts';
import { SKILL_PAGE, SKILL_PAGES, SKILL_VERSION } from '../src/assistant-tools.ts';
import { ASSISTANT_CATALOG } from '../src/declared-tools.ts';

const { skill, tables } = ASSISTANT_CATALOG;

it('holds what every app says about its tools, and one version line', () => {
  for (const { guide } of tables) expect(skill).toContain(guide);
  expect(skill.match(/^技能版本：[0-9a-f]{8}（/gm)).toHaveLength(1);
  expect(SKILL_VERSION).toHaveLength(8);
});

it('is handed over whole, in pages a client can take', () => {
  expect(SKILL_PAGES.join('')).toBe(skill);
  expect(SKILL_PAGES.length).toBeGreaterThan(1);
  for (const page of SKILL_PAGES) expect(page.length).toBeLessThanOrEqual(SKILL_PAGE);
});

it('names no assistant, so that any of them can use it', () => {
  expect(skill).not.toMatch(/\b(Duet|ChatGPT|Dot|Gemini)\b/);
});

it('uses a portable alarm prompt that leaves the last word to the null answer', () => {
  const prompt = alarmPrompt('Team_A-1');
  expect(prompt).toContain('schedule_next({"channel":"Team_A-1"})');
  expect(alarmPrompt()).toBe(ALARM_PROMPT);
  expect(ALARM_PROMPT).toContain('schedule_next({})');
  for (const text of [prompt, ALARM_PROMPT]) {
    expect(text).toMatch(/task.*null.*instructions/);
    expect(text).not.toMatch(/\b(Duet|ChatGPT|Dot|Gemini|Claude|Personal Cloud|ops_agent|ops_owner)\b/i);
  }
  expect(skill).toContain('schedule_next({channel})');
  expect(skill).toContain('schedule_next({})');
});
