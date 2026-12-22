// Finishes and checks a built web UI (<app>/web/dist, the Worker's assets directory, the app's wrangler.toml [assets]);
// web_package (tools/bazel/web.bzl) runs it after every build.
//
// - the same-origin page rules and the Worker's CSP (script-src 'self'): no absolute URL except inert identifiers (a UI
//   that links to other sites may name them in its scripts), no inline script, no data: module, every script and
//   stylesheet under /<base>assets/;
// - the JavaScript against the guard every UI shares (bundle-size.mjs);
// - for a UI with a <web>/_headers (the headers of the files the asset layer serves without the Worker): the file goes
//   to dist/_headers, and dist/ holds nothing but the page, its files under assets/ and the service worker that opens it
//   from the device (packages/offline-shell), since a file anywhere else would only be reachable through the Worker,
//   which serves no other file.
// What one UI may hold or name beyond that is in its <web>/dist-rules.js: `also`, the further files its Worker serves (an
// installed app's service worker, manifest and icons, files a library reads by itself), and `inert`, the addresses a
// library names and never asks for. Both are patterns of the whole name or address.
import { copyFileSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { assetsJsSize, jsBudgetProblem as sharedGuard } from './bundle-size.mjs';

// Strings that look like URLs but are never requested: XML namespaces (the inline favicon, D3's elements, React DOM) and
// the page React's errors name.
const INERT = [
  /^http:\/\/www\.w3\.org\/(?:1998\/Math\/MathML|1999\/xhtml|1999\/xlink|2000\/svg|2000\/xmlns\/|XML\/1998\/namespace)$/,
  /^https:\/\/react\.dev\/errors\/$/,
];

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

/** Two measures of JavaScript (assetsJsSize) as one. */
function added(a, b) {
  return { raw: a.raw + b.raw, gzip: a.gzip + b.gzip, files: [...a.files, ...b.files] };
}

/** Whether the Worker serves this file of dist/: the page, its headers, its assets and what the UI names itself. */
function placed(name, base, also) {
  const assets = new RegExp(`^${escape(base)}assets/[^/]+\\.(?:js|css)$`);
  return (
    ['_headers', `${base}index.html`, `${base}sw.js`].includes(name) ||
    [assets, ...also].some((pattern) => pattern.test(name))
  );
}

/** The addresses of other sites in a file, without those only named (`inert`). */
function foreign(text, inert) {
  return [...text.matchAll(/(?:https?:)?\/\/[a-z0-9.-]+\.[a-z]{2,}[^\s"'`)<>]*/gi)]
    .map(([url]) => url)
    .filter((url) => ![...INERT, ...inert].some((pattern) => pattern.test(url.replace(/['%].*$/, ''))));
}

/** The page's scripts and stylesheets that are not files under /<base>assets/. */
function tags(text, base) {
  const script = new RegExp(`\\bsrc="/${escape(base)}assets/`);
  const link = new RegExp(`\\bhref="/${escape(base)}assets/`);
  const scripts = [...text.matchAll(/<script\b[^>]*>/gi)].filter(([tag]) => !script.test(tag));
  const links = [...text.matchAll(/<link\b[^>]*rel="(?:stylesheet|modulepreload)"[^>]*>/gi)].filter(
    ([tag]) => !link.test(tag),
  );
  return [
    ...scripts.map(([tag]) => `inline or foreign script ${tag}`),
    ...links.map(([tag]) => `a file outside /${base}assets/ ${tag}`),
  ];
}

/**
 * Checks what a build wrote to `<web>/<dist>`: the problems (empty when it keeps every rule) and the size of its
 * JavaScript. A `dist` below dist/ is the path the Worker serves the page under ('dist/_' for Links' /_/).
 * With `linksElsewhere` its scripts may name other sites; `rules` are the UI's own `also` and `inert` (above).
 * `jsBudgetProblem` is the size check (null when the size fits; the shared guard unless a test passes its own).
 */
export function checkDist({
  web,
  dist: page = 'dist',
  linksElsewhere = false,
  rules = {},
  jsBudgetProblem = sharedGuard,
}) {
  const base = page.slice('dist/'.length) && `${page.slice('dist/'.length)}/`;
  const dist = join(web, 'dist');
  const headers = join(web, '_headers');
  const native = existsSync(headers);
  if (native) copyFileSync(headers, join(dist, '_headers'));
  const { also = [], inert = [] } = rules;
  const problems = [];
  for (const path of files(dist)) {
    const name = relative(dist, path).split('\\').join('/');
    if (native && !placed(name, base, also)) problems.push(`${name}: not where the Worker serves the UI from`);
    if (!/\.(?:html|js|css|svg|webmanifest)$/.test(path)) continue;
    const text = readFileSync(path, 'utf8').replaceAll('%2F', '/').replaceAll('%3A', ':');
    const named = linksElsewhere && path.endsWith('.js') ? [] : foreign(text, inert);
    problems.push(...named.map((url) => `${name}: ${url}`));
    if (path.endsWith('.html')) problems.push(...tags(text, base).map((problem) => `${name}: ${problem}`));
    if (/data:(?:text|application)\/javascript/i.test(text)) problems.push(`${name}: data: script`);
  }
  const assetsDir = join(dist, base, 'assets');
  if (!existsSync(assetsDir)) {
    problems.push(`${base}assets/: missing`);
    return { problems, js: { raw: 0, gzip: 0, files: [] } };
  }
  // The service worker lies beside the page.
  const js = added(assetsJsSize(assetsDir), assetsJsSize(join(dist, base)));
  const budget = jsBudgetProblem(js);
  if (budget !== null) problems.push(budget);
  return { problems, js };
}

/** checkDist, then a line for the build log; any problem fails the build. */
export function finishDist(options) {
  const { problems, js } = checkDist(options);
  if (problems.length > 0) throw new Error(`dist/ breaks the UI's rules:\n${problems.join('\n')}`);
  console.log(
    `dist/ keeps the UI's rules; its JavaScript is ${(js.gzip / 1024).toFixed(1)} KiB gzip in ${js.files.length} files.`,
  );
}
