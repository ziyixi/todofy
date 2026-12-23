/**
 * Stage 3 applied to a page (../../docs/design.md §5): the compared form of what a source yielded, the Content that
 * snapshots keep, diffs compare and triggers read. Pure (but for the hash).
 *
 * - lines: the normalized lines (normalize.ts: NFKC, zero-width, whitespace, the default masks);
 * - keys: what NewItemTrigger compares: the items' keys (feeds, JSON), else the normalized lines. A key that is an id
 *   or a link keeps all but a request's own query values: the masks would make two items with random ids one;
 * - number: NumberTrigger's number, read from the cleaned but unmasked lines (null when the trigger is another);
 * - availability: the first offer's schema.org availability (JSON-LD), or null;
 * - date: DateTrigger's day (extract/date.ts), read like the number;
 * - changed: how much of a watched picture differs from the notified one (picture-read.ts), never stored.
 *
 * A trigger that needs a value the page does not have fails the health gate (VALUE_MISSING) here.
 *
 * The owner's ignored lines (NormalizeOptions.ignored_lines, the drawer's "忽略这一行") are not applied here: a
 * snapshot keeps every line, and `viewOf` drops the ignored ones from both sides whenever texts are compared. So
 * ignoring a line, or taking it back, never moves the notified state (the edit is not a change of what is read) and
 * never shows the line as a change of its own.
 */
import { sha256Hex, type NormalizeConfig, type TriggerConfig } from './config.ts';
import { findDate } from './extract/date.ts';
import type { RawPage } from './extract/index.ts';
import { findNumber, numberText } from './extract/number.ts';
import { cleanLine, maskKey, maskLine, normalizeLines } from './normalize.ts';

export interface Content {
  /** Extraction or snapshot lost lines; older callers may not carry a completeness marker. */
  readonly truncated?: boolean;
  /** Read back from a snapshot that kept only the first lines and keys (snapshot.ts). */
  readonly cut?: boolean;
  /** Read back from a snapshot of the first format: masked keys, long lines cut short. */
  readonly legacy?: boolean;
  readonly lines: readonly string[];
  readonly keys: readonly string[];
  readonly number: string | null;
  readonly availability: string | null;
  /** YYYY-MM-DD. */
  readonly date?: string;
  /** Percentage of the stable area, or no comparable area. */
  readonly changed?: number | 'moving';
}

export type Built =
  | { readonly ok: true; readonly content: Content; readonly masked: number; readonly ignored: number }
  | { readonly ok: false; readonly failure: 'VALUE_MISSING' };

/**
 * Stage 3 of a raw page for a watch's normalize options and trigger (the ignored lines kept: see `viewOf`), read at
 * `now`: a day written without its year is the one nearest to it.
 */
export function buildContent(raw: RawPage, normalize: NormalizeConfig, trigger: TriggerConfig, now: number): Built {
  const options = { ignoredLines: [], defaultMasks: normalize.defaultMasks, maskNumbers: normalize.maskNumbers };
  const normalized = normalizeLines(raw.lines, options);
  let number: string | null = null;
  if (trigger.kind === 'number') {
    const found = findNumber(raw.lines.map(cleanLine), trigger.label);
    if (found === null) return { ok: false, failure: 'VALUE_MISSING' };
    number = numberText(found.value);
  }
  const date = trigger.kind === 'date' ? findDate(raw.lines.map(cleanLine), now) : null;
  if (trigger.kind === 'date' && date === null) return { ok: false, failure: 'VALUE_MISSING' };
  if (trigger.kind === 'availability' && raw.availability === null) return { ok: false, failure: 'VALUE_MISSING' };
  const keys =
    raw.items === null
      ? normalized.lines
      : raw.items
          .map((item) => {
            const key = cleanLine(item.key);
            if (!normalize.defaultMasks) return key;
            return item.named ? maskKey(key) : maskLine(key, false).text;
          })
          .filter((key) => key !== '');
  return {
    ok: true,
    content: {
      lines: normalized.lines,
      keys,
      number,
      availability: raw.availability,
      ...(date === null ? {} : { date }),
      truncated: raw.truncated,
    },
    masked: normalized.masked,
    ignored: 0,
  };
}

/**
 * A text as compared: without the owner's ignored lines (exact normalized lines), and without keys equal to one when
 * the keys are the lines (a page's). `ignored` counts the lines dropped.
 */
export function viewOf(
  content: Content,
  ignoredLines: readonly string[],
): { readonly content: Content; readonly ignored: number } {
  if (ignoredLines.length === 0) return { content, ignored: 0 };
  const ignored = new Set(ignoredLines);
  const lines = content.lines.filter((line) => !ignored.has(line));
  if (lines.length === content.lines.length) return { content, ignored: 0 };
  const keysAreLines =
    content.keys.length === content.lines.length && content.keys.every((key, index) => key === content.lines[index]);
  return {
    content: { ...content, lines, keys: keysAreLines ? lines : content.keys },
    ignored: content.lines.length - lines.length,
  };
}

/** Whether a trigger reads the items' keys: an id made anew for every request is no difference to the other triggers. */
export function readsKeys(trigger: TriggerConfig): boolean {
  return trigger.kind === 'new_item';
}

export function sameLines(a: readonly string[], b: readonly string[]): boolean {
  return a === b || (a.length === b.length && a.every((line, index) => line === b[index]));
}

/** Whether two compared texts say the same to `trigger`, line for line (and key for key). */
export function sameContent(a: Content, b: Content, trigger: TriggerConfig): boolean {
  if (a.number !== b.number || a.availability !== b.availability || a.date !== b.date) return false;
  return sameLines(a.lines, b.lines) && (!readsKeys(trigger) || sameLines(a.keys, b.keys));
}

/** The hash a check compares (the "seen" and notified states); a text without a date keeps the hash it had before dates. */
export function contentSha(content: Content, trigger: TriggerConfig): Promise<string> {
  const keys = readsKeys(trigger) ? content.keys : null;
  const parts = [content.lines, keys, content.number, content.availability];
  return sha256Hex(JSON.stringify(content.date === undefined ? parts : [...parts, content.date]));
}
