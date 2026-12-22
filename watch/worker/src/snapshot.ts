/**
 * Snapshots (../../docs/design.md §6): a Content as gzipped JSON of at most SNAPSHOT_MAX_GZIP bytes. A page whose
 * compressed text is larger keeps its first lines only (halving until it fits) and says so (`c`); a later text is then
 * compared with as many of its own first lines (`alike`), so what was cut is never news; it never fails the check. Keys
 * are stored only when they are not the lines themselves (feeds and JSON).
 *
 * A snapshot without the format mark `v` is of the first format: its keys were masked (two random ids were one key),
 * a line over LINE_MAX characters was cut short, and a text over 64 KiB compressed was too. It is still read:
 * `alignKeys` and `isOutdated` say how it compares with a text read now.
 */
import { sameLines, type Content } from './content.ts';
import { SNAPSHOT_MAX_GZIP } from './limits.ts';

const FORMAT = 2;
/** In the first format, a line this long may be one that was cut short (LINE_MAX before its masks). */
const LEGACY_LONG_LINE = 1500;
/** In the first format, a stored text this large may have been cut to fit 64 KiB. */
const LEGACY_CUT_BYTES = 20 * 1024;

interface Stored {
  readonly v?: number;
  readonly l: readonly string[];
  readonly k: readonly string[] | null;
  readonly n: string | null;
  readonly a: string | null;
  readonly d?: string;
  readonly t?: boolean;
  readonly c?: boolean;
}

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const out = new Response(new Blob([bytes]).stream().pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer());
}

export function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  return pipe(bytes, new CompressionStream('gzip'));
}

export function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  return pipe(bytes, new DecompressionStream('gzip'));
}

/** The stored bytes of `content`, and how many lines they keep. */
export async function encodeSnapshot(
  content: Content,
): Promise<{ readonly bytes: Uint8Array; readonly lines: number }> {
  const keysAreLines = sameLines(content.lines, content.keys);
  let lines = content.lines.length;
  for (;;) {
    const cut = lines < content.lines.length;
    const stored: Stored = {
      v: FORMAT,
      l: content.lines.slice(0, lines),
      k: keysAreLines ? null : content.keys.slice(0, cut ? lines : content.keys.length),
      n: content.number,
      a: content.availability,
      ...(content.date === undefined ? {} : { d: content.date }),
      t: content.truncated === true || cut,
      ...(cut ? { c: true } : {}),
    };
    const bytes = await gzip(new TextEncoder().encode(JSON.stringify(stored)));
    if (bytes.byteLength <= SNAPSHOT_MAX_GZIP || lines === 0) return { bytes, lines };
    lines = Math.floor(lines / 2);
  }
}

/** The Content of stored bytes. */
export async function decodeSnapshot(body: ArrayBuffer | Uint8Array): Promise<Content> {
  const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
  const stored = JSON.parse(new TextDecoder().decode(await gunzip(bytes))) as Stored;
  return {
    lines: stored.l,
    keys: stored.k ?? stored.l,
    number: stored.n,
    availability: stored.a,
    ...(stored.d === undefined ? {} : { date: stored.d }),
    truncated: stored.t ?? true,
    ...(stored.c === true ? { cut: true } : {}),
    ...(stored.v === FORMAT ? {} : { legacy: true }),
  };
}

/** Two texts to compare: when one is a cut snapshot's, both with no more lines and keys than it kept. */
export function alike(a: Content, b: Content): readonly [Content, Content] {
  const kept = [a, b].filter((content) => content.cut === true);
  if (kept.length === 0) return [a, b];
  const lines = Math.min(...kept.map((content) => content.lines.length));
  const keys = Math.min(...kept.map((content) => content.keys.length));
  const first = (content: Content): Content => ({
    ...content,
    lines: content.lines.slice(0, lines),
    keys: content.keys.slice(0, keys),
  });
  return [first(a), first(b)];
}

/** The notified state and a text read now, with keys that compare: the lines, when the first's keys were masked. */
export function alignKeys(baseline: Content, now: Content): readonly [Content, Content] {
  if (baseline.legacy !== true) return [baseline, now];
  return [
    { ...baseline, keys: baseline.lines },
    { ...now, keys: now.lines },
  ];
}

/**
 * Whether a notified state of the first format (its stored size `bytes`) may lack text that a check now reads: compared
 * with it, that text would look new.
 */
export function isOutdated(baseline: Content, bytes: number): boolean {
  if (baseline.legacy !== true) return false;
  if (baseline.truncated === true && bytes >= LEGACY_CUT_BYTES) return true;
  return baseline.lines.some((line) => line.length >= LEGACY_LONG_LINE);
}
