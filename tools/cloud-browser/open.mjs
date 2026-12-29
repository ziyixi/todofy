/**
 * Prints what one of the owner's pages shows, and keeps a picture of it (README.md):
 *
 *   node tools/cloud-browser/open.mjs https://home.ziyixi.science/ [--shot /tmp/home.png]
 */
import { parseArgs } from 'node:util';
import { ownerBrowser } from './session.mjs';

const { positionals, values } = parseArgs({ allowPositionals: true, options: { shot: { type: 'string' } } });
const [url] = positionals;
if (url === undefined || positionals.length !== 1) {
  console.error('usage: node tools/cloud-browser/open.mjs <url> [--shot <file.png>]');
  process.exit(2);
}
const { page, letIn, close } = await ownerBrowser();
try {
  const answer = await page.goto(url, { waitUntil: 'networkidle', timeout: 60_000 });
  if (!letIn()) {
    console.error(`It ended at ${new URL(page.url()).hostname}: the agent was not let in (README.md).`);
    process.exitCode = 1;
  } else {
    console.log(`${answer?.status() ?? '-'} ${page.url()}\n\n${await page.locator('body').innerText()}`);
    if (values.shot !== undefined) await page.screenshot({ path: values.shot, fullPage: true });
  }
} finally {
  await close();
}
