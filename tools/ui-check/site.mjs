// A site like production's for the check of how a page opens (open.spec.mjs): the login on another origin in front of
// everything, as Cloudflare Access has it, a script of another site in every page that the browser loads from here, as
// Cloudflare adds one, the built bundle in one release or the next, and the synthetic answers of the app's ui_check.json,
// which can be held back, fail at once or say something else.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};
const NEXT = 'Next';

/** Something that waits while it is held. */
class Gate {
  constructor() {
    this.open = Promise.resolve();
    this.letGo = () => undefined;
  }
  hold() {
    this.open = new Promise((resolve) => (this.letGo = resolve));
  }
}

export class Site {
  constructor(dist, { api, changed }) {
    this.dist = dist;
    this.api = api;
    /** A text of the answers, and what stands in its place once they are other ones. */
    this.changed = changed;
    /** What the owner's browser meets: the bundle under other names, no login, other answers. */
    this.nextRelease = false;
    this.signedIn = true;
    this.rewritten = false;
    /** How often the read of a path is still to fail. */
    this.failing = new Map();
    this.answers = new Gate();
    /** Whether a path is answered at once even while the answers are held back. */
    this.atOnce = () => false;
    this.login = new Gate();
    /** The paths that the page read, and how many of the reads still wait. */
    this.asked = [];
    this.waiting = 0;
    [, this.script = ''] = /src="[^"]*\/assets\/((?!again)[^"/]+)\.js"/.exec(this.read('index.html')) ?? [];
    this.app = createServer((request, response) => void this.answer(request, response));
    this.access = createServer((request, response) => void this.renew(request, response));
  }

  read(path) {
    return readFileSync(join(this.dist, path), 'utf8');
  }

  async start() {
    for (const server of [this.app, this.access])
      await new Promise((resolve) => void server.listen(0, '127.0.0.1', resolve));
    this.origin = `http://localhost:${String(this.app.address().port)}`;
    this.elsewhere = `http://127.0.0.1:${String(this.access.address().port)}`;
  }

  stop() {
    for (const server of [this.app, this.access]) {
      server.close();
      server.closeAllConnections();
    }
  }

  /** Access: it knows the owner, and sends them back without a click once it may. A page's read gets nowhere here. */
  async renew(request, response) {
    if (request.headers['sec-fetch-mode'] !== 'navigate') {
      response.writeHead(403).end();
      return;
    }
    await this.login.open;
    this.signedIn = true;
    response.writeHead(302, { location: this.origin + new URL(request.url, this.origin).searchParams.get('to') }).end();
  }

  async answer(request, response) {
    const { pathname, search } = new URL(request.url, this.origin);
    if (!this.signedIn) {
      response.writeHead(302, { location: `${this.elsewhere}/?to=${encodeURIComponent(request.url)}` }).end();
      return;
    }
    const known = this.api[`${request.method} ${pathname}${search}`];
    if (known !== undefined || pathname.startsWith('/api/')) await this.answerRead(pathname, known, response);
    else this.answerFile(pathname, response, request.headers['sec-fetch-dest'] === 'document');
  }

  async answerRead(path, { status = 200, type = 'application/json', text, body = {} } = { status: 404 }, response) {
    this.asked.push(path);
    const left = this.failing.get(path) ?? 0;
    this.failing.set(path, left - 1);
    if (left > 0) {
      response.writeHead(503).end();
      return;
    }
    this.waiting += 1;
    if (!this.atOnce(path)) await this.answers.open;
    this.waiting -= 1;
    response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
    const answer = text ?? JSON.stringify(body);
    response.end(this.rewritten ? answer.replaceAll(...this.changed) : answer);
  }

  /** A file of the bundle, `opened` as a page. The next release is the same one with another name for its script. */
  answerFile(path, response, opened) {
    const name = path.endsWith('/') ? `${path}index.html` : path;
    const file = join(this.dist, name.replace(`${this.script}${NEXT}.js`, `${this.script}.js`));
    const wanted = this.nextRelease || !name.includes(`${this.script}${NEXT}`);
    if (!wanted || !existsSync(file) || !statSync(file).isFile()) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'text/plain', 'cache-control': 'no-cache' });
    if (!/\.(?:html|js|css)$/.test(file)) {
      response.end(readFileSync(file));
      return;
    }
    const text = readFileSync(file, 'utf8');
    const added = `<script type="module" src="${this.elsewhere}/statistics.js"></script></body>`;
    const whole = opened ? text.replace('</body>', added) : text;
    response.end(this.nextRelease ? this.renamed(whole) : whole);
  }

  renamed(text) {
    return text
      .replaceAll(`${this.script}.js`, `${this.script}${NEXT}.js`)
      .replace(/"version":"[^"]+"/, `"version":"${NEXT}"`);
  }
}
