// What the other two mail apps know of a page of messages (mailhero.ui.v2 AnnotateMessages): Mailsort's tier, found by
// sender and time through its MailTiers entrypoint, and Todofy's sentence, found by the newest delivery's event ID
// through its read-only Mail entry. Both are asked at once, each for a few seconds at most, and nothing of theirs is
// stored; a neighbour that does not answer leaves its half unknown, never the inbox broken. Their text is untrusted.
import { createHttpClient } from '@ziyixi/proto/http-client';
import type { TierMatch } from '@ziyixi/proto/mailsort/tiers/v1/tiers_wire';
import { MailService, type MailItem } from '@ziyixi/proto/todofy/mail/v1/mail_service_pb';
import type { Env } from './types.ts';
import { rows } from './api-common.ts';

/** How long a neighbour may take before the answer goes out without it. */
const NEIGHBOUR_MS = 3_000;
/** The first address of a From text: `Name <a@b.c>`, or the bare address. */
const ADDRESS = /<([^<>\s]+@[^<>\s]+)>|([^<>\s,"]+@[^<>\s,"]+)/;

type Letter = { id: string; from_text: string | null; received_at: string; event_id: string | null };

/** What is known of one message; `tier` is Mailsort's label ID (`p1` to `p4`), null without a decision. */
export interface Note {
  id: string;
  tier: string | null;
  archived: boolean;
  brief: string;
  hasTask: boolean;
}
export interface Notes {
  notes: Note[];
  tiersKnown: boolean;
  briefsKnown: boolean;
}

/** `answer`, or null when it fails or takes too long. The late answer is dropped. */
async function soon<T>(answer: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      resolve(null);
    }, NEIGHBOUR_MS);
  });
  try {
    return await Promise.race([answer, late]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function tiersOf(env: Env, letters: readonly Letter[]): Promise<Map<string, TierMatch>> {
  if (env.TIERS === undefined) throw new Error('unbound');
  const asked = letters.flatMap(({ id, from_text: from, received_at: at }) => {
    const found = ADDRESS.exec(from ?? '');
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

export async function messageNotes(env: Env, ids: readonly string[]): Promise<Notes> {
  const found = await rows<Letter>(
    env,
    `SELECT m.id,m.from_text,m.received_at,
      (SELECT event_id FROM deliveries WHERE message_id=m.id ORDER BY generation DESC LIMIT 1) event_id
      FROM messages m JOIN json_each(?) asked ON m.id=asked.value WHERE m.origin='cloudflare' ORDER BY asked.key`,
    JSON.stringify(ids),
  );
  const [tiers, briefs] = await Promise.all([soon(tiersOf(env, found)), soon(briefsOf(env, found))]);
  const notes = found.flatMap(({ id, event_id: event }) => {
    const tier = tiers?.get(id);
    const item = event === null ? undefined : briefs?.get(event);
    if (tier === undefined && item === undefined) return [];
    const { brief = '', taskId = '' } = item ?? {};
    return [{ id, tier: tier?.tier ?? null, archived: tier?.archived ?? false, brief, hasTask: taskId !== '' }];
  });
  return { notes, tiersKnown: tiers !== null, briefsKnown: briefs !== null };
}
