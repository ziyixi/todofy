/**
 * The owner's pages in a browser of a Claude cloud session, signed in as the owner's agent (README.md): no login page, no
 * Mac. Playwright and Chromium are the session's own, so nothing here is installed or bundled.
 *
 *   import { ownerBrowser } from './session.mjs';
 *   const { page, close } = await ownerBrowser();
 *   await page.goto('https://home.ziyixi.science/');
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const RESOURCES = new URL('../../config/resources.toml', import.meta.url);
const PROFILE = new URL('../../config/cloud.toml', import.meta.url);

/** One quoted field of a TOML file's top level; null when it is not there. */
export function field(toml, name) {
  const top = toml.split(/^\[/m, 1)[0];
  return new RegExp(`^${name} = "([^"]+)"$`, 'm').exec(top)?.[1] ?? null;
}

/** Whether a request or a WebSocket goes to one of the owner's hosts, encrypted. */
export function isOwnerHost(url, zone) {
  const { protocol, hostname } = new URL(url);
  return ['https:', 'wss:'].includes(protocol) && hostname.endsWith(`.${zone}`);
}

/**
 * A page whose requests to the owner's hosts name the agent (CF-Access-Client-Id, a public name). The token's secret is
 * never here: the session's network adds it to those requests on their way out. `letIn` tells the owner's page from the
 * login it ended at: Access's own, or GitHub's, where most applications send a browser at once.
 */
export async function ownerBrowser({ width = 1440, height = 900 } = {}) {
  const zone = field(readFileSync(PROFILE, 'utf8'), 'zone');
  const agent = field(readFileSync(RESOURCES, 'utf8'), 'owner_agent_client_id');
  if (agent === null) throw new Error('config/resources.toml has no owner_agent_client_id: the agent is not set up');
  const { chromium } = createRequire(import.meta.url)('playwright');
  const browser = await chromium.launch();
  // A page's service worker would answer from its own store and send requests of its own, without the name.
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width, height } });
  await context.route(
    (url) => isOwnerHost(url, zone),
    (route) => route.continue({ headers: { ...route.request().headers(), 'cf-access-client-id': agent } }),
  );
  // The session's network carries no WebSocket, and a page that lost its own may cover itself with a notice. It gets one
  // that stays open and silent, so it shows what it loads; what changes later needs a reload.
  await context.routeWebSocket(
    (url) => isOwnerHost(url, zone),
    () => undefined,
  );
  const page = await context.newPage();
  return { context, page, letIn: () => isOwnerHost(page.url(), zone), close: () => browser.close() };
}
