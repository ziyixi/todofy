/**
 * A watched block's fingerprint (page-types.ts) between its text form, which the wire (BlockSource.fingerprint) and the
 * store hold, and the value the page program reads. The owner's client hands back what CapturePage gave it, so the text
 * is untrusted: only a fingerprint of the right shape and size is one.
 */
import { plainWords } from './extract/plain.ts';
import type { BlockKind, Fingerprint, Label } from './page-types.ts';
import { BLOCK_PRINT_MAX, BLOCK_TITLE_MAX } from './limits.ts';

const KINDS: readonly BlockKind[] = ['text', 'number', 'date', 'picture'];
const TEXTS = ['tag', 'id', 'text', 'shape', 'head', 'name', 'next'] as const;
const NUMBERS = ['fs', 'w', 'h', 'x', 'y'] as const;

/** The stored form: without its farthest labels should it be too long. */
export function printText(print: Fingerprint): string {
  for (let labels = print.labels; ; labels = labels.slice(0, -1)) {
    const text = JSON.stringify({ ...print, labels });
    if (text.length <= BLOCK_PRINT_MAX || labels.length === 0) return text;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function labelsOf(value: unknown): Label[] | null {
  if (!Array.isArray(value)) return null;
  const labels = value.map((label: unknown) => {
    if (!isRecord(label)) return null;
    const { t, raw, d } = label;
    return typeof t === 'string' && typeof raw === 'string' && Number.isInteger(d) ? { t, raw, d: d as number } : null;
  });
  return labels.every((label) => label !== null) ? labels : null;
}

/** The fingerprint of its stored form, or null. */
export function readPrint(text: string): Fingerprint | null {
  if (text.length > BLOCK_PRINT_MAX) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.v !== 1) return null;
  const { kind, cls } = value;
  const labels = labelsOf(value.labels);
  if (labels === null || !KINDS.some((known) => known === kind)) return null;
  if (!Array.isArray(cls) || !cls.every((name) => typeof name === 'string')) return null;
  if (!TEXTS.every((name) => typeof value[name] === 'string')) return null;
  if (!NUMBERS.every((name) => Number.isFinite(value[name]))) return null;
  const texts = Object.fromEntries(TEXTS.map((name) => [name, value[name]])) as Record<(typeof TEXTS)[number], string>;
  const numbers = Object.fromEntries(NUMBERS.map((name) => [name, value[name]])) as Record<
    (typeof NUMBERS)[number],
    number
  >;
  return { v: 1, kind: kind as BlockKind, cls, labels, ...texts, ...numbers };
}

/** A text longer than this is named by how it opens; a shorter one is a value, and is named by what stands beside it. */
const VALUE_MAX = 14;
/** What starts with a number is the value beside a name, not a name. */
const VALUE = /^\P{L}{0,8}\d/u;
const HEADING = /^H[1-6]$/;

/**
 * A name for a watch of the block. A name reaches the owner's tasks, and this one is the page's text: it keeps only
 * letters, numbers and spaces, too few to say anything, and the owner sees it before it is saved.
 */
export function blockTitle({ kind, tag, name, text, labels, head }: Fingerprint): string {
  // A heading is a name itself, also one with a number in it: what stands beside it is what it names.
  const heading = HEADING.test(tag) && (kind === 'text' || !VALUE.test(text));
  const says = heading || (kind === 'text' && text.length > VALUE_MAX);
  const own = name !== text || says ? name : '';
  const label = labels.find(({ raw }) => !VALUE.test(raw));
  const words = [own, label?.raw, head, text].map((part) => plainWords(part ?? ''));
  return Array.from(words.find((part) => part !== '') ?? '')
    .slice(0, BLOCK_TITLE_MAX)
    .join('')
    .trim();
}
