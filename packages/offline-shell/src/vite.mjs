/**
 * The build's half of an app that starts without a network, a Vite plugin (README.md):
 *
 * - it writes the service worker (worker.ts) to dist/sw.js with the list of the built files in it and a version made of
 *   their bytes, so a changed build is a new version and the same build the same bytes;
 * - it copies files an npm package reads at run time to `/<to>-<the package's version>/`, where they are kept for good,
 *   and gives the page that path as `import.meta.env.<env>`; the development server answers them too;
 * - it has the page run again.ts before its own script, which loads it again once when a release is just under way;
 * - a script that comes as .mjs is emitted as .js, the one name every server here gives a script's type.
 *
 * Plain JavaScript, since Node reads it for vite.config.ts and takes no TypeScript from node_modules.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, extname, join, relative } from 'node:path';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** One of the sources beside this file as a browser runs it: without its types. */
const plain = (name) => stripTypeScriptTypes(readFileSync(new URL(`./${name}`, import.meta.url), 'utf8'));

/** What the page runs first: its text, and its name under the page's path. */
export function againScript() {
  const code = plain('again.ts');
  return { code, fileName: `assets/again-${digest(code).slice(0, 8)}.js` };
}

/**
 * The service worker as a browser runs it: worker.ts without its types, after the build it is for. `more` is what the
 * app has its worker do besides, a plain script that shares no names with it.
 */
export function workerScript(build, more = '') {
  const code = plain('worker.ts');
  return `const BUILD = ${JSON.stringify(build)};\n${code}${more === '' ? '' : `\n{\n${more}\n}\n`}`;
}

/** Every file under `dir`, relative, in one order everywhere. */
function files(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .sort();
}

/** An npm package's directory, as Node finds it from `root`. */
function packageDir(root, name) {
  for (let dir = root; ; dir = dirname(dir)) {
    const found = join(dir, 'node_modules', name);
    if (existsSync(join(found, 'package.json'))) return found;
    if (dirname(dir) === dir) throw new Error(`offline-shell: ${name} is not installed for ${root}`);
  }
}

/** One copy with its public path and its files: [the path under dist, where the bytes are]. */
function resolveCopy(root, { package: name, to, env, directories, leaveOut = [] }) {
  const from = packageDir(root, name);
  const { version } = JSON.parse(readFileSync(join(from, 'package.json'), 'utf8'));
  const base = `${to}-${version}/`;
  const copied = Object.entries(directories).flatMap(([target, source]) =>
    files(join(from, source))
      .filter((file) => !leaveOut.some((pattern) => pattern.test(`${source}/${file}`)))
      .map((file) => [`${base}${target}/${file}`, join(from, source, file)]),
  );
  return { env, path: `/${base}`, files: copied };
}

/** What no page asks for: the asset layer's own files, source maps, and the licences that go with the copies. */
const UNASKED = [/^[_.]/, /\.map$/, /(?:^|\/)LICENSE[^/]*$/];

/** What the service worker is told, from every file of the build and its digest. */
export function buildOf(built, page, isLater, { base = '/', waits = true, pageKeeps = [], network = [] } = {}) {
  const paths = [...built.keys()]
    .filter((name) => name !== 'index.html' && !UNASKED.some((pattern) => pattern.test(name)))
    .sort();
  const other = paths.find((name) => name.endsWith('.html'));
  if (other !== undefined) throw new Error(`offline-shell: ${other}: only one page, index.html, is kept`);
  const named = [...page.matchAll(/\b(?:src|href)="([^"]+)"/g)].map(([, path]) => path);
  // What it runs first is the same in another version.
  const shared = `${base}${againScript().fileName}`;
  const marks = named.filter((path) => path.startsWith(`${base}assets/`) && path !== shared);
  // Without one the worker could not tell the page from a login page.
  if (marks.length === 0) throw new Error(`offline-shell: index.html names no file under ${base}assets/`);
  const all = paths.map((name) => encodeURI(`${base}${name}`));
  return {
    version: digest(JSON.stringify([...built].sort(([a], [b]) => (a < b ? -1 : 1)))).slice(0, 16),
    base,
    waits,
    marks,
    first: [base, ...all.filter((path) => !isLater(path))],
    later: all.filter(isLater),
    pageKeeps,
    network,
  };
}

/** The names Vite gives emitted files, but a script is always .js. */
const assetFileNames = ({ names }) =>
  extname(names[0] ?? '') === '.mjs' ? 'assets/[name]-[hash].js' : 'assets/[name]-[hash][extname]';

export function offlineShell({
  later = [],
  copies = [],
  pageKeeps = [],
  network = [],
  waits = true,
  more = null,
} = {}) {
  let resolved = [];
  let publicDir = '';
  let base = '/';
  let root = '';
  return {
    name: 'offline-shell',
    enforce: 'post',
    config(config) {
      resolved = copies.map((copy) => resolveCopy(config.root ?? process.cwd(), copy));
      return {
        define: Object.fromEntries(resolved.map(({ env, path }) => [`import.meta.env.${env}`, JSON.stringify(path)])),
        build: { rolldownOptions: { output: { assetFileNames } } },
      };
    },
    configResolved(config) {
      if (!/^\/(?:[^/]+\/)*$/.test(config.base))
        throw new Error('offline-shell: the page must be on this site, in a path');
      if (config.base !== '/' && copies.length > 0) throw new Error('offline-shell: copies need the page at /');
      ({ base, publicDir, root } = config);
    },
    configureServer(server) {
      const served = new Map(resolved.flatMap((copy) => copy.files.map(([name, from]) => [`/${name}`, from])));
      server.middlewares.use((request, response, next) => {
        const from = served.get((request.url ?? '').split('?')[0]);
        if (from === undefined) return next();
        if (from.endsWith('.wasm')) response.setHeader('content-type', 'application/wasm');
        response.end(readFileSync(from));
      });
    },
    transformIndexHtml: {
      order: 'post',
      // Before the scripts that it looks after; the development server has no releases.
      handler: (_page, { server }) =>
        server === undefined
          ? [{ tag: 'script', attrs: { src: `${base}${againScript().fileName}` }, injectTo: 'head-prepend' }]
          : [],
    },
    generateBundle: {
      // After every other plugin has written its files.
      order: 'post',
      handler(_options, bundle) {
        const built = new Map(
          Object.values(bundle).map((file) => [file.fileName, digest(file.type === 'chunk' ? file.code : file.source)]),
        );
        if (publicDir !== '' && existsSync(publicDir))
          for (const name of files(publicDir)) built.set(name, digest(readFileSync(join(publicDir, name))));
        const again = againScript();
        this.emitFile({ type: 'asset', fileName: again.fileName, source: again.code });
        built.set(again.fileName, digest(again.code));
        const copied = new Set();
        for (const [fileName, from] of resolved.flatMap((copy) => copy.files)) {
          const source = readFileSync(from);
          this.emitFile({ type: 'asset', fileName, source });
          built.set(fileName, digest(source));
          copied.add(`/${fileName}`);
        }
        const added = more === null ? '' : readFileSync(join(root, more), 'utf8');
        // The worker's own code is part of its version.
        built.set('_worker', digest(workerScript(null, added)));
        const isLater = (path) => copied.has(path) || later.some((pattern) => pattern.test(path));
        const page = String(bundle['index.html']?.source ?? '');
        const build = buildOf(built, page, isLater, { base, waits, pageKeeps, network });
        this.emitFile({ type: 'asset', fileName: 'sw.js', source: workerScript(build, added) });
      },
    },
  };
}

/** What the Vite configuration of every such React page says alike; `port` is the app's own `wrangler dev`. */
export function ownerPage(port) {
  const target = `http://127.0.0.1:${String(port)}`;
  return {
    // One React for the page and the shared packages' components.
    resolve: { dedupe: ['react', 'react-dom'] },
    // The Worker's CSP allows only same-origin scripts, so nothing may be inlined as a data: module.
    build: { assetsInlineLimit: 0 },
    // Local owner API stays on a loopback origin; production JWT cannot be bypassed remotely.
    server: { proxy: { '/api': { target, changeOrigin: true, headers: { origin: target } } } },
  };
}
