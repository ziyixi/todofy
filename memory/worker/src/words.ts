/**
 * Search and likeness over the memories, by words (../../docs/design.md "Search"): Latin words with their endings cut, and
 * for Chinese every pair of neighbouring characters, so neither language needs a dictionary. The store is small enough
 * to score whole on each call, so there is no index to keep. Measured against recorded questions: ../../docs/experiment.md.
 */
import { MATCH_FLOOR, MATCHES_MAX, SIMILAR, SIMILAR_MAX } from './limits.ts';

const RUNS = /[\u3400-\u9fff\u3040-\u30ff]+|[a-z0-9]+/g;
const CJK = /[\u3400-\u9fff\u3040-\u30ff]/;

/** What is searched of a memory. */
export interface Worded {
  readonly id: string;
  readonly summary: string;
  readonly topic: string;
  readonly detail: string;
  readonly cues: readonly string[];
}

export function words(text: string): string[] {
  return (text.normalize('NFKC').toLowerCase().match(RUNS) ?? []).flatMap((run) => {
    if (!CJK.test(run)) return [run.length > 4 ? run.replace(/(ing|ed|es|s)$/, '') : run.replace(/s$/, '')];
    if (run.length === 1) return [run];
    return Array.from({ length: run.length - 1 }, (_, at) => run.slice(at, at + 2));
  });
}

/** The parts of a memory and how much a word counts in each. Its cues were written to be searched. */
const PARTS: readonly (readonly [number, (memory: Worded) => string])[] = [
  [3, ({ cues }) => cues.join(' ; ')],
  [2, ({ summary }) => summary],
  [1, ({ topic }) => topic],
  [1, ({ id }) => id.replaceAll('-', ' ')],
  [1, ({ detail }) => detail],
];

interface Counted<T> {
  readonly memory: T;
  readonly counts: ReadonlyMap<string, number>;
  readonly length: number;
}

function counted<T extends Worded>(memory: T): Counted<T> {
  const counts = new Map<string, number>();
  let length = 0;
  for (const [weight, part] of PARTS)
    for (const word of words(part(memory))) {
      counts.set(word, (counts.get(word) ?? 0) + weight);
      length += weight;
    }
  return { memory, counts, length };
}

/** In how many of the sets each word is. */
function spread(sets: Iterable<ReadonlySet<string> | ReadonlyMap<string, unknown>>): Map<string, number> {
  const found = new Map<string, number>();
  for (const set of sets) for (const word of set.keys()) found.set(word, (found.get(word) ?? 0) + 1);
  return found;
}

/** The memories that match a sentence, the best first (BM25). A memory asked for by its name comes first of all. */
export function matches<T extends Worded>(memories: readonly T[], query: string): T[] {
  const documents = memories.map(counted);
  const found = spread(documents.map(({ counts }) => counts));
  const mean = documents.reduce((sum, { length }) => sum + length, 0) / Math.max(1, documents.length);
  const asked = new Set(words(query));
  const named = query.trim().replace(/^memories\//, '');
  const scored = documents
    .map(({ memory, counts, length }) => {
      let score = 0;
      for (const word of asked) {
        const count = counts.get(word);
        if (count === undefined) continue;
        const holding = found.get(word) ?? 0;
        const rare = Math.log(1 + (documents.length - holding + 0.5) / (holding + 0.5));
        score += (rare * count * 2.2) / (count + 1.2 * (0.25 + (0.75 * length) / mean));
      }
      return { memory, score: memory.id === named ? Infinity : score };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score);
  const best = scored.find(({ score }) => Number.isFinite(score))?.score ?? 0;
  return scored
    .filter(({ score }) => score >= best * MATCH_FLOOR)
    .slice(0, MATCHES_MAX)
    .map(({ memory }) => memory);
}

const saying = ({ summary, cues }: Pick<Worded, 'summary' | 'cues'>): Set<string> =>
  new Set(words([summary, ...cues].join(' ; ')));

/** Compares what memories say: the share of the shorter one's words, the rare ones counting more, that both have. */
function likeness(memories: readonly Worded[]): (one: ReadonlySet<string>, other: ReadonlySet<string>) => number {
  const found = spread(memories.map(saying));
  const weight = (set: Iterable<string>): number =>
    [...set].reduce((sum, word) => sum + Math.log(1 + (memories.length + 1) / ((found.get(word) ?? 0) + 0.5)), 0);
  return (one, other) => {
    const both = [...one].filter((word) => other.has(word));
    return both.length < 2 ? 0 : weight(both) / Math.min(weight(one), weight(other));
  };
}

/** The memories a new one is close to, the closest first. */
export function closeTo<T extends Worded>(memories: readonly T[], added: Pick<Worded, 'summary' | 'cues'>): T[] {
  const like = likeness(memories);
  const said = saying(added);
  return memories
    .map((memory) => ({ memory, share: like(said, saying(memory)) }))
    .filter(({ share }) => share >= SIMILAR)
    .sort((a, b) => b.share - a.share)
    .slice(0, SIMILAR_MAX)
    .map(({ memory }) => memory);
}

/** Pairs of memories that are close to each other, the closest first, `limit` at most. */
export function closePairs<T extends Worded>(memories: readonly T[], limit: number): (readonly [T, T])[] {
  const like = likeness(memories);
  const said = memories.map((memory) => ({ memory, set: saying(memory) }));
  const pairs = said.flatMap((one, at) =>
    said.slice(at + 1).flatMap((other) => {
      const share = like(one.set, other.set);
      return share >= SIMILAR ? [{ pair: [one.memory, other.memory] as const, share }] : [];
    }),
  );
  return pairs
    .sort((a, b) => b.share - a.share)
    .slice(0, limit)
    .map(({ pair }) => pair);
}
