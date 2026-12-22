/**
 * Which addresses an app may ask for a stranger's page or file: the rule for one the owner gave, and again for every
 * redirect hop, so that no answer leads the Worker somewhere the owner could not have typed.
 *
 * - `https:` only, `http:` only where the caller allows it;
 * - no user name or password, no explicit port (only the scheme's default), at most `max` characters;
 * - the host is a DNS name with at least one dot: never an IP literal (the URL parser already turns `0x7f.1`,
 *   `2130706433` and friends into dotted IPv4, and IPv6 is bracketed), never `localhost` or a name under a special-use or
 *   local suffix, and never one of the owner's own names (`own`, each with every name under it: the owner's apps must
 *   not be poked at by a stranger's redirect);
 * - the fragment is dropped (it never reaches a server).
 */

/** Suffixes that never name a public site (RFC 6761, RFC 6762, RFC 8375 and common private ones). */
const LOCAL_SUFFIXES = [
  'localhost',
  'local',
  'internal',
  'intranet',
  'lan',
  'home',
  'corp',
  'home.arpa',
  'invalid',
  'onion',
];

export interface UrlPolicy {
  readonly allowHttp: boolean;
  /** The owner's own names. */
  readonly own: readonly string[];
  /** The longest address, in UTF-16 code units. */
  readonly max: number;
}

/** Whether a URL host is an IP literal (after the URL parser's own normalization). */
export function isIpLiteral(hostname: string): boolean {
  if (hostname.startsWith('[')) return true;
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || /^[0-9.]+$/.test(hostname) || /^0x/i.test(hostname);
}

/** Whether a host is one of `suffixes` or under one. */
export function isUnder(hostname: string, suffixes: readonly string[]): boolean {
  return suffixes.some((suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`));
}

/** Whether `text` holds an ASCII control character. */
function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** The address, normalized (fragment dropped), or null when the policy refuses it. */
export function publicUrl(text: string, { allowHttp, own, max }: UrlPolicy): URL | null {
  if (text.length === 0 || text.length > max || /\s/.test(text) || hasControl(text)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) return null;
  if (url.username !== '' || url.password !== '' || url.port !== '') return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host === '' || isIpLiteral(host) || !host.includes('.') || isUnder(host, own)) return null;
  if (!/^[a-z0-9.-]+$/.test(host) || host.split('.').some((label) => label === '' || label.length > 63)) return null;
  if (isUnder(host, LOCAL_SUFFIXES)) return null;
  url.hash = '';
  return url.href.length > max ? null : url;
}

/** A redirect's Location resolved against the current address and checked like one the owner gave, or null. */
export function publicRedirect(location: string, from: URL, policy: UrlPolicy): URL | null {
  let next: URL;
  try {
    next = new URL(location, from);
  } catch {
    return null;
  }
  return publicUrl(next.href, policy);
}
