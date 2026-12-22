// node --test tools/bundle-size/test/finish-dist.test.mjs. Synthetic built UIs only.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { checkDist } from '../finish-dist.mjs';

const PAGE = (base) =>
  `<!doctype html><link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>"><link rel="stylesheet" href="/${base}assets/index.css"><script type="module" src="/${base}assets/index.js"></script>`;

/** A web root with _headers and dist/ holding these files (dist-relative names). */
function web(files) {
  const root = mkdtempSync(join(tmpdir(), 'finish-dist-'));
  writeFileSync(join(root, '_headers'), '/assets/*\n  Cache-Control: immutable\n');
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, 'dist', name, '..'), { recursive: true });
    writeFileSync(join(root, 'dist', name), text);
  }
  return root;
}

function check(files, options = {}) {
  const root = web(files);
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

test("Links' launcher is checked under /_/", () => {
  assert.deepEqual(
    check({ '_/index.html': PAGE('_/'), '_/assets/index.js': 'export {}', '_/assets/index.css': 'a{}' }, { base: '_/' })
      .problems,
    [],
  );
  assert.deepEqual(check({ 'index.html': PAGE(''), 'assets/index.js': 'export {}' }, { base: '_/' }).problems, [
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
