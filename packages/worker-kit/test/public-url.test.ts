/** Which addresses an app may ask for a stranger's page or file (src/public-url.ts). */
import { describe, expect, it } from 'vitest';
import { publicRedirect, publicUrl } from '../src/public-url.ts';

const rule = { allowHttp: false, own: ['mine.example', 'account.workers.dev'], max: 60 };
const read = (text: string) => publicUrl(text, rule)?.href ?? null;

describe('an address', () => {
  it('is a public host by https, read without its fragment', () => {
    expect(read('https://Site.example.net/a.pdf?x=1#p3')).toBe('https://site.example.net/a.pdf?x=1');
    expect(read('https://notmine.example/')).toBe('https://notmine.example/');
    expect(read('https://site.example.net./file')).not.toBeNull();
    expect(read('https://mine.example./file')).toBeNull();
  });

  it.each([
    'http://site.example.net/',
    'ftp://site.example.net/',
    'https://me:secret@site.example.net/',
    'https://site.example.net:8443/',
    'https://127.0.0.1/',
    'https://0x7f.1/',
    'https://[::1]/',
    'https://localhost/',
    'https://printer/',
    'https://nas.local/',
    'https://metadata.google.internal/',
    'https://mine.example/',
    'https://app.mine.example./',
    'https://x.account.workers.dev/',
    'https://site.example.net/a b',
    `https://site.example.net/${'a'.repeat(60)}`,
    'site.example.net',
    '',
  ])('is not %s', (text) => {
    expect(read(text)).toBeNull();
  });

  it('may be http where the caller allows it', () => {
    expect(publicUrl('http://site.example.net/', { ...rule, allowHttp: true })?.protocol).toBe('http:');
  });
});

it('holds a redirect to the same rule', () => {
  const from = new URL('https://site.example.net/a/b');
  expect(publicRedirect('../c', from, rule)?.href).toBe('https://site.example.net/c');
  for (const to of ['http://site.example.net/', 'https://10.0.0.1/', '//app.mine.example/', 'https://', ''])
    expect(publicRedirect(to, from, rule)?.href ?? null, to).toBe(to === '' ? from.href : null);
});
