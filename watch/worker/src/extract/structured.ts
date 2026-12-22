/**
 * Fetch tier 0, structured sources (../../../docs/design.md §4): data a page or an API publishes as data, read before any
 * text. Pure functions over already decoded text:
 *
 * - JSON (JsonSource): the values at a path (jsonpath.ts), one item each and one line, or several for a long value;
 * - JSON-LD (EmbeddedSource KIND_JSON_LD): every `<script type="application/ld+json">` block, `@graph` flattened;
 *   without a path one line per schema.org Product or Offer (name, price and currency, availability);
 * - Next.js page data (KIND_NEXT_DATA): the JSON of `<script id="__NEXT_DATA__">`, with a path.
 *
 * The schema.org availability of the first offer is what AvailabilityTrigger reads, as its short name (`InStock`).
 */
import { ITEMS_MAX, LINE_MAX, LINES_MAX } from '../limits.ts';
import { evaluatePath, parsePath, valueKey, valueLines } from './jsonpath.ts';

export interface Item {
  readonly key: string;
  readonly text: string;
  /** Whether the key is the source's own (an id, a link), not the item's text. */
  readonly named: boolean;
}

export interface Structured {
  readonly lines: string[];
  readonly items: Item[];
  /** The schema.org availability of the first offer (`InStock`), or null. */
  readonly availability: string | null;
  /** Values beyond ITEMS_MAX, or lines beyond LINES_MAX, were dropped. */
  readonly truncated: boolean;
}

/** The availabilities a buyer can act on (AvailabilityTrigger.only_when_available). */
export const AVAILABLE = new Set([
  'InStock',
  'LimitedAvailability',
  'OnlineOnly',
  'InStoreOnly',
  'PreOrder',
  'PreSale',
  'BackOrder',
]);

/** JSON text, or undefined when it does not parse (a block wrapped in HTML comments or CDATA is unwrapped first). */
export function parseJson(text: string): unknown {
  const cleaned = text
    .trim()
    .replace(/^<!--|-->$/g, '')
    .replace(/^\s*\/\/\s*<!\[CDATA\[|\/\/\s*\]\]>\s*$/g, '')
    .trim();
  try {
    return JSON.parse(cleaned) as unknown;
  } catch {
    return undefined;
  }
}

/** Values as items, and their lines (a value too long for one line has one for each of its members). */
function valueItems(values: readonly unknown[]): { lines: string[]; items: Item[]; dropped: boolean } {
  const lines: string[] = [];
  const items = values.map((value) => {
    const own = valueLines(value);
    lines.push(...own);
    return { ...valueKey(value), text: own.join(' ').slice(0, LINE_MAX) };
  });
  return { lines: lines.slice(0, LINES_MAX), items, dropped: lines.length > LINES_MAX };
}

/** The values at `path` of a JSON document as lines and items; null when the path is not valid. */
export function jsonValues(document: unknown, path: string): Structured | null {
  const steps = parsePath(path);
  if (steps === null) return null;
  const { values, truncated } = evaluatePath(document, steps);
  // Without a step that fans out, a single array is read as its elements (a list API's answer).
  const spread = values.length === 1 && Array.isArray(values[0]) ? (values[0] as unknown[]) : values;
  const { lines, items, dropped } = valueItems(spread.slice(0, ITEMS_MAX));
  return { lines, items, availability: null, truncated: truncated || dropped || spread.length > ITEMS_MAX };
}

/** Every schema.org node of JSON-LD blocks: arrays and `@graph` flattened, at most ITEMS_MAX. */
export function jsonLdNodes(blocks: readonly unknown[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const visit = (value: unknown, depth: number) => {
    if (out.length >= ITEMS_MAX || depth > 4) return;
    if (Array.isArray(value)) {
      for (const element of value) visit(element, depth + 1);
    } else if (typeof value === 'object' && value !== null) {
      const record = value as Record<string, unknown>;
      if (Array.isArray(record['@graph'])) visit(record['@graph'], depth + 1);
      if (record['@type'] !== undefined) out.push(record);
    }
  };
  for (const block of blocks) visit(block, 0);
  return out;
}

function types(node: Record<string, unknown>): string[] {
  const type = node['@type'];
  return (Array.isArray(type) ? type : [type]).filter((name): name is string => typeof name === 'string');
}

function text(value: unknown): string {
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

/** A schema.org ItemAvailability as its short name (`https://schema.org/InStock` is `InStock`). */
export function availabilityName(value: unknown): string {
  const raw = text(value);
  return raw.replace(/^https?:\/\/schema\.org\//i, '').replace(/^schema:/i, '');
}

function offersOf(node: Record<string, unknown>): Record<string, unknown>[] {
  const offers = node['offers'];
  const list = Array.isArray(offers) ? offers : offers === undefined ? [] : [offers];
  const out: Record<string, unknown>[] = [];
  for (const offer of list) {
    if (typeof offer !== 'object' || offer === null) continue;
    const record = offer as Record<string, unknown>;
    // An AggregateOffer lists its offers again, or gives a low and high price.
    if (Array.isArray(record['offers'])) out.push(...offersOf(record));
    else out.push(record);
  }
  return out;
}

function offerLine(name: string, offer: Record<string, unknown>): string {
  const price = text(offer['price'] ?? offer['lowPrice']);
  const currency = text(offer['priceCurrency']);
  const availability = availabilityName(offer['availability']);
  const parts = [name === '' ? '(商品)' : name];
  if (price !== '') parts.push(currency === '' ? price : `${price} ${currency}`);
  if (availability !== '') parts.push(availability);
  return parts.join(' — ').slice(0, LINE_MAX);
}

/** An offer's item, keyed by the first of `ids` it has, else by its line. */
function offerItem(ids: readonly unknown[], line: string): Item {
  const key = ids.map(text).find((id) => id !== '');
  return { key: key ?? line, text: line, named: key !== undefined };
}

/** The products and offers of JSON-LD blocks as lines (one per offer), and the first offer's availability. */
export function jsonLdProducts(blocks: readonly unknown[]): Structured {
  const lines: string[] = [];
  const items: Item[] = [];
  let availability: string | null = null;
  for (const node of jsonLdNodes(blocks)) {
    const kinds = types(node);
    const isProduct = kinds.some(
      (kind) => kind === 'Product' || kind === 'ProductGroup' || kind === 'IndividualProduct',
    );
    const isOffer = kinds.some((kind) => kind === 'Offer' || kind === 'AggregateOffer');
    if (!isProduct && !isOffer) continue;
    const name = text(node['name']);
    const offers = isOffer ? [node] : offersOf(node);
    if (offers.length === 0 && isProduct) {
      const line = offerLine(name, {});
      lines.push(line);
      items.push(offerItem([node['sku'], node['@id']], line));
    }
    for (const offer of offers) {
      const line = offerLine(name, offer);
      lines.push(line);
      items.push(offerItem([offer['sku'], offer['url'], node['sku']], line));
      const found = availabilityName(offer['availability']);
      if (availability === null && found !== '') availability = found;
    }
    if (lines.length > ITEMS_MAX) break;
  }
  return {
    lines: lines.slice(0, ITEMS_MAX),
    items: items.slice(0, ITEMS_MAX),
    availability,
    truncated: lines.length > ITEMS_MAX,
  };
}

/** JSON-LD blocks read through `path` (each block is a document), or the products without one. */
export function readJsonLd(texts: readonly string[], path: string): Structured | null {
  const blocks = texts.map(parseJson).filter((block) => block !== undefined);
  if (blocks.length === 0) return null;
  const products = jsonLdProducts(blocks);
  if (path === '' || path === '$') return products;
  const steps = parsePath(path);
  if (steps === null) return null;
  const found = blocks.map((block) => evaluatePath(block, steps));
  const values = found.flatMap((block) => block.values);
  const { lines, items, dropped } = valueItems(values.slice(0, ITEMS_MAX));
  const truncated = dropped || values.length > ITEMS_MAX || found.some((block) => block.truncated);
  return { lines, items, availability: products.availability, truncated };
}
