import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// The ledger stays on this origin: no remote font, script, image or API, and no way out but the shared API client.
const root = join(import.meta.dirname, '..', '..');
const shipped = ['index.html', ...globSync('src/**/*.{ts,tsx,css}', { cwd: root })].filter(
  (path) => !path.includes('.test.') && !path.startsWith('src/test/'),
);

it.each([
  ['an address of another site', /\b(?:https?:)?\/\/[a-z0-9.-]+\.[a-z]{2,}/i],
  ['a request of its own', /\bfetch\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon/],
  ['anything kept in the browser', /localStorage|sessionStorage|indexedDB|document\.cookie/],
  ['HTML made from a string', /innerHTML|outerHTML|insertAdjacentHTML|document\.write|dangerouslySetInnerHTML/],
])('the page holds no %s', (_, pattern) => {
  expect(shipped.length).toBeGreaterThan(20);
  expect(shipped.filter((path) => pattern.test(readFileSync(join(root, path), 'utf8')))).toEqual([]);
});
