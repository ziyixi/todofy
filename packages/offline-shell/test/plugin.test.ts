/** The plugin in real Vite builds of a small page, and the worker it writes run on what it built. */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Script, runInNewContext } from 'node:vm';
import { build, createServer } from 'vite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Build } from '../src/shapes.ts';
import { againScript, offlineShell, type OfflineShellOptions } from '../src/vite.mjs';
import { Browser, Site } from './browser.ts';

const SOURCES = {
  'index.html':
    '<!doctype html><link rel="manifest" href="/manifest.webmanifest"><script type="module" src="/main.js"></script>',
  'main.js':
    'import reader from "reader/reader.mjs?url"; document.title = `${reader} ${import.meta.env.VITE_READER_FILES}`;',
  'public/manifest.webmanifest': '{"name":"App"}',
  'public/icons/icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
  'public/big/book.bin': 'a big one',
  'public/_headers': '/assets/*',
  'node_modules/reader/package.json': '{"name":"reader","version":"2.0.1"}',
  'node_modules/reader/reader.mjs': 'export const reads = true;',
  'node_modules/reader/wasm/a.wasm': 'wasm',
  'node_modules/reader/wasm/a_fallback.js': 'not wanted',
  'node_modules/reader/fonts/LICENSE': 'free',
  'node_modules/reader/fonts/deep/b.pfb': 'font',
};

let root: string;

function write(files: Readonly<Record<string, string>>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}

const config = (base = '/', options: OfflineShellOptions = {}) => ({
  root,
  base,
  configFile: false as const,
  logLevel: 'silent' as const,
  build: { assetsInlineLimit: 0 },
  plugins: [
    offlineShell({
      later: [/^\/big\//],
      copies: [
        {
          package: 'reader',
          to: 'reader',
          env: 'VITE_READER_FILES',
          directories: { wasm: 'wasm', type: 'fonts' },
          leaveOut: [/^wasm\/.*_fallback\.js$/],
        },
      ],
      ...options,
    }),
  ],
});

/** Builds the page: its files with their text, and what the worker was told of them. */
async function built(...asked: Parameters<typeof config>): Promise<{ files: Map<string, string>; told: Build }> {
  await build(config(...asked));
  const dist = join(root, 'dist');
  const names = readdirSync(dist, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  const files = new Map(names.sort().map((name) => [name.slice(dist.length), readFileSync(name, 'utf8')]));
  const told = runInNewContext(`${files.get('/sw.js')?.split('\n')[0] ?? ''} JSON.stringify(BUILD)`) as string;
  return { files, told: JSON.parse(told) as Build };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'offline-shell-'));
  write(SOURCES);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('a build', () => {
  it('lists every file the page may ask for, and copies the package files under its version', async () => {
    const { files, told } = await built();
    const assets = [...files.keys()].filter((path) => path.startsWith('/assets/'));
    expect(assets.map((path) => path.replace(/-[\w-]{8}\./, '-HASH.'))).toEqual([
      '/assets/again-HASH.js',
      '/assets/index-HASH.js',
      // The package's .mjs, by the name every server gives a script's type.
      '/assets/reader-HASH.js',
    ]);
    expect(told.first).toEqual(['/', ...assets, '/icons/icon.svg', '/manifest.webmanifest']);
    expect(told.later).toEqual(['/big/book.bin', '/reader-2.0.1/type/deep/b.pfb', '/reader-2.0.1/wasm/a.wasm']);
    // What another build has too marks none.
    expect(told.marks).toEqual([assets[1]]);
    expect(files.get('/reader-2.0.1/type/deep/b.pfb')).toBe('font');
    expect(files.get('/reader-2.0.1/type/LICENSE')).toBe('free');
    expect(files.has('/reader-2.0.1/wasm/a_fallback.js')).toBe(false);
    expect(files.get(assets[1] ?? '')).toContain('/reader-2.0.1/');
  });

  it('has the page run first what loads it again, under a name that another build has too', async () => {
    const { files } = await built();
    const page = files.get('/index.html') ?? '';
    const { code, fileName } = againScript();
    expect(files.get(`/${fileName}`)).toBe(code);
    expect(() => new Script(code)).not.toThrow();
    // Not deferred: the page's own script must not fail before somebody listens.
    const at = page.indexOf(`<script src="/${fileName}"></script>`);
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(page.indexOf('type="module"'));
    write({ 'main.js': 'document.title = "another";' });
    expect((await built()).files.has(`/${fileName}`)).toBe(true);
  });

  it('has the same bytes each time, and another version when a file changes', async () => {
    const before = await built();
    const again = await built();
    expect([...again.files]).toEqual([...before.files]);
    write({ 'public/icons/icon.svg': '<svg xmlns="http://www.w3.org/2000/svg" id="new"/>' });
    const after = await built();
    expect(after.told.first).toEqual(before.told.first);
    expect(after.told.version).not.toBe(before.told.version);
  });

  it('gives a worker that is one plain script and starts the page it was built with', async () => {
    const { files } = await built();
    const code = files.get('/sw.js') ?? '';
    // A module's import or export would not compile here.
    expect(() => new Script(code)).not.toThrow();
    expect(code).not.toMatch(/importScripts|\bimport\s*\(/);
    const site = new Site();
    for (const [path, body] of files) site.files.set(path, { body });
    site.files.set('/', { body: files.get('/index.html') ?? '', type: 'text/html' });
    const worker = new Browser(site).worker(code);
    await worker.install();
    await worker.activate();
    site.reachable = false;
    expect(await worker.open('/')).toBe(files.get('/index.html'));
  });

  it('of a page under a path names everything there', async () => {
    const { told } = await built('/_/', { copies: [], later: [] });
    expect(told.base).toBe('/_/');
    expect(told.marks).toHaveLength(1);
    expect(told.marks[0]).toMatch(/^\/_\/assets\/index-/);
    expect(told.first[0]).toBe('/_/');
    expect(told.first.every((path) => path.startsWith('/_/'))).toBe(true);
  });

  it("says whether it waits, and has the app's own script in the worker and in the version", async () => {
    const before = await built();
    expect(before.told.waits).toBe(true);
    write({ 'push.js': "self.addEventListener('push', () => undefined);" });
    const after = await built('/', { waits: false, more: 'push.js' });
    expect(after.told.waits).toBe(false);
    expect(after.files.get('/sw.js')).toContain("addEventListener('push'");
    write({ 'push.js': '// Another one.' });
    expect((await built('/', { waits: false, more: 'push.js' })).told.version).not.toBe(after.told.version);
  });

  it('refuses a page it could not keep', async () => {
    await expect(build(config('/app/'))).rejects.toThrow('copies need the page at /');
    await expect(build(config('https://files.test/', { copies: [] }))).rejects.toThrow('must be on this site');
    write({ 'public/second.html': '<p>' });
    await expect(built()).rejects.toThrow('second.html: only one page');
    rmSync(join(root, 'public/second.html'));
    write({ 'index.html': '<p>No script</p>' });
    await expect(built()).rejects.toThrow('names no file under /assets/');
    rmSync(join(root, 'node_modules/reader'), { recursive: true });
    await expect(built()).rejects.toThrow('reader is not installed');
  });
});

it('answers the package files from the development server', async () => {
  const server = await createServer({
    ...config(),
    server: { port: 0, host: '127.0.0.1' },
    optimizeDeps: { noDiscovery: true },
  });
  try {
    await server.listen();
    const address = server.resolvedUrls?.local[0] ?? '';
    const answer = await fetch(`${address}reader-2.0.1/wasm/a.wasm`);
    expect(answer.headers.get('content-type')).toBe('application/wasm');
    expect(await answer.text()).toBe('wasm');
  } finally {
    await server.close();
  }
});
