import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { AnnotateMessagesResponseSchema } from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import { MessageNote_Tier, MessageSchema } from '@ziyixi/proto/mailhero/ui/v2/message_pb';
import { timestamp } from '../api/client';
import { groupLetters, lettersToday, senderName, shortWhen, shownLetters } from './letters';

beforeAll(() => {
  vi.stubEnv('TZ', 'America/Los_Angeles');
});
afterAll(() => {
  vi.unstubAllEnvs();
});

const now = Date.parse('2026-11-03T20:00:00Z');
const letter = (id: string, receiveTime = '2026-11-03T18:00:00Z') =>
  create(MessageSchema, { name: `messages/${id}`, receiveTime: timestamp(receiveTime) });
const tiers = (entries: Record<string, MessageNote_Tier>, tiersKnown = true) =>
  create(AnnotateMessagesResponseSchema, {
    notes: Object.entries(entries).map(([id, tier]) => ({ message: `messages/${id}`, tier })),
    tiersKnown,
  });
const names = (letters: readonly { message: { name: string } }[]) => letters.map(({ message }) => message.name);

it('groups the letters by tier in reading order and keeps the order they came in', () => {
  const groups = groupLetters(
    ['a', 'b', 'c', 'd', 'e'].map((id) => letter(id)),
    tiers({
      a: MessageNote_Tier.P4,
      b: MessageNote_Tier.P1,
      c: MessageNote_Tier.P4,
      // A tier a newer Worker added is not a tier this page knows.
      e: 9 as MessageNote_Tier,
    }),
  );
  expect(groups.map(({ id, letters }) => [id, names(letters)])).toEqual([
    ['p1', ['messages/b']],
    ['p4', ['messages/a', 'messages/c']],
    ['unsorted', ['messages/d', 'messages/e']],
  ]);
});

it('keeps one plain list when the tiers are not known', () => {
  const messages = [letter('a'), letter('b')];
  for (const notes of [undefined, tiers({}, false)]) {
    const [group, ...rest] = groupLetters(messages, notes);
    expect([group?.id, group?.title, names(group?.letters ?? []), rest]).toEqual([
      'all',
      undefined,
      ['messages/a', 'messages/b'],
      [],
    ]);
  }
  expect(groupLetters([], undefined)).toEqual([]);
});

it('folds a long group but never hides the open letter, nor a single one', () => {
  const letters = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ message: letter(id), note: undefined }));
  const group = { id: 'p4', shown: 2, letters };
  expect(names(shownLetters(group, null))).toEqual(['messages/a', 'messages/b']);
  expect(names(shownLetters(group, 'messages/d'))).toEqual(['messages/a', 'messages/b', 'messages/d']);
  expect(shownLetters({ ...group, shown: 4 }, null)).toHaveLength(5);
});

it('names a sender by the display name when there is one', () => {
  const from = (sender: string) => senderName(create(MessageSchema, { sender }));
  expect(from('"合成银行" <bills@example.org>')).toBe('合成银行');
  expect(from('Synthetic Shop <shop@example.org>')).toBe('Synthetic Shop');
  expect(from('<bare@example.org>')).toBe('<bare@example.org>');
  expect(from('bare@example.org')).toBe('bare@example.org');
});

it('says when a letter came as shortly as its distance allows', () => {
  expect(shortWhen('2026-11-03T18:02:00Z', now)).toBe('10:02');
  expect(shortWhen('2026-11-03T07:59:00Z', now)).toBe('昨天 23:59');
  // 1 November lasts 25 hours there.
  expect(shortWhen('2026-11-01T07:30:00Z', Date.parse('2026-11-02T08:30:00Z'))).toBe('昨天 00:30');
  expect(shortWhen('2026-10-28T19:05:00Z', now)).toBe('10/28 12:05');
  expect(shortWhen(null, now)).toBe('—');
});

it("counts today's letters, and says so when the page holds only today", () => {
  const today = letter('a');
  const before = letter('b', '2026-11-03T07:00:00Z');
  expect(lettersToday([today, before], true, now)).toBe('1 封');
  expect(lettersToday([today], false, now)).toBe('1 封');
  expect(lettersToday([today, today], true, now)).toBe('2+ 封');
});
