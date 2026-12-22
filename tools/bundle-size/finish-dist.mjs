// Finishes and checks a built framework-free UI (<app>/web/dist, the Worker's assets directory, the app's
// wrangler.toml [assets]), for Links, Mailsort, Recall and Watch. Each app's web/scripts/finish-dist.mjs calls
// finishDist with its own layout; Vite runs it after every build.
//
// - copies <web>/_headers to dist/_headers (the headers of the files the asset layer serves without the Worker);
// - the layout the Worker expects: the page at dist/<base>index.html, its files under dist/<base>assets/, nothing else
//   (a file anywhere else would only be reachable through the Worker, which serves no other file);
// - the same-origin page rules and the Worker's CSP (script-src 'self'): no absolute URL except inert identifiers, no
//   inline script, no data: module, every script and stylesheet under /<base>assets/;
// - the JavaScript against the guard every UI shares (bundle-size.mjs).
import { copyFileSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { assetsJsSize, jsBudgetProblem as sharedGuard } from './bundle-size.mjs';

// Strings that look like URLs but are never requested: the XML namespaces the inline favicon and D3's elements name.
const INERT = [/^http:\/\/www\.w3\.org\/(?:1999\/xhtml|1999\/xlink|2000\/svg|2000\/xmlns\/|XML\/1998\/namespace)$/];

function files(dir) {
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : [path];
    });
}

function escape(text) {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/**
 * Copies `_headers` into `<web>/dist` and checks dist/: the problems (empty when it keeps every rule) and the size of
 * its JavaScript. `base` is the path prefix the Worker serves the page under ('' for /, '_/' for Links' /_/),
 * `jsBudgetProblem` the size check (null when the size fits; the shared guard unless a test passes its own).
 */
export function checkDist({ web, base = '', jsBudgetProblem = sharedGuard }) {
  const dist = join(web, 'dist');
  copyFileSync(join(web, '_headers'), join(dist, '_headers'));
  const assets = new RegExp(`^${escape(base)}assets/[^/]+\\.(?:js|css)$`);
  const script = new RegExp(`\\bsrc="/${escape(base)}assets/`);
  const link = new RegExp(`\\bhref="/${escape(base)}assets/`);
  const problems = [];
  for (const path of files(dist)) {
    const name = relative(dist, path).split('\\').join('/');
    if (name !== '_headers' && name !== `${base}index.html` && !assets.test(name))
      problems.push(`${name}: not where the Worker serves the UI from`);
    if (!/\.(?:html|js|css)$/.test(path)) continue;
    const text = readFileSync(path, 'utf8').replaceAll('%2F', '/').replaceAll('%3A', ':');
    for (const match of text.matchAll(/(?:https?:)?\/\/[a-z0-9.-]+\.[a-z]{2,}[^\s"'`)<>]*/gi)) {
      const url = match[0].replace(/['%].*$/, '');
      if (!INERT.some((pattern) => pattern.test(url))) problems.push(`${name}: ${match[0]}`);
    }
    if (path.endsWith('.html')) {
      for (const tag of text.matchAll(/<script\b[^>]*>/gi)) {
        if (!script.test(tag[0])) problems.push(`${name}: inline or foreign script ${tag[0]}`);
      }
      for (const tag of text.matchAll(/<link\b[^>]*rel="(?:stylesheet|modulepreload)"[^>]*>/gi)) {
        if (!link.test(tag[0])) problems.push(`${name}: a file outside /${base}assets/ ${tag[0]}`);
      }
    }
    if (/data:(?:text|application)\/javascript/i.test(text)) problems.push(`${name}: data: script`);
  }
  const assetsDir = join(dist, base, 'assets');
  if (!existsSync(assetsDir)) {
    problems.push(`${base}assets/: missing`);
    return { problems, js: { raw: 0, gzip: 0, files: [] } };
  }
  const js = assetsJsSize(assetsDir);
  const budget = jsBudgetProblem(js);
  if (budget !== null) problems.push(budget);
  return { problems, js };
}

/** checkDist, then a line for the build log; exits 1 on any problem. */
export function finishDist(options) {
  const { problems, js } = checkDist(options);
  if (problems.length > 0) {
    console.error(`dist/ breaks the UI's rules:\n${problems.join('\n')}`);
    process.exit(1);
  }
  console.log(
    `dist/ is the UI's layout and makes no cross-origin references; its JavaScript is ${(js.gzip / 1024).toFixed(1)} KiB gzip.`,
  );
}
