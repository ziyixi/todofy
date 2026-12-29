// What the other two mail apps know of a page of messages (mailhero.ui.v2 AnnotateMessages): Mailsort's tier, found by
// sender and time through its MailTiers entrypoint, and Todofy's sentence, found by the newest delivery's event ID
// through its read-only Mail entry. Both are asked at once, each for a few seconds at most, and nothing of theirs is
// stored; a neighbour that does not answer leaves its half unknown, never the inbox broken. Their text is untrusted.
import { createHttpClient } from '@ziyixi/proto/http-client';
import type { TierMatch } from '@ziyixi/proto/mailsort/tiers/v1/tiers_wire';
import { MailService, type MailItem } from '@ziyixi/proto/todofy/mail/v1/mail_service_pb';
import { within } from '@ziyixi/worker-kit/dependency';
import type { Env } from './types.ts';
import { rows } from './api-common.ts';
import { pageRows, type MessageQuery } from './api-messages.ts';

/** How long a neighbour may take before the answer goes out without it; app.toml says the same. */
const NEIGHBOUR_MS = 3_000;
/** The first sender's address in a From text as pipeline-parse.ts writes it: `Name <a@b.c>`, or the bare address without
 * a name, several joined by a comma. A name may hold addresses too (`x@y.z via Docs <a@b.c>`), so brackets count only
 * where a sender ends, and a bare address only in a text without brackets. */
const SENDER = /<([^<>\s@]+@[^<>\s@]+)>(?:, |$)|^([^<>\s,@]+@[^<>\s,@]+)(?:, [^<>]*)?$/;

type Letter = { id: string; from_text: string | null; received_at: string; event_id: string | null };
const LETTERS = `SELECT m.id,m.from_text,m.received_at,
  (SELECT event_id FROM deliveries WHERE message_id=m.id ORDER BY generation DESC LIMIT 1) event_id FROM messages m`;

/** What is known of one message; `tier` is Mailsort's label ID (`p1` to `p4`), null without one. */
export interface Note {
  id: string;
  tier: string | null;
  brief: string;
  /** The task made from the mail; empty without one. */
  taskId: string;
}
export interface Notes {
  notes: Note[];
  tiersKnown: boolean;
  briefsKnown: boolean;
}

/** `answer`, or null when it fails or takes too long. The late answer is dropped. */
const soon = <T>(binding: string, answer: Promise<T>): Promise<T | null> =>
  within(binding, NEIGHBOUR_MS, answer).catch(() => null);

async function tiersOf(env: Env, letters: readonly Letter[]): Promise<Map<string, TierMatch>> {
  if (env.TIERS === undefined) throw new Error('unbound');
  const asked = letters.flatMap(({ id, from_text: from, received_at: at }) => {
    const found = SENDER.exec(from ?? '');
    const sender = found?.[1] ?? found?.[2];
    return sender === undefined ? [] : [{ key: id, sender, receive_time: at }];
  });
  if (asked.length === 0) return new Map();
  const { matches } = await env.TIERS.matchTiers({ letters: asked });
  return new Map(matches.map((match) => [match.key, match]));
}

async function briefsOf(env: Env, letters: readonly Letter[]): Promise<Map<string, MailItem>> {
  const binding = env.MAIL;
  if (binding === undefined) throw new Error('unbound');
  const events = letters.flatMap(({ event_id: event }) => (event === null ? [] : [event]));
  if (events.length === 0) return new Map();
  const mail = createHttpClient(MailService, (call) =>
    binding.fetch(new Request(`https://mail.internal${call.url}`, { method: call.httpMethod, redirect: 'manual' })),
  );
  const { mailItems } = await mail.batchGetMailItems({ names: events.map((event) => `mailItems/${event}`) });
  return new Map(mailItems.map((item) => [item.id, item]));
}

/** The notes of the messages with these IDs. */
export async function namedNotes(env: Env, ids: readonly string[]): Promise<Notes> {
  const named = `${LETTERS} JOIN json_each(?) asked ON m.id=asked.value WHERE m.origin='cloudflare' ORDER BY asked.key`;
  return notesOf(env, await rows<Letter>(env, named, JSON.stringify(ids)));
}

/** The notes of a page of the list, which the inbox asks for beside the page itself and not after it. */
export async function pageNotes(env: Env, page: MessageQuery): Promise<Notes> {
  return notesOf(env, await pageRows<Letter>(env, LETTERS, page, page.limit));
}

async function notesOf(env: Env, found: readonly Letter[]): Promise<Notes> {
  const [tiers, briefs] = await Promise.all([soon('TIERS', tiersOf(env, found)), soon('MAIL', briefsOf(env, found))]);
  const notes = found.flatMap(({ id, event_id: event }) => {
    const tier = tiers?.get(id);
    const item = event === null ? undefined : briefs?.get(event);
    if (tier === undefined && item === undefined) return [];
    const { brief = '', taskId = '' } = item ?? {};
    return [{ id, tier: tier?.tier ?? null, brief, taskId }];
  });
  return { notes, tiersKnown: tiers !== null, briefsKnown: briefs !== null };
}
