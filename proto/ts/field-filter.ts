/**
 * The AIP-160 filters of a list that also restricts fields (Mail Hero's messages and deliveries, Todofy's mail events):
 * a conjunction of global literals and field restrictions.
 *
 *   filter      = [ term { ( WS | WS "AND" WS ) term } ]   (whitespace around the whole is ignored)
 *   term        = restriction | literal
 *   restriction = field [WS] comparator [WS] value
 *   field       = a lower-case letter, then lower-case letters, digits or "_"      (`delivery_state`)
 *   comparator  = "=" | "<" | "<=" | ">" | ">="
 *   value       = bare | quoted
 *   literal     = bare | quoted
 *   bare        = a letter, digit or "_", then letters, digits, "_" or "-"         (`FAILED`, `true`)
 *   quoted      = '"' { char | '\"' | '\\' } '"'  or the same with "'"         (`"2026-10-01T00:00:00Z"`)
 *
 * The subset for a search box alone (./filter.ts) has literals only and refuses restrictions on purpose. Everything
 * else AIP-160 defines is refused rather than read with another meaning: OR, NOT and `-` (negation), `!=` and `:` (has),
 * member traversal (`a.b`), functions, parentheses and wildcards. Which fields, comparators and values a list takes is
 * the list's own (`restrictionsBy`, `instantOf`). The quoting, escapes and bare words are ./filter.ts's:
 * test/field-filter.test.ts runs its corpus (testdata/filter-cases.json) here, so the two read every literal alike and
 * differ only where this one reads a comparison as a restriction.
 */

export class FilterError extends Error {}

/** A field restriction: `field comparator value`. */
export interface Restriction {
  readonly field: string;
  readonly comparator: '=' | '<' | '<=' | '>' | '>=';
  readonly value: string;
  /** The value was a quoted string (a time, a resource name), not a bare word (an enum name, true or false). */
  readonly quoted: boolean;
}
export interface Filter {
  readonly literals: readonly string[];
  readonly restrictions: readonly Restriction[];
}

const BARE = /^[\p{L}\p{N}_][\p{L}\p{N}_-]*$/u;
const FIELD = /^[a-z][a-z0-9_]*$/;
const SPACE = /\s/u;
const KEYWORDS = new Set(['AND', 'OR', 'NOT']);
const COMPARATOR_START = new Set(['=', '<', '>', '!', ':']);

type Token =
  | { readonly kind: 'word'; readonly text: string }
  | { readonly kind: 'string'; readonly text: string }
  | { readonly kind: 'comparator'; readonly text: Restriction['comparator'] };

/** A token read at some index, and the index after it. */
interface Scanned {
  readonly token: Token;
  readonly end: number;
}

/** The quoted string that opens with `quote` at `start`. */
function quotedAt(filter: string, start: number, quote: string): Scanned {
  let text = '';
  let j = start + 1;
  for (;;) {
    if (j >= filter.length) throw new FilterError('an unterminated string');
    const next = filter[j] ?? '';
    if (next === quote) break;
    if (next === '\\') {
      const escaped = filter[j + 1] ?? '';
      if (escaped !== '"' && escaped !== "'" && escaped !== '\\') throw new FilterError('an unsupported escape');
      text += escaped;
      j += 2;
    } else {
      text += next;
      j += 1;
    }
  }
  const end = j + 1;
  // A quoted string ends a token: `"a"b` is not two terms.
  if (end < filter.length && !SPACE.test(filter[end] ?? '') && !COMPARATOR_START.has(filter[end] ?? ''))
    throw new FilterError('a string runs into other text');
  return { token: { kind: 'string', text }, end };
}

/** The comparator that starts with `char` at `start`. */
function comparatorAt(filter: string, start: number, char: string): Scanned {
  const two = filter.slice(start, start + 2);
  if (two === '<=' || two === '>=') return { token: { kind: 'comparator', text: two }, end: start + 2 };
  if (char === '=' || char === '<' || char === '>')
    return { token: { kind: 'comparator', text: char }, end: start + 1 };
  throw new FilterError('only =, <, <=, > and >= compare');
}

/** The word at `start`: up to whitespace, a comparator or a quote. */
function wordAt(filter: string, start: number): Scanned {
  let end = start;
  while (
    end < filter.length &&
    !SPACE.test(filter[end] ?? '') &&
    !COMPARATOR_START.has(filter[end] ?? '') &&
    filter[end] !== '"' &&
    filter[end] !== "'"
  )
    end += 1;
  return { token: { kind: 'word', text: filter.slice(start, end) }, end };
}

function tokens(filter: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < filter.length) {
    const char = filter[i] ?? '';
    if (SPACE.test(char)) {
      i += 1;
      continue;
    }
    let scanned: Scanned;
    if (char === '"' || char === "'") scanned = quotedAt(filter, i, char);
    else if (COMPARATOR_START.has(char)) scanned = comparatorAt(filter, i, char);
    else scanned = wordAt(filter, i);
    out.push(scanned.token);
    i = scanned.end;
  }
  return out;
}

/** The restriction `token comparator value`. */
function restrictionOf(token: Token, comparator: Restriction['comparator'], value: Token | undefined): Restriction {
  if (token.kind !== 'word' || !FIELD.test(token.text)) throw new FilterError('a comparison needs a field name');
  if (value === undefined || value.kind === 'comparator') throw new FilterError('a comparison needs a value');
  if (value.kind === 'word' && (!BARE.test(value.text) || KEYWORDS.has(value.text)))
    throw new FilterError('a value is a bare word or a quoted string');
  return { field: token.text, comparator, value: value.text, quoted: value.kind === 'string' };
}

/** The global literal `token`. */
function literalOf(token: Token): string {
  if (token.kind === 'string') {
    if (token.text.trim() === '') throw new FilterError('an empty string');
    return token.text;
  }
  if (token.kind === 'word') {
    if (KEYWORDS.has(token.text)) throw new FilterError('only AND is supported');
    if (!BARE.test(token.text)) throw new FilterError('only literals and comparisons are supported');
    return token.text;
  }
  throw new FilterError('a comparison needs a field');
}

/**
 * The literals and restrictions of `filter`, in order; throws FilterError (answer INVALID_ARGUMENT) for anything
 * outside the grammar above, or for a filter longer than `maxLength` characters.
 */
export function parseFilter(filter: string, maxLength: number): Filter {
  if (filter.length > maxLength) throw new FilterError('the filter is too long');
  const list = tokens(filter);
  const literals: string[] = [];
  const restrictions: Restriction[] = [];
  let expectTerm = true;
  let i = 0;
  for (let token = list[i]; token !== undefined; token = list[i]) {
    if (token.kind === 'word' && token.text === 'AND') {
      if (expectTerm) throw new FilterError('AND needs a term on both sides');
      expectTerm = true;
      i += 1;
      continue;
    }
    if (!expectTerm && token.kind === 'comparator') throw new FilterError('a comparison needs a field');
    const next = list[i + 1];
    if (next?.kind === 'comparator') {
      restrictions.push(restrictionOf(token, next.text, list[i + 2]));
      i += 3;
    } else {
      literals.push(literalOf(token));
      i += 1;
    }
    expectTerm = false;
  }
  if (expectTerm && (literals.length > 0 || restrictions.length > 0))
    throw new FilterError('AND needs a term on both sides');
  return { literals, restrictions };
}

/**
 * The restrictions by `field comparator` (`receive_time >=`): only the fields and comparators `allowed` names, each pair
 * at most once; FilterError otherwise.
 */
export function restrictionsBy(
  restrictions: readonly Restriction[],
  allowed: Readonly<Record<string, readonly Restriction['comparator'][]>>,
): Map<string, Restriction> {
  const found = new Map<string, Restriction>();
  for (const restriction of restrictions) {
    const key = `${restriction.field} ${restriction.comparator}`;
    const comparators = Object.hasOwn(allowed, restriction.field) ? allowed[restriction.field] : undefined;
    if (!comparators?.includes(restriction.comparator) || found.has(key))
      throw new FilterError('a restriction this list does not take');
    found.set(key, restriction);
  }
  return found;
}

const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * The instant of a time restriction (epoch ms): a quoted RFC 3339 string with its zone, FilterError otherwise. Date.parse
 * alone also takes a local time without a zone, which would mean another range on another machine, and rolls a day that
 * does not exist over to the next month.
 */
export function instantOf(restriction: Restriction): number {
  const parts = restriction.quoted ? INSTANT.exec(restriction.value) : null;
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0] = (parts ?? []).slice(1).map(Number);
  const real = day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate() && month >= 1 && month <= 12;
  const ms = Date.parse(restriction.value);
  if (parts === null || !real || hour > 23 || minute > 59 || second > 59 || !Number.isFinite(ms))
    throw new FilterError('a time is a quoted RFC 3339 string with its zone');
  return ms;
}
