// One browser check for every web UI (rule UI in tools/rules/rules.toml): the built bundle in Chromium, with a
// synthetic API, on each page the app's ui_check.json names, at 1440 px and 390 px, with the system set to dark, which
// no page follows. Each view must have
//
//   - the light scheme;
//   - no serious or critical axe violation (WCAG 2.1 A and AA rules);
//   - no page-wide horizontal scroll;
//   - the app switcher on the same pixels and in the same size as in every other app;
//   - no page error, no console error and no request the page answers nowhere: every request goes to the app's
//     origin, a bundle file or an API answer the config records.
//
// The config (UI_CHECK_CONFIG) is JSON:
//
//   origin   the URL origin the page loads from (a .test name: nothing leaves the page).
//   now      the fixed clock (ISO time), so dates render the same on every run.
//   pages    [{ "name", "path", "heading" }]: each view to check; `heading` is the text of its level-1 heading, which
//            the check waits for (without it, the check waits for the network to settle). `"fullscreen": true` is a
//            view that fills the window and has no app bar (a book's page in 书架).
//   api      { "<METHOD> <path with query>": { "status", "body" } }: the answers, in the API's wire JSON. A file the
//            page fetches is { "type", "text" }: its content type and its content.
//   switcher "own" for an app whose switcher is not in the shared app bar (任务 has it in its side column).
//   known    findings older than the check, as the check prints them ("<page> <view>: <what>"). They pass while they
//            last (only a new finding fails), a known one that no longer occurs is reported to be removed.
//
// A screenshot of each view goes to the test's outputs (ui-check/<page>-<view>.png).
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

const runfile = (path) => resolve(process.env.TEST_SRCDIR ?? '', process.env.TEST_WORKSPACE ?? '', path);
const config = JSON.parse(readFileSync(runfile(process.env.UI_CHECK_CONFIG ?? ''), 'utf8'));
const DIST = runfile(process.env.UI_CHECK_DIST ?? '');
const SHOTS = join(process.env.TEST_UNDECLARED_OUTPUTS_DIR ?? '.', 'ui-check');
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
// `switcher` is where the app's mark stands in the bar (packages/ui-shell/src/shell.css), from the window's corner, and how
// large the name beside it is: an app that sets its own size on the root makes every shared part smaller or larger.
const VIEWS = [
  { name: '1440', width: 1440, switcher: '23, 18 at 18px' },
  { name: '390', width: 390, switcher: '12, 14 at 15px' },
];
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

/**
 * The bundle file for a URL path (the bundle directory mirrors the site), or null. `/x/` is x/index.html; a page the
 * app routes itself (`/watches/3`) gets the nearest index.html above it, as the Worker's single-page fallback does.
 */
function bundleFile(pathname, navigation) {
  const path = decodeURIComponent(pathname);
  const file = resolve(DIST, `.${path.endsWith('/') ? `${path}index.html` : path}`);
  if (!file.startsWith(DIST + sep)) return null;
  if (existsSync(file) || !navigation) return file;
  for (let dir = dirname(file); dir.startsWith(DIST); dir = dirname(dir)) {
    if (existsSync(join(dir, 'index.html'))) return join(dir, 'index.html');
  }
  return null;
}

/** Answers every request of the page from the bundle and the config's API answers; returns what went wrong. */
async function serve(page) {
  const problems = [];
  page.on('pageerror', (error) => problems.push(`page error: ${error.message.slice(0, 200)}`));
  page.on('console', (message) => {
    // A failed load is reported as the request it was (`no answer for ...`).
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) {
      problems.push(`console error: ${message.text().slice(0, 200)}`);
    }
  });
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== config.origin) {
      problems.push(`request outside the app: ${url.origin}`);
      return route.abort();
    }
    const key = `${request.method()} ${url.pathname}${url.search}`;
    const answer = config.api[key];
    if (answer !== undefined) {
      const { status = 200, type, text, body = {} } = answer;
      return route.fulfill(text === undefined ? { status, json: body } : { status, contentType: type, body: text });
    }
    const file = request.method() === 'GET' ? bundleFile(url.pathname, request.isNavigationRequest()) : null;
    if (file !== null) {
      try {
        return await route.fulfill({ body: readFileSync(file), contentType: TYPES[extname(file)] });
      } catch {
        // Not in the bundle: reported below.
      }
    }
    problems.push(`no answer for ${key}`);
    return route.fulfill({ status: 404, json: {} });
  });
  return problems;
}

/** The findings of one view: serious axe violations, a page-wide horizontal scroll and a dark page. */
async function inspect(page, label) {
  const findings = [];
  const { violations } = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  for (const violation of violations) {
    if (violation.impact !== 'serious' && violation.impact !== 'critical') continue;
    const where = violation.nodes.slice(0, 3).map((node) => node.target.join(' '));
    findings.push({ key: `${label}: axe ${violation.id}`, detail: where.join(' | ') });
  }
  const { overflow, culprits, scheme } = await page.evaluate(
    // Runs in the page: how far it scrolls sideways, and the innermost elements that reach past the right edge.
    () => {
      const { document, getComputedStyle, innerWidth } = globalThis;
      const beyond = (rect) => rect.right > innerWidth + 0.5;
      // Inside a box that clips or scrolls, nothing widens the page.
      const contained = (element) => {
        for (let box = element; box !== null && box !== document.body; box = box.parentElement)
          if (getComputedStyle(box).overflowX !== 'visible') return true;
        return false;
      };
      const past = (element) => beyond(element.getBoundingClientRect()) && !contained(element.parentElement);
      const name = (element) =>
        [element.tagName.toLowerCase(), ...[...element.classList].slice(0, 2)].join('.') +
        (element.id === '' ? '' : `#${element.id}`);
      const innermost = [...document.body.querySelectorAll('*')].filter(
        (element) => past(element) && ![...element.children].some(past),
      );
      // A word too long for its line overflows as text, while its element's own box stays inside.
      const words = [];
      const walker = document.createTreeWalker(document.body, globalThis.NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const parent = node.parentElement;
        if (parent === null || innermost.includes(parent) || contained(parent)) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        if ([...range.getClientRects()].some(beyond))
          words.push(`${name(parent)} "${node.textContent.trim().slice(0, 30)}"`);
      }
      return {
        overflow: document.documentElement.scrollWidth - innerWidth,
        culprits: [...innermost.map(name), ...words].slice(0, 3),
        scheme: getComputedStyle(document.documentElement).colorScheme,
      };
    },
  );
  if (overflow > 0)
    findings.push({ key: `${label}: scrolls sideways`, detail: [`${String(overflow)} px`, ...culprits].join(' | ') });
  if (scheme !== 'light') findings.push({ key: `${label}: color-scheme is ${scheme}, not light`, detail: '' });
  return findings;
}

/** Whether going to this app from another moves the switcher: where its mark stands, against where it stands everywhere. */
async function switcherMoved(page, label, expected, fullscreen) {
  if (config.switcher === 'own' || fullscreen) return [];
  const stands = await page.evaluate(() => {
    const mark = globalThis.document.querySelector('.pc-appbar .pc-switcher .pc-chip')?.getBoundingClientRect();
    const name = globalThis.document.querySelector('.pc-appbar .pc-switcher-name');
    if (mark === undefined || name === null) return 'nowhere';
    return `${String(mark.x)}, ${String(mark.y)} at ${globalThis.getComputedStyle(name).fontSize}`;
  });
  return stands === expected
    ? []
    : [{ key: `${label}: the app switcher is not where every app has it`, detail: `${stands}, not ${expected}` }];
}

for (const view of VIEWS) {
  test(`every page at ${view.name}`, async ({ page }) => {
    mkdirSync(SHOTS, { recursive: true });
    await page.clock.setFixedTime(new Date(config.now));
    await page.setViewportSize({ width: view.width, height: 900 });
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    const problems = await serve(page);
    const findings = [];
    for (const { name, path, heading, fullscreen } of config.pages) {
      await page.goto(`${config.origin}${path}`);
      if (heading !== undefined) await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
      await page.waitForLoadState('networkidle');
      const label = `${name} ${view.name}`;
      findings.push(...(await inspect(page, label)));
      findings.push(...(await switcherMoved(page, label, view.switcher, fullscreen === true)));
      findings.push(...problems.splice(0).map((problem) => ({ key: `${label}: ${problem}`, detail: '' })));
      await page.screenshot({ path: join(SHOTS, `${name}-${view.name}.png`) });
    }
    const known = new Set(config.known ?? []);
    const gone = [...known].filter((key) => key.includes(` ${view.name}: `) && !findings.some((f) => f.key === key));
    if (gone.length > 0)
      console.log(`ui_check: known findings that no longer occur (remove them):\n  ${gone.join('\n  ')}`);
    const fresh = findings.filter((finding) => !known.has(finding.key));
    expect(
      fresh.map((finding) => (finding.detail === '' ? finding.key : `${finding.key} (${finding.detail})`)),
      'new findings (rule UI in tools/rules/rules.toml)',
    ).toEqual([]);
  });
}
