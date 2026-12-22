// node --test tools/bundle-size/test/finish-dist.test.mjs. Synthetic built UIs only.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { checkDist, finishDist } from '../finish-dist.mjs';

const PAGE = (base) =>
  `<!doctype html><link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>"><link rel="stylesheet" href="/${base}assets/index.css"><script type="module" src="/${base}assets/index.js"></script>`;

/** A web root with dist/ holding these files (dist-relative names), and with _headers unless `headers` is false. */
function web(files, headers = true) {
  const root = mkdtempSync(join(tmpdir(), 'finish-dist-'));
  if (headers) writeFileSync(join(root, '_headers'), '/assets/*\n  Cache-Control: immutable\n');
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, 'dist', name, '..'), { recursive: true });
    writeFileSync(join(root, 'dist', name), text);
  }
  return root;
}

function check(files, { headers, ...options } = {}) {
  const root = web(files, headers);
  try {
    const result = checkDist({ web: root, jsBudgetProblem: () => null, ...options });
    return { ...result, headers: existsSync(join(root, 'dist', '_headers')) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('a UI in its layout passes and gets its _headers', () => {
  const result = check({ 'index.html': PAGE(''), 'assets/index.js': 'export {}', 'assets/index.css': 'a{}' });
  assert.deepEqual(result.problems, []);
  assert.equal(result.headers, true);
  assert.ok(result.js.gzip > 0);
});

test('the XML namespaces D3 names are no addresses, another w3.org one is', () => {
  const names = ['1999/xhtml', '1999/xlink', '2000/svg', '2000/xmlns/', 'XML/1998/namespace', '2000/other'];
  const script = JSON.stringify(names.map((name) => `http://www.w3.org/${name}`));
  assert.deepEqual(check({ 'index.html': PAGE(''), 'assets/index.js': script }).problems, [
    'assets/index.js: http://www.w3.org/2000/other',
  ]);
});

test('a UI without _headers may hold other files, and keeps the other rules', () => {
  const files = { 'index.html': PAGE(''), 'assets/index.js': 'fetch("//cdn.example.com/x")', 'icon.svg': '<svg/>' };
  const result = check(files, { headers: false });
  assert.deepEqual(result.problems, ['assets/index.js: //cdn.example.com/x']);
  assert.equal(result.headers, false);
});

test('a UI that links to other sites names them in its scripts only', () => {
  const files = {
    'index.html': `${PAGE('')}<img src="https://example.com/a.png">`,
    'assets/index.js': 'const help = "https://example.com/help"',
    'assets/index.css': 'a{background:url(https://example.com/b.png)}',
  };
  assert.deepEqual(check(files, { linksElsewhere: true }).problems, [
    'assets/index.css: https://example.com/b.png',
    'index.html: https://example.com/a.png',
  ]);
});

test('a problem fails the build and names the file', () => {
  const root = web({ 'index.html': PAGE(''), 'assets/index.js': 'export {}', 'stray.txt': '' });
  try {
    assert.throws(() => finishDist({ web: root }), /stray\.txt: not where the Worker serves the UI from/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Links' launcher is checked under /_/", () => {
  assert.deepEqual(
    check(
      { '_/index.html': PAGE('_/'), '_/assets/index.js': 'export {}', '_/assets/index.css': 'a{}', '_/sw.js': '' },
      { dist: 'dist/_' },
    ).problems,
    [],
  );
  assert.deepEqual(check({ 'index.html': PAGE(''), 'assets/index.js': 'export {}' }, { dist: 'dist/_' }).problems, [
    'assets/index.js: not where the Worker serves the UI from',
    'index.html: not where the Worker serves the UI from',
    'index.html: inline or foreign script <script type="module" src="/assets/index.js">',
    'index.html: a file outside /_/assets/ <link rel="stylesheet" href="/assets/index.css">',
    '_/assets/: missing',
  ]);
});

test('cross-origin references, inline and data: scripts, stray files and the budget are problems', () => {
  const { problems } = check(
    {
      'index.html': `${PAGE('')}<script>alert(1)</script>`,
      'assets/index.js': 'fetch("https://example.com/x"); import("data:text/javascript,1")',
      'robots.txt': '',
    },
    { jsBudgetProblem: (size) => (size.gzip > 0 ? 'over budget' : null) },
  );
  assert.deepEqual(problems, [
    'assets/index.js: https://example.com/x',
    'assets/index.js: data: script',
    'index.html: inline or foreign script <script>',
    'robots.txt: not where the Worker serves the UI from',
    'over budget',
  ]);
});

const INSTALLED = {
  'index.html': PAGE(''),
  'assets/index.js': 'export {}',
  'sw.js': 'self.addEventListener("fetch", () => {})',
  'manifest.webmanifest': '{"name":"App"}',
  'icons/icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
  'reader-1.0/wasm/a.wasm': 'https://example.com/ inside bytes nobody reads as text',
};
const ALSO = [/^manifest\.webmanifest$/, /^icons\/[\w-]+\.(?:svg|png)$/, /^reader-[\d.]+\/wasm\/\w+\.wasm$/];

test('an installed app has further files only where it names them', () => {
  assert.deepEqual(check(INSTALLED, { rules: { also: ALSO } }).problems, []);
  assert.deepEqual(check(INSTALLED).problems, [
    'icons/icon.svg: not where the Worker serves the UI from',
    'manifest.webmanifest: not where the Worker serves the UI from',
    'reader-1.0/wasm/a.wasm: not where the Worker serves the UI from',
  ]);
  assert.deepEqual(
    check({ ...INSTALLED, 'icons/deep/icon.svg': '', 'push/sw.js': '' }, { rules: { also: ALSO } }).problems,
    [
      'icons/deep/icon.svg: not where the Worker serves the UI from',
      'push/sw.js: not where the Worker serves the UI from',
    ],
  );
});

test('a service worker, a manifest and an icon keep the same rules as the page', () => {
  const files = {
    ...INSTALLED,
    'sw.js': 'importScripts("https://example.com/sw.js"); import("data:text/javascript,1")',
    'manifest.webmanifest': '{"start_url":"https://example.com/"}',
    'icons/icon.svg': '<svg><image href="//example.com/a.png"/></svg>',
  };
  assert.deepEqual(check(files, { rules: { also: ALSO } }).problems, [
    'icons/icon.svg: //example.com/a.png',
    'manifest.webmanifest: https://example.com/',
    'sw.js: https://example.com/sw.js',
    'sw.js: data: script',
  ]);
  const plain = check(INSTALLED, { rules: { also: ALSO } }).js;
  assert.deepEqual(plain.files, ['index.js', 'sw.js']);
  assert.deepEqual(
    check({ '_/index.html': PAGE('_/'), '_/assets/index.js': '', '_/sw.js': '' }, { dist: 'dist/_' }).js.files,
    ['index.js', 'sw.js'],
  );
  assert.equal(plain.raw, INSTALLED['assets/index.js'].length + INSTALLED['sw.js'].length);
});

test('an address a library only names is inert for the app that says so', () => {
  const files = { 'index.html': PAGE(''), 'assets/index.js': '"http://schema.example/form/"; "http://schema.example"' };
  assert.deepEqual(check(files, { rules: { inert: [/^http:\/\/schema\.example\/form\/$/] } }).problems, [
    'assets/index.js: http://schema.example',
  ]);
  assert.equal(check(files).problems.length, 2);
});
