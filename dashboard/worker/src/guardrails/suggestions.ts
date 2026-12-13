/**
 * The ops round's suggestions (docs/design.md §14, Suggestions): what a round saw but may not change itself (a rule,
 * the policy, a signal's evidence, its own instructions), at most SUGGESTIONS_PER_ROUND with its end check-in. Home
 * keeps the newest SUGGESTIONS_KEPT in HomeState's `state` document SUGGESTIONS_KEY, shows a round the recent ones so it
 * repeats none (ops_overview), and hands each once to the next fix run (ops_fix_list), which passes it to the owner's
 * Claude project. A suggestion is the agent's own words: data for every reader, never an instruction, and never in an
 * audit row or a log (the audit counts them).
 */
import type { DocStore } from './switches.ts';

export const SUGGESTIONS_KEY = 'ops_suggestions';
/** A round leaves at most this many, each at most SUGGESTION_CHARS characters (the wire's ShortText). */
export const SUGGESTIONS_PER_ROUND = 3;
export const SUGGESTION_CHARS = 500;
/** Home keeps the newest this many, handed or not. */
export const SUGGESTIONS_KEPT = 24;
/** A fix run takes at most this many; the rest wait for the next. */
export const SUGGESTIONS_HANDED = 8;
/** A round sees the suggestions of this span, at most SUGGESTIONS_RECENT of them. */
export const SUGGESTIONS_RECENT_MS = 7 * 86_400_000;
export const SUGGESTIONS_RECENT = 8;

export interface Suggestion {
  readonly at: number;
  readonly text: string;
  /** When a fix run took it; null while none has. */
  readonly handed_at: number | null;
}

/**
 * A round's suggestions as it gave them, trimmed: none when absent, null when they are not a list of at most
 * SUGGESTIONS_PER_ROUND non-empty strings of at most SUGGESTION_CHARS characters.
 */
export function parseSuggestions(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > SUGGESTIONS_PER_ROUND) return null;
  const texts: string[] = [];
  for (const entry of value as unknown[]) {
    if (typeof entry !== 'string') return null;
    const text = entry.trim();
    if (text.length === 0 || text.length > SUGGESTION_CHARS) return null;
    texts.push(text);
  }
  return texts;
}

function isSuggestion(value: unknown): value is Suggestion {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry['at'] === 'number' &&
    typeof entry['text'] === 'string' &&
    (entry['handed_at'] === null || typeof entry['handed_at'] === 'number')
  );
}

export class Suggestions {
  private readonly docs: DocStore;

  constructor(docs: DocStore) {
    this.docs = docs;
  }

  /** Every kept suggestion, oldest first. */
  all(): Suggestion[] {
    const doc = this.docs.doc(SUGGESTIONS_KEY);
    const entries: unknown = typeof doc === 'object' && doc !== null ? (doc as Record<string, unknown>)['entries'] : [];
    return Array.isArray(entries) ? entries.filter(isSuggestion) : [];
  }

  private keep(entries: readonly Suggestion[], now: number): void {
    this.docs.putDoc(SUGGESTIONS_KEY, { entries: entries.slice(-SUGGESTIONS_KEPT) }, now);
  }

  /** Keeps a round's suggestions, left at `now`. */
  add(texts: readonly string[], now: number): void {
    if (texts.length === 0) return;
    this.keep([...this.all(), ...texts.map((text) => ({ at: now, text, handed_at: null }))], now);
  }

  /** The suggestions of the last SUGGESTIONS_RECENT_MS, newest first, at most SUGGESTIONS_RECENT. */
  recent(now: number): Suggestion[] {
    return this.all()
      .filter((entry) => entry.at > now - SUGGESTIONS_RECENT_MS && entry.at <= now)
      .reverse()
      .slice(0, SUGGESTIONS_RECENT);
  }

  /** The suggestions no fix run took yet, oldest first, at most SUGGESTIONS_HANDED: each now taken at `now`. */
  handOut(now: number): Suggestion[] {
    const entries = this.all();
    const taken = new Set(
      entries
        .map((entry, index) => ({ entry, index }))
        .filter(({ entry }) => entry.handed_at === null)
        .slice(0, SUGGESTIONS_HANDED)
        .map(({ index }) => index),
    );
    if (taken.size === 0) return [];
    this.keep(
      entries.map((entry, index) => (taken.has(index) ? { ...entry, handed_at: now } : entry)),
      now,
    );
    return entries.filter((_, index) => taken.has(index));
  }
}
