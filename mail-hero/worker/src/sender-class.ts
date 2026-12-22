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

/**
 * A header value with every comment `( … )` (nested) and quoted string `" … "` turned into spaces, so nothing the
 * sender chose inside them (a quoted envelope local part may hold `;`, `=` or `,`) reads as structure; null when one
 * is left open. A backslash takes the next character along inside either.
 */
export function blankComments(value: string): string | null {
  const out: string[] = [];
  let nesting = 0,
    inQuote = false;
  for (let index = 0; index < value.length; index++) {
    const char = value.charAt(index);
    const opaque = inQuote || nesting > 0;
    if (opaque && char === '\\') {
      out.push(' ');
      if (index + 1 < value.length) out.push(' ');
      index++;
      continue;
    }
    if (char === '"') inQuote = !inQuote;
    else if (!inQuote && char === '(') nesting++;
    else if (!inQuote && char === ')' && nesting > 0) nesting--;
    else if (!opaque) {
      out.push(char);
      continue;
    }
    out.push(' ');
  }
  return inQuote || nesting > 0 ? null : out.join('');
}

/** The topmost of a header's values (Headers joins repeated ones with ', '), blanked; '' when absent or malformed. */
function topmost(headers: Headers, name: string): string {
  const joined = headers.get(name);
  if (joined === null) return '';
  return ((blankComments(joined.slice(0, 8000)) ?? '').split(',')[0] ?? '').toLowerCase();
}

/** Whether `results` (an Authentication-Results' resinfo list) has exactly one spf result: pass, for `domain`. */
function spfPass(results: readonly string[], domain: string): boolean {
  const spf = results.filter((result) => /^\s*spf\s*=/.test(result));
  const only = spf.length === 1 ? (spf[0] ?? '') : '';
  if (/^\s*spf\s*=\s*([a-z]+)/.exec(only)?.[1] !== 'pass') return false;
  const mailFrom = /\bsmtp\.mailfrom\s*=\s*(?:\S*@)?([a-z0-9.-]+)/.exec(only);
  return mailFrom?.[1]?.replace(/\.$/, '') === domain;
}

/** Which of the receiving server's own headers says SPF passed for `domain`. */
export function spfSource(headers: Headers, domain: string): AuthSource {
  const arc = topmost(headers, 'arc-authentication-results').split(';');
  if (/^\s*i\s*=\s*\d+\s*$/.test(arc[0] ?? '') && arc[1]?.trim().split(/\s+/)[0] === RECEIVER) {
    if (spfPass(arc.slice(2), domain)) return 'arc';
  }
  const results = topmost(headers, 'authentication-results').split(';');
  if (results[0]?.trim().split(/\s+/)[0] === RECEIVER && spfPass(results.slice(1), domain)) return 'results';
  const received = topmost(headers, 'received-spf');
  const pairs = new Map<string, string>();
  for (const pair of received.split(';')) {
    const match = /^\s*(?:pass\s+)?([a-z-]+)\s*=\s*(\S+)\s*$/.exec(pair);
    if (match?.[1] && match[2]) pairs.set(match[1], match[2]);
  }
  const envelope = split(pairs.get('envelope-from') ?? '');
  if (/^\s*pass\b/.test(received) && pairs.get('receiver') === RECEIVER && envelope?.domain === domain)
    return 'received_spf';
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
