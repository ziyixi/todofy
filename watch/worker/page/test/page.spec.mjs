/* global document, draw, scrollY */
// The page program (../index.ts, bundled) in Chromium, in an isolated world as the Worker runs it. Synthetic pages only:
// ./pages holds four and a redesign of each; `?changed` changes their contents, and `data-name` says which block is which.
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

const PROGRAM = readFileSync(new URL('../page.txt', import.meta.url), 'utf8');
const HOST = 'https://pages.example.com/';
const LIMITS = { maxHeight: 10_000, maxBlocks: 1000 };

/** Serves ./pages by name, and `html` for `/`. */
async function serve(page, html = '') {
  await page.route('**/*', async (route) => {
    const name = new URL(route.request().url()).pathname.slice(1);
    const body = name === '' ? html : readFileSync(new URL(`./pages/${name}.html`, import.meta.url), 'utf8');
    await route.fulfill({ contentType: 'text/html; charset=utf-8', body });
  });
}

/** Opens a page, and calls the program in a world of its own: `call('list', options)`. */
async function open(page, path = '') {
  await page.goto(HOST + path);
  const session = await page.context().newCDPSession(page);
  const { frameTree } = await session.send('Page.getFrameTree');
  const { executionContextId: contextId } = await session.send('Page.createIsolatedWorld', {
    frameId: frameTree.frame.id,
    worldName: 'watch',
  });
  const evaluate = async (expression) => {
    const options = { expression, contextId, awaitPromise: true, returnByValue: true };
    const { result, exceptionDetails } = await session.send('Runtime.evaluate', options);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  await evaluate(PROGRAM);
  return (name, ...args) => evaluate(`watchPage.${name}(${args.map((arg) => JSON.stringify(arg)).join(', ')})`);
}

/** The block `data-name` names, as the list of the page has it. */
async function pick(page, call, name) {
  const box = await page.locator(`[data-name="${name}"]`).boundingBox();
  const { blocks } = await call('list', { ...LIMITS, find: null });
  const near = (block) => Math.abs(block.rect[0] - box.x) + Math.abs(block.rect[1] - box.y);
  const size = (block) => Math.abs(block.rect[2] - box.width) + Math.abs(block.rect[3] - box.height);
  return blocks.find((block) => near(block) + size(block) < 6);
}

const names = (page) => page.locator('[data-name]').evaluateAll((all) => all.map((e) => e.dataset.name));
/** What a block found again is called: its own name, or that of the only named block with its very text. */
const foundName = (page) =>
  page.evaluate(() => {
    const e = document.querySelector('[data-watch-block]');
    const text = (of) => (of?.innerText ?? of?.textContent ?? '').trim();
    const same = (other) => other && text(other) === text(e);
    const parts = [...e.querySelectorAll('[data-name]')].filter(same);
    const around = e.closest('[data-name]');
    return e.dataset.name ?? parts.at(0)?.dataset.name ?? (same(around) ? around.dataset.name : '');
  });

/** What a site does to its pages between two visits. */
const REBUILDS = {
  'only the contents change': () => undefined,
  'classes and ids are made up anew': () => {
    for (const [i, e] of [...document.body.querySelectorAll(':not(svg, svg *)')].entries()) {
      if (e.className) e.className = '';
      if (e.id) e.id = `x${91_000 + i}`;
    }
  },
  'a banner and a badge are put in': () => {
    const banner = document.createElement('div');
    banner.textContent = '本站将于周日凌晨维护两小时';
    banner.style.cssText = 'padding: 14px 56px';
    document.body.prepend(banner);
    for (const e of document.querySelectorAll('[data-name="price"], [data-name="left"], [data-name="wind"]')) {
      const badge = document.createElement(e.tagName);
      badge.textContent = '新';
      e.before(badge);
    }
  },
  'every block is wrapped': () => {
    for (const e of [...document.querySelectorAll('[data-name]:not(td, tr, li, caption, table)')]) {
      const around = document.createElement('div');
      around.style.display = 'contents';
      e.replaceWith(around);
      around.append(e);
    }
  },
  'lists are in another order': () => {
    for (const list of document.querySelectorAll('tbody, ul, .spec')) list.append(...[...list.children].reverse());
  },
  'tags are others': () => {
    for (const e of [...document.querySelectorAll('b, strong, span, p, small')]) {
      const other = document.createElement(e.tagName === 'SPAN' ? 'em' : 'span');
      for (const { name, value } of e.attributes) other.setAttribute(name, value);
      other.append(...e.childNodes);
      e.replaceWith(other);
    }
  },
};
/** The least share of a page's blocks that is found without asking; the rest is asked about or lost, never mistaken. */
const FOUND_MIN = { 'only the contents change': 1, 'a banner and a badge are put in': 0.8 };

for (const name of ['ferry', 'rent', 'shop', 'show']) {
  for (const [what, rebuild] of Object.entries(REBUILDS)) {
    test(`${name}: finds its blocks when ${what}`, async ({ page }) => {
      await serve(page);
      let call = await open(page, name);
      const { blocks } = await call('list', { ...LIMITS, find: null });
      const picked = [];
      for (const block of await names(page)) {
        const found = await pick(page, call, block);
        if (found) picked.push([block, found]);
      }
      expect(picked.length).toBeGreaterThan(8);
      expect(blocks.length).toBeGreaterThan(picked.length);
      call = await open(page, `${name}?changed`);
      await page.evaluate(rebuild);
      const wrong = [];
      let right = 0;
      for (const [block, { print, selector }] of picked) {
        const found = await call('find', print, selector, 0);
        if (found.block === null) continue;
        const now = await foundName(page);
        if (now === block) right++;
        else wrong.push(`${block} -> ${now || found.block.text}`);
      }
      expect(wrong).toEqual([]);
      expect(right / picked.length).toBeGreaterThanOrEqual(FOUND_MIN[what] ?? 0.55);
    });
  }

  test(`${name}: never takes a neighbour for a block that is gone`, async ({ page }) => {
    await serve(page);
    let call = await open(page, name);
    const text = [];
    for (const block of await names(page)) {
      const found = await pick(page, call, block);
      if (found && found.kind !== 'picture') text.push([block, found]);
    }
    const mistaken = [];
    for (const [block, { print, selector }] of text) {
      call = await open(page, `${name}?changed`);
      await page.evaluate((gone) => document.querySelector(`[data-name="${gone}"]`).remove(), block);
      const found = await call('find', print, selector, 0);
      if (found.block !== null) mistaken.push(`${block}: ${print.text} -> ${found.block.text}`);
    }
    expect(mistaken).toEqual([]);
  });

  test(`${name}: offers the right block after a redesign, or finds it`, async ({ page }) => {
    await serve(page);
    let call = await open(page, name);
    const picked = [];
    for (const block of await names(page)) picked.push([block, await pick(page, call, block)]);
    call = await open(page, `${name}-redesigned`);
    const left = new Set(await names(page));
    let near = 0;
    let all = 0;
    for (const [block, was] of picked.filter(([block, was]) => was && left.has(block))) {
      const { found, blocks } = await call('list', { ...LIMITS, find: { print: was.print, selector: was.selector } });
      const now = await pick(page, call, block);
      all++;
      const same = (i) => now && blocks[i].text.includes(now.text) && blocks[i].text.length < now.text.length + 24;
      if (found.some(same)) near++;
    }
    expect(all).toBeGreaterThan(8);
    expect(near / all).toBeGreaterThan(0.5);
  });
}

test('lists what shows, with its kind and the block around it', async ({ page }) => {
  await serve(
    page,
    `<title> A  shop </title>
     <main><section><h2>Lamp</h2><p>A small lamp for a desk or a shelf</p><b>$42.50</b><time>2027-01-08</time>
     <img alt="" width="80" height="60" src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw=="></section>
     <p style="display: none">Not shown at all</p><p style="opacity: 0">Not seen at all</p>
     <div style="height: 40px; overflow: hidden"><p style="margin-top: 60px">Cut off by its box</p></div>
     <div style="width: 5000px"><p style="margin-left: 2000px">Off to the right</p></div></main>
     <div style="height: 12000px"></div><p>Too far down</p>`,
  );
  const call = await open(page);
  const { title, width, height, truncated, blocks, how, found } = await call('list', { ...LIMITS, find: null });
  expect({ title, width, height, truncated, how, found }).toEqual({
    title: 'A shop',
    width: 1280,
    height: 10_000,
    truncated: true,
    how: null,
    found: [],
  });
  const kinds = Object.fromEntries(blocks.map((block) => [block.text, block.kind]));
  expect(kinds).toMatchObject({ Lamp: 'text', '$42.50': 'number', '2027-01-08': 'date', '': 'picture' });
  for (const text of ['Not shown at all', 'Not seen at all', 'Cut off by its box', 'Off to the right', 'Too far down'])
    expect(blocks.filter((block) => block.print.tag === 'P' && block.text === text)).toEqual([]);
  const price = blocks.find((block) => block.text === '$42.50');
  expect(blocks[price.parent].text).toContain('Lamp A small lamp');
  expect(await page.locator(price.selector).textContent()).toBe('$42.50');
  expect(price.print).toMatchObject({ v: 1, kind: 'number', tag: 'B', head: 'Lamp', next: '' });

  const few = await call('list', { maxHeight: 10_000, maxBlocks: 2, find: null });
  expect([few.blocks.length, few.truncated]).toEqual([2, true]);
});

test('knows a date as it is written in English, and not every word before a number', async ({ page }) => {
  const dates = ['March 18, 2027', '18 March 2027', 'Mar 18', 'Wednesday, September 1st, 2027', 'From 3 May 2027'];
  const others = ['Decor 12', 'May 2027', 'Marks 4', 'Seats from March 18 on row 12', 'On sale in May'];
  await serve(page, [...dates, ...others].map((text) => `<p>${text}</p>`).join(''));
  const call = await open(page);
  const { blocks } = await call('list', { ...LIMITS, find: null });
  expect(blocks.filter((block) => block.kind === 'date').map((block) => block.text)).toEqual(dates);
});

test('offers a date condition only when the selected text has a calendar day', async ({ page }) => {
  const dates = ['2027年3月18日', '2027-10-30', '3月8日', 'Sept. 9, 2027', '18/03/2027'];
  const others = ['2027年3月', '2027年10月', '2027-03', '2027.3', '2027/11', '2027-02-30', 'Marching 3', 'Decor 12'];
  await serve(page, [...dates, ...others].map((text) => '<p>' + text + '</p>').join(''));
  const call = await open(page);
  const { blocks } = await call('list', { ...LIMITS, find: null });
  expect(blocks.filter((block) => block.kind === 'date').map((block) => block.text)).toEqual(dates);
  // A decimal is still a valid number. No day is inferred from it.
  for (const text of others.slice(0, 6))
    expect(blocks.find((block) => block.text === text)?.kind, text).toBe(text === '2027.3' ? 'number' : 'text');
});

test('distinguishes a completely moving frame from a replaced still one', async ({ page }) => {
  const [red, blue] = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    const c = canvas.getContext('2d');
    return ['red', 'blue'].map((color) => {
      c.fillStyle = color;
      c.fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg').split(',')[1];
    });
  });
  await serve(page, '');
  const call = await open(page);
  expect(await call('compare', [blue, red], [red])).toEqual({ moving: 100, differs: [0] });
  expect(await call('compare', [blue, blue], [red])).toEqual({ moving: 0, differs: [100] });
});

test('finds a date again whose month and weekday are others now', async ({ page }) => {
  const written = (weekday, month, day) =>
    `<h2>Visa</h2><dl><dt>Place</dt><dd>Main street office</dd><dt>Earliest</dt>
     <dd id="day"><b>${weekday}</b>, ${month} ${day}, 2027</dd></dl>`;
  await serve(page, written('Thursday', 'March', 18));
  let call = await open(page);
  const { blocks } = await call('list', { ...LIMITS, find: null });
  const { print, selector } = blocks.find((block) => block.text === 'Thursday, March 18, 2027');
  await serve(page, written('Monday', 'January', 4));
  call = await open(page);
  const { how, block } = await call('find', print, selector, 0);
  expect([how, block?.text]).toEqual(['selector', 'Monday, January 4, 2027']);
});

// In a form a field's name comes before the form's own property: `form.id` is then the hidden field.
for (const field of ['id', 'children', 'parentElement'])
  test(`reads a page with a form that has a field named ${field}`, async ({ page }) => {
    const shop = (name) =>
      `<main><h1>Green teapot</h1><p>Price 39.00 EUR</p>
       <form id="cart"><input type="hidden" name="${name}" value="4711"><p>Only 3 left in stock</p>
       <button>Add to the cart</button></form><p>Ships from the workshop in two days</p></main>`;
    await serve(page, shop('variant'));
    const { blocks } = await (await open(page))('list', { ...LIMITS, find: null });
    expect(blocks.map((block) => block.print.id)).toContain('cart');

    await serve(page, shop(field));
    const call = await open(page);
    expect((await call('list', { ...LIMITS, find: null })).blocks).toEqual(blocks);
    for (const { print, selector, text } of blocks) {
      const { how, block } = await call('find', print, selector, 0);
      expect([how, block?.text]).toEqual(['selector', text]);
    }
  });

test('marks the block it finds, and what the block hides', async ({ page }) => {
  await serve(page, '<h2>Seats</h2><p id="seats">12 left <s style="display: none">of 40</s></p><p>Row A</p>');
  const call = await open(page);
  const { blocks } = await call('list', { ...LIMITS, find: null });
  const { print, selector } = blocks.find((block) => block.text === '12 left');
  const { how, block } = await call('find', print, selector, 0);
  expect({ how, text: block.text, selector: block.selector }).toEqual({
    how: 'selector',
    text: '12 left',
    selector: '#seats',
  });
  expect(await page.locator('[data-watch-block]').getAttribute('id')).toBe('seats');
  expect(await page.locator('[data-watch-hidden]').textContent()).toBe('of 40');
  // The next search clears the marks of the one before.
  await page.evaluate(() => document.getElementById('seats').remove());
  await call('find', print, selector, 0);
  expect(await page.locator('[data-watch-block]').count()).toBe(0);
});

test('does not read a block that is hidden now', async ({ page }) => {
  const shown =
    '<h2>Lamp</h2><div><p id="in">In stock, ships today</p><p id="out" hidden>Sold out until March</p></div>';
  await serve(page, shown);
  const call = await open(page);
  const { blocks } = await call('list', { ...LIMITS, find: null });
  const { print } = blocks.find((block) => block.text === 'In stock, ships today');
  await page.evaluate(() => {
    document.getElementById('in').hidden = true;
    document.getElementById('out').hidden = false;
  });
  const found = await call('find', print, '#in', 0);
  expect(found.block?.text).not.toBe('In stock, ships today');
});

test('waits for a block that comes late', async ({ page }) => {
  await serve(page, '<h2>Seats</h2><div><span>Left</span> <b id="n">12</b></div>');
  let call = await open(page);
  const { blocks } = await call('list', { ...LIMITS, find: null });
  const { print, selector } = blocks.find((block) => block.text === '12');
  await serve(
    page,
    `<h2>Seats</h2><div><span>Left</span> <b id="n">Loading...</b></div>
     <script>setTimeout(() => { document.getElementById('n').textContent = '9' }, 900)</script>`,
  );
  call = await open(page);
  const { how, block } = await call('find', print, selector, 6000);
  expect([how, block.text]).toEqual(['selector', '9']);
});

test('scrolls through a page and waits until it stands still', async ({ page }) => {
  await serve(
    page,
    `<div style="height: 6000px">Top</div><p id="late">Loading...</p><script>
       new IntersectionObserver(([entry]) => {
         if (entry.isIntersecting) setTimeout(() => { late.textContent = 'Opening hours: 9 to 5' }, 700);
       }).observe(late);
     </script>`,
  );
  const call = await open(page);
  await call('prepare', { settleMs: 6000, maxHeight: 10_000 });
  expect(await page.locator('#late').textContent()).toBe('Opening hours: 9 to 5');
  expect(await page.evaluate(() => scrollY)).toBe(0);
});

test('keeps apart from the scripts of the page', async ({ page }) => {
  await serve(
    page,
    `<p>Plain words for everyone</p><script>Array.prototype.map = () => { throw new Error() }</script>`,
  );
  const call = await open(page);
  const { blocks } = await call('list', { ...LIMITS, find: null });
  expect(blocks.map((block) => block.text)).toEqual(['Plain words for everyone']);
  expect(await page.evaluate(() => typeof globalThis.watchPage)).toBe('undefined');
});

test('compares pictures, but for what moves by itself', async ({ page }) => {
  await page.setContent(
    `<canvas id="c" width="400" height="200"></canvas><script>
       window.draw = (bar, dot) => {
         const x = c.getContext('2d');
         x.fillStyle = '#fff'; x.fillRect(0, 0, 400, 200);
         x.fillStyle = '#246'; x.fillRect(20, 20, bar, 40);
         x.fillStyle = '#c30'; x.fillRect(20 + dot, 150, 20, 20);
         return c.toDataURL('image/jpeg', 0.7).split(',')[1];
       };
     </script>`,
  );
  const shots = await page.evaluate(() => ({
    now: [draw(200, 0), draw(200, 60)],
    same: draw(200, 30),
    other: draw(360, 0),
  }));
  await serve(page, '');
  const call = await open(page);
  const { moving, differs } = await call('compare', shots.now, [shots.now[0], shots.same, shots.other]);
  expect(moving).toBeGreaterThan(1);
  expect(moving).toBeLessThan(5);
  expect(differs[0]).toBe(0);
  expect(differs[1]).toBeLessThan(1);
  expect(differs[2]).toBeGreaterThan(7);
  expect(differs[2]).toBeLessThan(10);
});
