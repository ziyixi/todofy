/** RFC 4122 name-based UUID (version 5) in the URL namespace: Python's uuid.uuid5(uuid.NAMESPACE_URL, name). */
export async function uuid5(name: string): Promise<string> {
  const namespace = '6ba7b8119dad11d180b400c04fd430c8';
  const input = new Uint8Array(16 + new TextEncoder().encode(name).length);
  for (let i = 0; i < 16; i++) input[i] = parseInt(namespace.slice(2 * i, 2 * i + 2), 16);
  input.set(new TextEncoder().encode(name), 16);
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-1', input)).slice(0, 16);
  // The version (5) and the RFC 4122 variant.
  const hex = Array.from(bytes, (byte, index) =>
    (index === 6 ? (byte & 0x0f) | 0x50 : index === 8 ? (byte & 0x3f) | 0x80 : byte).toString(16).padStart(2, '0'),
  ).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** At most `units` UTF-16 code units, without half of a surrogate pair. */
export function cut(text: string, units: number): string {
  if (text.length <= units) return text;
  const code = text.charCodeAt(units - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? units - 1 : units);
}
/**
 * Untrusted text as Markdown that makes no link: the description renders as GitHub-flavoured Markdown, and the
 * source can be a message, a page or a model answer. Backslashes and the characters of link, image and HTML syntax (`[ ] < >`) are
 * escaped, so the summary's other formatting (lists, emphasis) stays; and the forms GFM turns into links by
 * themselves are written in brackets, `https[:]//`, `www[.]`, `mailto[:]`, `name[@]host`, which also hold after the
 * escapes are read.
 */
export function inertMarkdown(text: string): string {
  return text
    .replace(/:\/\//g, '[:]//')
    .replace(/\b(www)\./gi, '$1[.]')
    .replace(/\b(mailto|xmpp):/gi, '$1[:]')
    .replace(/([\w.+-])@(?=[\w-]+\.)/g, '$1[@]')
    .replace(/[\\[\]<>]/g, (char) => `\\${char}`);
}
/** `cut`, without ending inside a backslash escape. */
export function cutEscaped(text: string, units: number): string {
  const head = cut(text, units);
  let slashes = 0;
  while (slashes < head.length && head[head.length - 1 - slashes] === '\\') slashes++;
  return slashes % 2 ? head.slice(0, -1) : head;
}
