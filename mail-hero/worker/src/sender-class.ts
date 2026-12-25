/**
 * The sender class of an incoming message, as the email handler can tell it before it reserves anything (ingest.ts).
 *
 * `trusted`: the envelope sender is the owner's own address (ACCESS_OWNER or one of ACCESS_OWNER_ALIASES) or its
 * forwarding form (`local+caf_=…@domain`, what Gmail's forwarding sends from), and the receiving server's own
 * authentication header (the topmost one, written by mx.cloudflare.net) says SPF passed for the envelope's domain.
 * Everything else is `untrusted`. `auth` names which header carried that pass (`none` when none did), so the counts
 * show which headers the receiving server actually adds.
 *
 * INGEST_SENDER_POLICY (wrangler.toml) decides what the class does: `observe`, the default and anything else, only
 * counts it (coordinator.ts intake facts, ops status counters); `enforce` gives untrusted mail its own smaller daily
 * share and refuses it for good once that share is used (intake.ts). Only codes, counts and a salted hash of the
 * envelope sender are kept, never an address.
 */
import type { Env } from './types.ts';

export type SenderClass = 'trusted' | 'untrusted';
export type AuthSource = 'arc' | 'results' | 'received_spf' | 'none';
export type SenderPolicy = 'observe' | 'enforce';
export const SENDER_CLASSES: readonly SenderClass[] = ['trusted', 'untrusted'];
export const AUTH_SOURCES: readonly AuthSource[] = ['arc', 'results', 'received_spf', 'none'];
/** The receiving server's authserv-id (RFC 8601): only its own header counts. */
const RECEIVER = 'mx.cloudflare.net';
/** Gmail ignores dots in its own local parts. */
const DOTLESS_DOMAINS = new Set(['gmail.com', 'googlemail.com']);
/** Maximum characters scanned from a header's joined value when isolating its topmost entry. */
const HEADER_SCAN_LIMIT = 8000;
/** Valid DNS host name (with optional trailing dot) for `smtp.mailfrom` / `envelope-from` domains. */
const DOMAIN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.?$/;

export interface Sender {
  readonly senderClass: SenderClass;
  readonly auth: AuthSource;
  /** 16 hex characters of a salted SHA-256 of the lower-case envelope sender; '' without one. */
  readonly hash: string;
}

export function senderPolicy(env: Pick<Env, 'INGEST_SENDER_POLICY'>): SenderPolicy {
  return env.INGEST_SENDER_POLICY === 'enforce' ? 'enforce' : 'observe';
}

function split(address: string): { local: string; domain: string } | null {
  const at = address.lastIndexOf('@');
  if (at <= 0 || at === address.length - 1) return null;
  return {
    local: address.slice(0, at).toLowerCase(),
    domain: address
      .slice(at + 1)
      .toLowerCase()
      .replace(/\.$/, ''),
  };
}

/** Whether `from` is one of the owner's addresses or its `+caf_=` forwarding form. */
export function ownerEnvelope(from: string, owners: readonly unknown[]): boolean {
  const sender = split(from.trim());
  if (!sender) return false;
  const plus = sender.local.indexOf('+caf_=');
  const base = plus < 0 ? sender.local : sender.local.slice(0, plus);
  for (const owner of owners) {
    const known = typeof owner === 'string' ? split(owner.trim()) : null;
    if (!known || known.domain !== sender.domain) continue;
    const dotless = DOTLESS_DOMAINS.has(known.domain);
    if ((dotless ? known.local.replaceAll('.', '') : known.local) === (dotless ? base.replaceAll('.', '') : base))
      return true;
  }
  return false;
}

/** Updates `( … )` nesting and `" … "` state for one non-escaped character, returning whether it lies in a comment. */
function stepHeaderState(state: { nesting: number; inQuote: boolean }, char: string): boolean {
  const wasComment = state.nesting > 0;
  if (char === '"') state.inQuote = !state.inQuote;
  else if (!state.inQuote && char === '(') state.nesting++;
  else if (!state.inQuote && char === ')' && wasComment) state.nesting--;
  return wasComment || state.nesting > 0;
}

/**
 * A header value with every comment `( … )` (nested) turned into spaces while top-level quoted strings `" … "` stay
 * intact so quoted addresses (`envelope-from="…"` or `smtp.mailfrom="…"`) remain readable without letting `;`, `=` or
 * `,` inside them act as structure; null when a comment or quote is left open. With `stopAtComma`, scanning stops at
 * the first unquoted, uncommented `,` (where Fetch `Headers` joins repeated headers), so lower headers cannot corrupt
 * or truncate the topmost one.
 */
export function blankComments(value: string, stopAtComma = false): string | null {
  const out: string[] = [];
  const limit = Math.min(value.length, HEADER_SCAN_LIMIT);
  const state = { nesting: 0, inQuote: false };
  for (let index = 0; index < limit; index++) {
    const char = value.charAt(index);
    const inComment = state.nesting > 0;
    const emit = (part: string) => out.push(inComment ? ' ' : part);
    if (stopAtComma && !inComment && !state.inQuote && char === ',') break;
    if ((inComment || state.inQuote) && char === '\\') {
      emit(char);
      if (++index < limit) emit(value.charAt(index));
      continue;
    }
    out.push(stepHeaderState(state, char) ? ' ' : char);
  }
  return state.inQuote || state.nesting > 0 ? null : out.join('');
}

/** The topmost of a header's values (Headers joins repeated ones with ', '), comments blanked; '' when absent/malformed. */
function topmost(headers: Headers, name: string): string {
  const joined = headers.get(name);
  if (joined === null) return '';
  return (blankComments(joined, true) ?? '').toLowerCase();
}

/** Splits `value` on `separator`, ignoring occurrences inside `" … "` (with `\` escapes). */
function splitUnquoted(value: string, separator: string): string[] {
  const parts: string[] = [];
  let start = 0,
    inQuote = false;
  for (let index = 0; index < value.length; index++) {
    const char = value.charAt(index);
    if (inQuote && char === '\\') {
      index++;
      continue;
    }
    if (char === '"') inQuote = !inQuote;
    else if (!inQuote && char === separator) {
      parts.push(value.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

/** Unquotes a single `" … "` quoted-string (with `\` escapes); null when malformed or containing an unescaped quote. */
function unquoteString(quoted: string): string | null {
  if (quoted.length < 2 || !quoted.startsWith('"') || !quoted.endsWith('"')) return null;
  let out = '';
  for (let index = 1; index < quoted.length - 1; index++) {
    const char = quoted.charAt(index);
    if (char === '\\') {
      if (index + 1 >= quoted.length - 1) return null;
      out += quoted.charAt(++index);
    } else if (char === '"') {
      return null;
    } else {
      out += char;
    }
  }
  return out;
}

/** Strips optional surrounding `< … >` and returns the domain part (or bare domain when allowed). */
function domainPart(address: string, allowBareDomain: boolean): string | null {
  let value = address.trim();
  if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1).trim();
  const at = value.lastIndexOf('@');
  if (at === 0 && !allowBareDomain) return null;
  const candidate = at < 0 ? (allowBareDomain ? value : '') : at === value.length - 1 ? '' : value.slice(at + 1);
  return candidate && DOMAIN.test(candidate) ? candidate.replace(/\.$/, '') : null;
}

/** Extracts the lower-case domain from a mailfrom / envelope-from value (plain, `<…>`, `"…"`, or `"local"@domain`). */
function mailDomain(raw: string, allowBareDomain: boolean): string | null {
  let value = raw.trim();
  if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1).trim();
  if (!value.includes('"')) return domainPart(value, allowBareDomain);
  const whole = unquoteString(value);
  if (whole !== null) return domainPart(whole, allowBareDomain);
  const close = value.lastIndexOf('"');
  if (!value.startsWith('"') || close <= 0 || value.charAt(close + 1) !== '@') return null;
  if (unquoteString(value.slice(0, close + 1)) === null) return null;
  const candidate = value.slice(close + 2);
  return candidate && DOMAIN.test(candidate) ? candidate.replace(/\.$/, '') : null;
}

/** Reads one property value from `clause` at `start`, keeping `" … "` quoted segments intact. */
function readPropValue(clause: string, start: number): { readonly value: string; readonly end: number } | null {
  let index = start,
    inQuote = false;
  while (index < clause.length) {
    const char = clause.charAt(index);
    if (inQuote && char === '\\') {
      index += 2;
      continue;
    }
    if (char === '"') inQuote = !inQuote;
    else if (!inQuote && /\s/.test(char)) break;
    index++;
  }
  return inQuote || index === start ? null : { value: clause.slice(start, index), end: index };
}

/** Reads `key = value` pairs from a comment-stripped clause, keeping `" … "` quoted parts intact inside values. */
function readProperties(clause: string): Array<readonly [string, string]> | null {
  const props: Array<readonly [string, string]> = [];
  let index = 0;
  const skipSpace = () => {
    while (index < clause.length && /\s/.test(clause.charAt(index))) index++;
  };
  while (index < clause.length) {
    skipSpace();
    if (index >= clause.length) break;
    const keyStart = index;
    while (index < clause.length && /[a-z0-9._/-]/.test(clause.charAt(index))) index++;
    const key = clause.slice(keyStart, index);
    skipSpace();
    if (!key || clause.charAt(index) !== '=') return null;
    index++;
    skipSpace();
    const parsed = readPropValue(clause, index);
    if (parsed === null) return null;
    props.push([key, parsed.value]);
    index = parsed.end;
  }
  return props;
}

/**
 * Whether `results` (an Authentication-Results' resinfo list) carries an unambiguous `spf=pass` for `domain`'s
 * envelope sender (`smtp.mailfrom`). Receiving servers such as mx.cloudflare.net also record a separate `spf=…`
 * entry for `smtp.helo`, which does not authenticate `MAIL FROM` and is ignored when it has no `smtp.mailfrom`.
 */
function spfPass(results: readonly string[], domain: string): boolean {
  const spfEntries = results.filter((result) => /^\s*spf\s*=/.test(result));
  const mailFromEntries: Array<Array<readonly [string, string]>> = [];
  for (const entry of spfEntries) {
    const props = readProperties(entry);
    if (!props || props[0]?.[0] !== 'spf') return false;
    const hasMailFrom = props.some(([key]) => key === 'smtp.mailfrom');
    const hasHelo = props.some(([key]) => key === 'smtp.helo');
    if (!hasMailFrom && hasHelo) continue;
    mailFromEntries.push(props);
  }
  if (mailFromEntries.length !== 1) return false;
  const props = mailFromEntries[0];
  if (props?.[0]?.[1] !== 'pass') return false;
  const mailFroms = props.filter(([key]) => key === 'smtp.mailfrom');
  const onlyMailFrom = mailFroms.length === 1 ? mailFroms[0]?.[1] : undefined;
  return onlyMailFrom !== undefined && mailDomain(onlyMailFrom, true) === domain;
}

/** Whether a comment-stripped topmost `Received-SPF` header says SPF passed for `domain`'s `envelope-from`. */
function receivedSpfPass(received: string, domain: string): boolean {
  if (!/^\s*pass\b/.test(received)) return false;
  const pairs = new Map<string, string>();
  const clauses = splitUnquoted(received, ';');
  for (let index = 0; index < clauses.length; index++) {
    const clause = clauses[index] ?? '';
    const raw = (index === 0 ? clause.replace(/^\s*pass\b/, '') : clause).trim();
    if (!raw) continue;
    const props = readProperties(raw);
    if (!props || props.length !== 1) return false;
    const pair = props[0];
    if (!pair || pairs.has(pair[0])) return false;
    pairs.set(pair[0], pair[1]);
  }
  const identity = pairs.get('identity');
  if (identity !== undefined && identity !== 'mailfrom') return false;
  const receiver = pairs.get('receiver')?.replace(/\.$/, '');
  return receiver === RECEIVER && mailDomain(pairs.get('envelope-from') ?? '', false) === domain;
}

/** Which of the receiving server's own headers says SPF passed for `domain`. */
export function spfSource(headers: Headers, domain: string): AuthSource {
  const arc = splitUnquoted(topmost(headers, 'arc-authentication-results'), ';');
  if (/^\s*i\s*=\s*\d+\s*$/.test(arc[0] ?? '') && arc[1]?.trim().split(/\s+/)[0] === RECEIVER) {
    if (spfPass(arc.slice(2), domain)) return 'arc';
  }
  const results = splitUnquoted(topmost(headers, 'authentication-results'), ';');
  if (results[0]?.trim().split(/\s+/)[0] === RECEIVER && spfPass(results.slice(1), domain)) return 'results';
  if (receivedSpfPass(topmost(headers, 'received-spf'), domain)) return 'received_spf';
  return 'none';
}

export async function senderHash(from: string): Promise<string> {
  const address = from.trim().toLowerCase();
  if (!address) return '';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`mail-hero-sender:${address}`));
  return Array.from(new Uint8Array(digest).slice(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function classifySender(
  message: Pick<ForwardableEmailMessage, 'from' | 'headers'>,
  env: Pick<Env, 'ACCESS_OWNER' | 'ACCESS_OWNER_ALIASES'>,
): Promise<Sender> {
  let auth: AuthSource = 'none',
    owner = false;
  try {
    const domain = split(message.from.trim())?.domain ?? '';
    if (domain) auth = spfSource(message.headers, domain);
    const owners = [env.ACCESS_OWNER, ...(env.ACCESS_OWNER_ALIASES ?? '').split(',')];
    owner = ownerEnvelope(message.from, owners);
  } catch {
    /* what cannot be read proves nothing: untrusted, and the mail is still taken */
  }
  return {
    senderClass: auth !== 'none' && owner ? 'trusted' : 'untrusted',
    auth,
    hash: await senderHash(message.from).catch(() => ''),
  };
}
