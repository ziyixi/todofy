import { MessageNote_Tier, type Message, type MessageNote } from '@ziyixi/proto/mailhero/ui/v2/message_pb';
import type { AnnotateMessagesResponse } from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import type { Colour } from '@ziyixi/ui-charts';
import { timeOf } from '../api/client';
import { messageSender } from './messageDisplay';

/** What the 来信 page says about a page of letters, as plain values. */

/** A letter and what its neighbours know of it: its tier (Mailsort), its one sentence and its task (Todofy). */
export interface Letter {
  readonly message: Message;
  readonly note: MessageNote | undefined;
}

export interface LetterGroup {
  readonly id: string;
  /** Unset for the one group of a list that has no tiers. */
  readonly title?: string;
  readonly colour?: Colour;
  /** How many letters it shows before 还有 N 封. */
  readonly shown: number;
  readonly letters: readonly Letter[];
}

/** In reading order: what can wait shows less of itself. */
const TIERS = [
  { tier: MessageNote_Tier.P1, id: 'p1', title: 'P1 及时看', colour: 1, shown: 8 },
  { tier: MessageNote_Tier.P2, id: 'p2', title: 'P2 两三天内看', colour: 2, shown: 8 },
  { tier: MessageNote_Tier.P3, id: 'p3', title: 'P3 周末看', colour: 3, shown: 4 },
  { tier: MessageNote_Tier.P4, id: 'p4', title: 'P4 留作参考', colour: 4, shown: 3 },
  { tier: MessageNote_Tier.UNSPECIFIED, id: 'unsorted', title: '还没分级', colour: 'neutral', shown: 3 },
] as const;

/**
 * The letters by tier, each group newest first as the list answered it. Without tiers (Mailsort did not answer) they
 * stay one list in the order they came, never all under 还没分级.
 */
export function groupLetters(
  messages: readonly Message[],
  notes: AnnotateMessagesResponse | undefined,
): readonly LetterGroup[] {
  if (messages.length === 0) return [];
  const known = new Map(notes?.notes.map((note) => [note.message, note]));
  const letters = messages.map((message) => ({ message, note: known.get(message.name) }));
  if (notes?.tiersKnown !== true) return [{ id: 'all', shown: letters.length, letters }];
  const tiers = new Set<number>(TIERS.map(({ tier }) => tier));
  const tierOf = ({ note }: Letter) =>
    note !== undefined && tiers.has(note.tier) ? note.tier : MessageNote_Tier.UNSPECIFIED;
  return TIERS.map(({ tier, ...group }) => ({
    ...group,
    letters: letters.filter((letter) => tierOf(letter) === tier),
  })).filter((group) => group.letters.length > 0);
}

/** What a group shows folded: its first letters, and the open one wherever it stands. */
export function shownLetters(group: LetterGroup, openName: string | null): readonly Letter[] {
  // One letter behind 还有 1 封 is one row either way.
  if (group.letters.length <= group.shown + 1) return group.letters;
  return group.letters.filter(({ message }, index) => index < group.shown || message.name === openName);
}

/** The name in `Name <a@b>`, or the whole text when there is none. */
export function senderName(message: Message): string {
  const sender = messageSender(message);
  const name = sender.slice(0, Math.max(0, sender.lastIndexOf('<'))).trim();
  return name.replace(/^"(.*)"$/, '$1') || sender;
}

const midnight = (now: number) => new Date(now).setHours(0, 0, 0, 0);

/** When a letter came, as short as its distance allows: 15:02, 昨天 15:02, 12/19 15:02. */
export function shortWhen(iso: string | null, now: number): string {
  if (iso === null) return '—';
  const at = new Date(iso);
  const clock = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  const today = midnight(now);
  if (at.getTime() >= today) return clock;
  if (at.getTime() >= new Date(today).setDate(new Date(today).getDate() - 1)) return `昨天 ${clock}`;
  return `${at.getMonth() + 1}/${at.getDate()} ${clock}`;
}

/** How many of the newest letters came today; `more` says that older ones exist, so a page full of today is 100+. */
export function lettersToday(messages: readonly Message[], more: boolean, now: number): string {
  const today = midnight(now);
  const count = messages.filter((message) => Date.parse(timeOf(message.receiveTime) ?? '') >= today).length;
  return more && count === messages.length ? `${count}+ 封` : `${count} 封`;
}
