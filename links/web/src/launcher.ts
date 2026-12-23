/**
 * The launcher's pure logic (../../docs/design.md §10): what the search box matches and in which order, what Enter
 * opens, how a typed rest becomes a short-link path, the edit form's values, and how an import file is cut into
 * requests the API accepts. No DOM and no network here (view.ts and api.ts), so every rule is a unit test.
 */
import { timestampDate, timestampFromDate, type Timestamp } from '@ziyixi/proto/protobuf/wkt';
import { Link_PathMode, Link_Visibility, type Link, type LinkSchema } from '@ziyixi/proto/links/ui/v1/link_pb';
import { ImportProblem_Reason } from '@ziyixi/proto/links/ui/v1/links_ui_service_pb';
import type { MessageInitShape } from '@ziyixi/proto/protobuf';
import {
  IMPORT_CHARS_MAX,
  IMPORT_LINES_MAX,
  KEY_PATTERN,
  PATH_PLACEHOLDER,
  RESERVED_KEYS,
  TAG_PATTERN,
  TAGS_MAX,
} from '../../worker/src/limits.ts';

export function keyOf(link: Link): string {
  return link.name.startsWith('links/') ? link.name.slice('links/'.length) : link.name;
}

/** Lower-cases ASCII letters only, as the Worker does with keys. */
export function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 32));
}

/** Whether `text` may be a new key: the Worker's pattern and not reserved (case-insensitive). */
export function isNewKey(text: string): boolean {
  const key = asciiLower(text);
  return KEY_PATTERN.test(key) && !RESERVED_KEYS.has(key);
}

export function isDeleted(link: Link): boolean {
  return link.deleteTime !== undefined;
}

export function isExpired(link: Link, now: number): boolean {
  return link.expireTime !== undefined && timestampDate(link.expireTime).getTime() <= now;
}

/** What the search box holds: the key typed first, and the rest of the line (a path to pass through). */
export interface Query {
  readonly key: string;
  readonly rest: string;
}

/** `gh ziyixi/todofy` is the key `gh` with the rest `ziyixi/todofy`; a `/` also ends the key (`gh/ziyixi`). */
export function parseQuery(text: string): Query {
  const trimmed = text.trim();
  const end = trimmed.search(/[\s/]/);
  if (end === -1) return { key: asciiLower(trimmed), rest: '' };
  return {
    key: asciiLower(trimmed.slice(0, end)),
    rest: trimmed
      .slice(end + 1)
      .trim()
      .replace(/^\/+/, ''),
  };
}

/** The same-origin path that follows a key with a rest: each segment percent-encoded (the Worker decodes it). */
export function shortPath(key: string, rest = ''): string {
  const segments = rest === '' ? [] : rest.split('/').map((segment) => encodeURIComponent(segment));
  return `/${key}${segments.length === 0 ? '' : `/${segments.join('/')}`}`;
}

/**
 * The links that match a query, best first: the exact key, then keys that start with it, then keys that contain
 * it, then links whose description, target or tags contain it (case-insensitively); key order within each. An
 * empty query lists every link in key order.
 */
export function rank(links: readonly Link[], text: string): Link[] {
  const query = parseQuery(text);
  if (query.key === '') return links.toSorted((a, b) => keyOf(a).localeCompare(keyOf(b)));
  const needle = asciiLower(text.trim()).split(/\s+/)[0] ?? '';
  const scored: { link: Link; score: number }[] = [];
  for (const link of links) {
    const key = keyOf(link);
    let score: number;
    if (key === query.key) score = 0;
    else if (key.startsWith(query.key)) score = 1;
    else if (key.includes(query.key)) score = 2;
    else if ([link.description, link.target, ...link.tags].some((field) => asciiLower(field).includes(needle)))
      score = 3;
    else continue;
    scored.push({ link, score });
  }
  return scored.sort((a, b) => a.score - b.score || keyOf(a.link).localeCompare(keyOf(b.link))).map(({ link }) => link);
}

// ---- the edit form ----------------------------------------------------------------------------------------------------

export type ModeName = 'exact' | 'append' | 'template';
export type VisibilityName = 'private' | 'public';

/** The edit form's values, as the inputs hold them. */
export interface FormValues {
  readonly key: string;
  readonly target: string;
  readonly mode: ModeName;
  readonly visibility: VisibilityName;
  readonly description: string;
  /** Comma- or space-separated. */
  readonly tags: string;
  /** A `YYYY-MM-DD` date (the link stops at the end of that day, in this browser's zone), or ''. */
  readonly expire: string;
}

const MODE_VALUES: Readonly<Record<ModeName, Link_PathMode>> = {
  exact: Link_PathMode.EXACT,
  append: Link_PathMode.APPEND,
  template: Link_PathMode.TEMPLATE,
};
const VISIBILITY_VALUES: Readonly<Record<VisibilityName, Link_Visibility>> = {
  private: Link_Visibility.PRIVATE,
  public: Link_Visibility.PUBLIC,
};

function modeName(value: Link_PathMode): ModeName {
  return value === Link_PathMode.APPEND ? 'append' : value === Link_PathMode.TEMPLATE ? 'template' : 'exact';
}

/** The form of a new link, or of an existing one. */
export function formValues(link: Link | null, key = ''): FormValues {
  if (link === null)
    return { key, target: '', mode: 'exact', visibility: 'private', description: '', tags: '', expire: '' };
  return {
    key: keyOf(link),
    target: link.target,
    mode: modeName(link.pathMode),
    visibility: link.visibility === Link_Visibility.PUBLIC ? 'public' : 'private',
    // On one line, as the input holds it: an import can bring a line break, which is not something typed.
    description: link.description.replace(/\s*[\r\n]\s*/g, ' '),
    tags: link.tags.join(', '),
    expire: link.expireTime === undefined ? '' : dateInput(link.expireTime),
  };
}

/** The tags typed (comma or space separated), lower-cased; null when they break the Worker's rule. */
export function parseTags(text: string): string[] | null {
  const tags = text
    .split(/[\s,，]+/)
    .filter(Boolean)
    .map(asciiLower);
  if (tags.length > TAGS_MAX || new Set(tags).size !== tags.length || !tags.every((tag) => TAG_PATTERN.test(tag)))
    return null;
  return tags;
}

/** The last day a link resolves, as a date input shows it: the day before its expire_time, in this zone. */
export function dateInput(expire: Timestamp): string {
  const date = new Date(timestampDate(expire).getTime() - 1);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The expire_time of a date input: the start of the next day in this zone (the link resolves through that date). */
export function expireOf(value: string): Timestamp | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return undefined;
  return timestampFromDate(new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + 1));
}

/** The Link fields the form sets. */
export type LinkFields = MessageInitShape<typeof LinkSchema>;

/** The fields of a Link the form sets (the Worker validates the target). Null when the tags break their rule. */
export function linkFields(values: FormValues): LinkFields | null {
  const tags = parseTags(values.tags);
  if (tags === null) return null;
  return {
    target: values.target.trim(),
    pathMode: MODE_VALUES[values.mode],
    visibility: VISIBILITY_VALUES[values.visibility],
    description: values.description.trim(),
    tags,
    expireTime: expireOf(values.expire),
  };
}

/** Why the target does not fit the chosen 路径, or '': the Worker answers every bad target with one and the same text. */
export function targetProblem(values: FormValues): string {
  const places = values.target.split(PATH_PLACEHOLDER).length - 1;
  if (values.mode !== 'template') return places === 0 ? '' : `${PATH_PLACEHOLDER} 只能用在模板里`;
  if (places === 0) return `模板的目标网址里要有 ${PATH_PLACEHOLDER}`;
  return places === 1 ? '' : `模板的目标网址里只能有一个 ${PATH_PLACEHOLDER}`;
}

/** The fields an edit can change, by the name the form gives them. */
const EDITED: readonly (readonly [keyof FormValues, string])[] = [
  ['target', '目标网址'],
  ['mode', '路径'],
  ['visibility', '可见性'],
  ['description', '描述'],
  ['tags', '标签'],
  ['expire', '最后有效日期'],
];

export function sameValues(a: FormValues, b: FormValues): boolean {
  return a.key === b.key && EDITED.every(([field]) => a[field] === b[field]);
}

/**
 * An edit over a link that changed meanwhile: the fields typed in stay, the rest come from the current link. `both`
 * names the fields that were changed here and there, each to something else.
 */
export function mergeValues(
  opened: FormValues,
  typed: FormValues,
  current: FormValues,
): { readonly values: FormValues; readonly both: readonly string[] } {
  const mine = EDITED.filter(([field]) => typed[field] !== opened[field]);
  return {
    values: { ...current, ...Object.fromEntries(mine.map(([field]) => [field, typed[field]])) },
    both: mine
      .filter(([field]) => current[field] !== opened[field] && current[field] !== typed[field])
      .map(([, name]) => name),
  };
}

// ---- import ------------------------------------------------------------------------------------------------------------

/** One ImportLinks request's share of a file: its non-blank lines, and the file line number of each. */
export interface ImportChunk {
  readonly content: string;
  readonly lines: readonly number[];
}

/**
 * Cuts a JSON Lines file into requests of at most IMPORT_LINES_MAX lines and IMPORT_CHARS_MAX characters, never
 * splitting a line and leaving blank lines out. A single line longer than the limit is a request of its own (the
 * Worker refuses it). The Worker numbers a request's lines from 1; `lines` maps them back to the file.
 */
export function importChunks(text: string): ImportChunk[] {
  const chunks: ImportChunk[] = [];
  let lines: string[] = [];
  let numbers: number[] = [];
  let chars = 0;
  const flush = () => {
    if (lines.length > 0) chunks.push({ content: lines.join('\n'), lines: numbers });
    lines = [];
    numbers = [];
    chars = 0;
  };
  text.split('\n').forEach((raw, index) => {
    const line = raw.replace(/\r$/, '');
    if (line.trim() === '') return;
    if (lines.length === IMPORT_LINES_MAX || (lines.length > 0 && chars + line.length + 1 > IMPORT_CHARS_MAX)) flush();
    lines.push(line);
    numbers.push(index + 1);
    chars += line.length + 1;
  });
  flush();
  return chunks;
}

/** Why a line of the file was not taken in, as it follows `第 3 行`. */
const SKIPPED: Readonly<Record<ImportProblem_Reason, string>> = {
  [ImportProblem_Reason.UNSPECIFIED]: '没有导入',
  [ImportProblem_Reason.INVALID_LINE]: '格式不对',
  [ImportProblem_Reason.INVALID_KEY]: '短链接名不对',
  [ImportProblem_Reason.RESERVED_KEY]: '用了保留名',
  [ImportProblem_Reason.INVALID_VALUE]: '目标网址或别的内容不对',
  [ImportProblem_Reason.DUPLICATE_KEY]: '和前面的行重名',
  [ImportProblem_Reason.LINK_EXISTS]: '已存在',
  [ImportProblem_Reason.LINK_DELETED]: '已删除，要先恢复',
  [ImportProblem_Reason.LINKS_FULL]: '放不下，短链接数量已达上限',
};
/** Up to this many lines are named one by one. */
const LINES_NAMED = 10;

/** A line of the file that was left out, and why. */
export interface SkippedLine {
  readonly line: number;
  readonly reason: ImportProblem_Reason;
}

/** What an import did: `已导入 149 个，跳过 2 行：第 6 行已存在；第 121 行格式不对`. */
export function importSummary(created: number, skipped: readonly SkippedLine[]): string {
  if (skipped.length === 0) return `已导入 ${String(created)} 个`;
  const parts = [...new Set(skipped.map(({ reason }) => reason))].map((why) => {
    const lines = skipped.filter(({ reason }) => reason === why).map(({ line }) => String(line));
    return lines.length > LINES_NAMED
      ? `${String(lines.length)} 行${SKIPPED[why]}（从第 ${String(lines[0])} 行起）`
      : `第 ${lines.join('、')} 行${SKIPPED[why]}`;
  });
  return `已导入 ${String(created)} 个，跳过 ${String(skipped.length)} 行：${parts.join('；')}`;
}

/** The file name of an export taken at `now`: links-YYYY-MM-DD.jsonl (this zone's date). */
export function exportName(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `links-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.jsonl`;
}
