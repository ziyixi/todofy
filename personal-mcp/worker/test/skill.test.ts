import { expect, it } from 'vitest';
import { alarmPrompt, ALARM_PROMPT } from '../src/alarms.ts';
import { skillPages, SKILL_PAGE, SKILL_PAGES, SKILL_VERSION } from '../src/assistant-tools.ts';
import guides from '../src/assistant-guides.json';
import { ASSISTANT_CATALOG } from '../src/declared-tools.ts';

const { skill, tables } = ASSISTANT_CATALOG;

it('links the available topics without embedding their text, with one version line', () => {
  for (const [name, guide] of Object.entries(guides)) {
    expect(skill).toContain(name);
    expect(skill).not.toContain(guide);
  }
  for (const app of ['books', 'watch', 'memory', 'mail-hero']) {
    expect(tables.some((entry) => entry.app === app)).toBe(true);
    expect(Object.hasOwn(guides, app)).toBe(true);
  }
  expect(guides['mail-recall-notes']).toContain('「收件箱」「资料库」「项目」');
  expect(guides['mail-recall-notes']).toContain('mail_archive_search');
  expect(guides.tasks).toContain('include_completed: true');
  expect(guides.ledger).toContain('ledger_replace_holdings');
  expect(guides.ledger).toContain('loan');
  expect(guides.ledger).toContain('start_day = end_day');
  expect(guides.ledger).toContain('account_mask');
  expect(guides.ledger).toContain('UNPRICED_HOLDING');
  expect(guides.memory).toContain('dry_run: true');
  expect(guides.memory).toContain('0 22 * * 0');
  expect(guides.schedule).toContain('0 22 * * 0');
  expect(skill.match(/^技能版本：[0-9a-f]{8}（/gm)).toHaveLength(1);
  expect(SKILL_VERSION).toHaveLength(8);
});

it('is handed over whole, in pages a client can take', () => {
  expect(SKILL_PAGES.join('')).toBe(skill);
  expect(SKILL_PAGES).toHaveLength(1);
  expect(skill.length).toBeLessThanOrEqual(SKILL_PAGE);
  const long = '## One\n' + 'a'.repeat(SKILL_PAGE - 10) + '\n## Two\nSecond';
  const pages = skillPages(long);
  expect(pages).toHaveLength(2);
  expect(pages.join('')).toBe(long);
  for (const page of pages) expect(page.length).toBeLessThanOrEqual(SKILL_PAGE);
  const single = 'x'.repeat(SKILL_PAGE - 1) + '📖' + 'y'.repeat(SKILL_PAGE);
  const chunks = skillPages(single);
  expect(chunks.join('')).toEqual(single);
  for (const chunk of chunks) {
    expect(chunk.length).toBeLessThanOrEqual(SKILL_PAGE);
    expect(new TextDecoder().decode(new TextEncoder().encode(chunk))).toEqual(chunk);
  }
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
