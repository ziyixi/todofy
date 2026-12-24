// What the owner sees when a page opens from the device (packages/offline-shell), on the built bundle in Chromium: it
// stays as it is and where it is, whatever the network brings behind it. A page that loads itself anew under the owner's
// eyes, gets shorter for a moment or jumps to its top fails here.
//
// The page is the first that the app's ui_check.json names, with the answers recorded there; it must be longer than the
// window. `changed` there is a text of those answers that the page shows, and another one for its place. site.mjs stands for the service and the login in front of it.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { Site } from './site.mjs';

const runfile = (path) => resolve(process.env.TEST_SRCDIR ?? '', process.env.TEST_WORKSPACE ?? '', path);
const config = JSON.parse(readFileSync(runfile(process.env.UI_CHECK_CONFIG ?? ''), 'utf8'));
/** A page that loads itself again does so within this, and one that asks for something once more has done so. */
const SOON_MS = 2_500;

let site;
let kept;

test.beforeEach(async ({ context }) => {
  site = new Site(runfile(process.env.UI_CHECK_DIST ?? ''), config);
  await site.start();
  await context.clock.setFixedTime(new Date(config.now));
  // The first visit: from here on the page and its last answers are on the device.
  const first = await context.newPage();
  await first.goto(site.origin + config.pages[0].path);
  await first.evaluate(() => globalThis.navigator.serviceWorker.ready.then(() => undefined));
  await first.waitForLoadState('networkidle');
  kept = await keptBy(first);
  expect(kept).not.toEqual([]);
  await first.close();
  site.asked = [];
});

test.afterEach(() => site.stop());

/** The reads whose last answers are on the device. */
const keptBy = (page) =>
  page.evaluate(async () => {
    const names = (await globalThis.caches.keys()).filter((name) => name.startsWith('app-answers'));
    const answers = await Promise.all(names.map(async (name) => (await globalThis.caches.open(name)).keys()));
    return answers.flat().map(({ url }) => new URL(url).pathname);
  });

/** Runs in the page: the owner scrolls down once there is something below, which the test cannot do during a login. */
function scrollDown() {
  const { document, innerHeight, requestAnimationFrame, scrollTo, sessionStorage } = globalThis;
  const look = () => {
    if ((document.documentElement?.scrollHeight ?? 0) < innerHeight + 60) {
      requestAnimationFrame(look);
      return;
    }
    sessionStorage.setItem('scrolled', 'yes');
    scrollTo(0, 1_000_000);
    globalThis.scrolledTo(Math.round(globalThis.scrollY));
  };
  if (sessionStorage.getItem('scrolled') === null) look();
}

/** Opens the page again, and scrolls down as soon as what was kept is there. */
async function open(context) {
  const page = await context.newPage();
  const opened = { page, at: 0, documents: 0, errors: [] };
  page.on('domcontentloaded', () => (opened.documents += 1));
  page.on('pageerror', (error) => opened.errors.push(error.message));
  await page.exposeFunction('scrolledTo', (at) => (opened.at = at));
  await page.addInitScript(scrollDown);
  await page.goto(site.origin + config.pages[0].path, { waitUntil: 'commit' });
  await expect.poll(() => opened.at).toBeGreaterThan(40);
  return opened;
}

const top = (page) => page.evaluate(() => Math.round(globalThis.scrollY));

/** Nothing happens to the page any more, and since it was loaded nothing has. */
async function stays(opened, loaded = 1) {
  await expect.poll(() => site.waiting).toBe(0);
  await opened.page.waitForTimeout(SOON_MS);
  expect(await top(opened.page)).toBe(opened.at);
  expect(opened.errors).toEqual([]);
  expect(opened.documents).toBe(loaded);
}

test('other answers than the kept ones take their place where the owner is', async ({ context }) => {
  site.rewritten = true;
  site.answers.hold();
  const opened = await open(context);
  const [before, after] = config.changed.map((text) => opened.page.getByText(text).first());
  await expect(before).toBeVisible();
  await expect(after).toHaveCount(0);
  site.answers.letGo();
  await expect(after).toBeVisible();
  await expect(before).toHaveCount(0);
  await stays(opened);
});

test('reads that fail once are asked for again, and nothing else', async ({ context }) => {
  for (const path of kept) site.failing.set(path, 1);
  // What came the first time is not asked for again.
  site.atOnce = (path) => !kept.includes(path);
  site.answers.hold();
  const opened = await open(context);
  const [path] = site.asked;
  await expect.poll(() => site.asked.filter((each) => each === path).length).toBeGreaterThan(1);
  // The second answers are still held back.
  await opened.page.waitForTimeout(200);
  expect(await top(opened.page)).toBe(opened.at);
  site.answers.letGo();
  await stays(opened);
  const others = site.asked.filter((each) => !kept.includes(each));
  expect(others).toEqual([...new Set(others)]);
});

test('without a network the page stays as it was left, and reads when there is one', async ({ context }) => {
  await context.setOffline(true);
  const opened = await open(context);
  await stays(opened);
  expect(site.asked).toEqual([]);
  await context.setOffline(false);
  await expect.poll(() => kept.filter((path) => !site.asked.includes(path))).toEqual([]);
  await stays(opened);
});

test('a new release waits for the next open', async ({ context }) => {
  site.nextRelease = true;
  const opened = await open(context);
  await expect.poll(() => opened.page.evaluate(() => globalThis.caches.keys())).toContain('offline-shell-Next');
  await stays(opened);
  const scripts = ({ page }) => page.locator('script[type="module"][src*="Next.js"]').count();
  expect(await scripts(opened)).toBe(0);
  await opened.page.close();
  expect(await scripts(await open(context))).toBe(1);
});

test('a login that ran out is renewed, and the page looks as before', async ({ context }) => {
  site.signedIn = false;
  site.login.hold();
  const opened = await open(context);
  // The page is back before the service has answered anything.
  site.answers.hold();
  site.login.letGo();
  await expect.poll(() => opened.documents).toBe(2);
  await expect.poll(() => top(opened.page)).toBe(opened.at);
  site.answers.letGo();
  await stays(opened, 2);
  expect(opened.page.url()).not.toContain('login');
});
