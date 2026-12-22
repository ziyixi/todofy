/**
 * The fetch etiquette in workerd (../../../docs/design.md §4), observed from the synthetic sites' side: what each request
 * says about itself, robots.txt and its cache, the host's spacing and backoff, the page's own 15 minutes (previews
 * included), one request at a time per host, redirects checked hop by hop with the target host's own robots.txt and
 * backoff, the size and time limits, the time each check is stamped with, and an alarm's request budget.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FailureReason, Watch_State } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import type { MessageInitShape } from '@ziyixi/proto/protobuf';
import type { WatchSchema } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { OWN_SUFFIXES } from '../../src/deployment.ts';
import { page } from '../fake-sites.ts';
import { DAY, HOUR, MINUTE, op, resetWatches, startHarness, T0, watchRow, type Harness } from './harness.ts';

let h: Harness;
let clock = T0;

beforeAll(async () => {
  h = await startHarness();
});

afterEach(async () => {
  await resetWatches(h);
});

afterAll(async () => {
  await h.dispose();
});

const body = page('P', '<p>A synthetic page with enough text to pass the gate.</p>');

async function create(id: string, watch: MessageInitShape<typeof WatchSchema>): Promise<void> {
  await h.api.createWatch({ watchId: id, requestId: op(), watch: { displayName: id, ...watch } });
}

async function at(time: number): Promise<void> {
  clock = time;
  await h.clock(clock);
}

async function failureOf(id: string): Promise<FailureReason | undefined> {
  return (await h.api.getWatch({ name: `watches/${id}` })).health?.lastFailure;
}

describe('every request', () => {
  it("names this agent, what the source reads and the watch's Accept-Language, and sends no credential", async () => {
    await at(clock + DAY);
    h.sites.html('https://agent.example.com/p', body);
    await create('agent', { uri: 'https://agent.example.com/p', requestLocale: 'en-GB,en;q=0.9' });
    await h.run(clock);
    const [robots, pageRequest] = h.sites.requestsTo('https://agent.example.com/', true);
    expect(robots?.url).toBe('https://agent.example.com/robots.txt');
    expect(pageRequest?.url).toBe('https://agent.example.com/p');
    expect(pageRequest?.headers['user-agent']).toMatch(/ziyixi-watch\/1\.0/);
    expect(pageRequest?.headers['accept']).toMatch(/^text\/markdown, text\/html;q=0\.9/);
    expect(pageRequest?.headers['accept-language']).toBe('en-GB,en;q=0.9');
    expect(pageRequest?.headers['cookie']).toBeUndefined();
    expect(pageRequest?.headers['authorization']).toBeUndefined();
  });

  it('the default Accept-Language is Chinese first', async () => {
    await at(clock + DAY);
    h.sites.html('https://locale.example.com/p', body);
    await create('locale', { uri: 'https://locale.example.com/p' });
    await h.run(clock);
    expect(h.sites.requestsTo('https://locale.example.com/p')[0]?.headers['accept-language']).toBe(
      'zh-CN,zh;q=0.9,en;q=0.8',
    );
  });
});

describe('robots.txt', () => {
  it('a disallowed page is never fetched (ROBOTS_DISALLOWED); the verdict is cached for a day; the owner may override', async () => {
    await at(clock + DAY);
    let robotsFetches = 0;
    h.sites.robots('https://robots.example.com', () => {
      robotsFetches += 1;
      return {
        headers: { 'content-type': 'text/plain' },
        body: 'User-agent: *\nDisallow: /private\n\nUser-agent: ziyixi-watch\nDisallow: /secret\nAllow: /secret/ok\n',
      };
    });
    h.sites.html('https://robots.example.com/secret/page', body);
    h.sites.html('https://robots.example.com/private/page', body);
    await create('denied', { uri: 'https://robots.example.com/secret/page' });
    // The group naming this agent applies, not the `*` group.
    await create('allowed', { uri: 'https://robots.example.com/private/page' });
    await h.run(clock);
    expect(await failureOf('denied')).toBe(FailureReason.ROBOTS_DISALLOWED);
    expect(h.sites.requestsTo('https://robots.example.com/secret/page')).toEqual([]);
    expect(await failureOf('allowed')).toBe(FailureReason.UNSPECIFIED);
    expect(robotsFetches).toBe(1);
    // Within a day the cached verdict is used; after a day robots.txt is read again.
    await at(clock + 7 * HOUR);
    await h.run(clock);
    expect(robotsFetches).toBe(1);
    await at(clock + 20 * HOUR);
    await h.run(clock);
    expect(robotsFetches).toBe(2);
    // The owner's override (FetchPolicy.ignore_robots).
    const watch = await h.api.getWatch({ name: 'watches/denied' });
    await h.api.updateWatch({
      watch: { name: watch.name, fetchPolicy: { ignoreRobots: true } },
      updateMask: { paths: ['fetch_policy.ignore_robots'] },
      requestId: op(),
    });
    await at(clock + 7 * HOUR);
    await h.run(clock);
    expect(h.sites.requestsTo('https://robots.example.com/secret/page')).not.toEqual([]);
  });

  it('a robots.txt that answers 5xx disallows everything; a 404 allows everything', async () => {
    await at(clock + DAY);
    h.sites.robots('https://robots5xx.example.com', { status: 503, body: 'down' });
    h.sites.html('https://robots5xx.example.com/p', body);
    h.sites.html('https://robots404.example.com/p', body);
    await create('r5xx', { uri: 'https://robots5xx.example.com/p' });
    await create('r404', { uri: 'https://robots404.example.com/p' });
    await h.run(clock);
    expect(await failureOf('r5xx')).toBe(FailureReason.ROBOTS_DISALLOWED);
    expect(h.sites.requestsTo('https://robots5xx.example.com/p')).toEqual([]);
    expect(await failureOf('r404')).toBe(FailureReason.UNSPECIFIED);
  });
});

describe('robots.txt that is hard to read', () => {
  it('behind a redirect to http it is still read (it is public), and its Disallow holds', async () => {
    await at(clock + DAY);
    h.sites.robots('https://legacy.example.net', {
      status: 301,
      headers: { location: 'http://legacy.example.net/robots.txt' },
    });
    h.sites.set('http://legacy.example.net/robots.txt', {
      headers: { 'content-type': 'text/plain' },
      body: 'User-agent: *\nDisallow: /\n',
    });
    h.sites.html('https://legacy.example.net/p', body);
    await create('legacy', { uri: 'https://legacy.example.net/p' });
    await h.run(clock);
    expect(h.sites.requestsTo('https://legacy.example.net/p')).toEqual([]);
    expect(await failureOf('legacy')).toBe(FailureReason.ROBOTS_DISALLOWED);
  });

  it('behind a redirect our policy refuses (an IP literal) it reads as unreachable: everything disallowed, never "no robots.txt"', async () => {
    await at(clock + DAY);
    h.sites.robots('https://hidden.example.net', {
      status: 302,
      headers: { location: 'https://127.0.0.1/robots.txt' },
    });
    h.sites.html('https://hidden.example.net/p', body);
    await create('hidden', { uri: 'https://hidden.example.net/p' });
    await h.run(clock);
    expect(h.sites.requestsTo('https://hidden.example.net/p')).toEqual([]);
    expect(h.sites.requests.filter((request) => request.url.includes('127.0.0.1'))).toEqual([]);
    expect(await failureOf('hidden')).toBe(FailureReason.ROBOTS_DISALLOWED);
  });

  it('over 512 KiB it is read up to that size (RFC 9309 §2.5), not ignored', async () => {
    await at(clock + DAY);
    h.sites.robots('https://bigrobots.example.net', {
      headers: { 'content-type': 'text/plain' },
      body: `User-agent: *\nDisallow: /p\n${'# padding\n'.repeat(60_000)}`,
    });
    h.sites.html('https://bigrobots.example.net/p', body);
    await create('bigrobots', { uri: 'https://bigrobots.example.net/p' });
    await h.run(clock);
    expect(h.sites.requestsTo('https://bigrobots.example.net/p')).toEqual([]);
    expect(await failureOf('bigrobots')).toBe(FailureReason.ROBOTS_DISALLOWED);
  });
});

describe('redirect targets get the etiquette of the watched host', () => {
  it('a cross-host redirect never fetches a path the target host disallows in robots.txt', async () => {
    await at(clock + DAY);
    h.sites.robots('https://target.example.net', {
      headers: { 'content-type': 'text/plain' },
      body: 'User-agent: *\nDisallow: /\n',
    });
    h.sites.html('https://target.example.net/private', body);
    h.sites.set('https://short.example.com/x', {
      status: 302,
      headers: { location: 'https://target.example.net/private' },
    });
    await create('via', { uri: 'https://short.example.com/x' });
    await h.run(clock);
    expect(h.sites.requestsTo('https://target.example.net/private')).toEqual([]);
    expect(h.sites.requestsTo('https://target.example.net/robots.txt')).toHaveLength(1);
    expect(await failureOf('via')).toBe(FailureReason.ROBOTS_DISALLOWED);
  });

  it('a same-host redirect never fetches a path robots.txt disallows', async () => {
    await at(clock + DAY);
    h.sites.robots('https://same.example.net', {
      headers: { 'content-type': 'text/plain' },
      body: 'User-agent: *\nDisallow: /private\n',
    });
    h.sites.set('https://same.example.net/open', { status: 302, headers: { location: '/private/page' } });
    h.sites.html('https://same.example.net/private/page', body);
    await create('same', { uri: 'https://same.example.net/open' });
    await h.run(clock);
    expect(h.sites.requestsTo('https://same.example.net/private/page')).toEqual([]);
    expect(await failureOf('same')).toBe(FailureReason.ROBOTS_DISALLOWED);
  });

  it("a redirect does not reach a host that is backing off (its 429's Retry-After): the check waits, it does not fail", async () => {
    await at(clock + DAY);
    h.sites.set('https://busy.example.net/p', {
      status: 429,
      headers: { 'retry-after': '86400', 'content-type': 'text/plain' },
      body: 'slow down',
    });
    h.sites.set('https://hop.example.com/x', { status: 302, headers: { location: 'https://busy.example.net/p' } });
    await create('busy', { uri: 'https://busy.example.net/p' });
    await h.run(clock);
    expect(h.sites.requestsTo('https://busy.example.net/p')).toHaveLength(1);
    // A day of backoff was asked for; another watch reaches the same host through a redirect an hour later.
    await at(clock + HOUR);
    await create('hop', { uri: 'https://hop.example.com/x' });
    await h.run(clock);
    expect(h.sites.requestsTo('https://busy.example.net/p')).toHaveLength(1);
    const hop = await watchRow(h, 'hop');
    expect(hop['failures']).toBe(0);
    expect(hop['next_check_at']).toBe(clock - HOUR + DAY);
  });

  it('a hop to the same host follows at once; a hop to a host within its spacing waits for it', async () => {
    await at(clock + DAY);
    h.sites.html('https://spaced.example.net/p', body);
    h.sites.set('https://jump.example.com/x', { status: 302, headers: { location: 'https://spaced.example.net/p' } });
    await create('spaced', { uri: 'https://spaced.example.net/p' });
    await h.step(clock);
    await create('jump', { uri: 'https://jump.example.com/x' });
    await h.step(clock + 5_000);
    // spaced.example.net was asked 5 s ago: the hop waits for its 30 s, and the check comes back after the URL's 15 minutes.
    expect(h.sites.requestsTo('https://spaced.example.net/p')).toHaveLength(1);
    const jump = await watchRow(h, 'jump');
    expect(jump['failures']).toBe(0);
    expect(jump['next_check_at']).toBe(clock + 5_000 + 15 * MINUTE);
    await h.run(clock + 5_000 + 15 * MINUTE);
    expect(h.sites.requestsTo('https://spaced.example.net/p')).toHaveLength(2);
    expect(await failureOf('jump')).toBe(FailureReason.UNSPECIFIED);
  });
});

describe('one request at a time per host', () => {
  it('two previews of the same host never overlap', async () => {
    await at(clock + DAY);
    let inFlight = 0;
    let most = 0;
    for (const path of ['/a', '/b']) {
      h.sites.set(`https://overlap.example.net${path}`, async () => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 200));
        inFlight -= 1;
        return { headers: { 'content-type': 'text/html' }, body };
      });
    }
    await Promise.all(
      ['/a', '/b'].map((path) =>
        h.api.previewWatch({
          watch: { displayName: 'p', uri: `https://overlap.example.net${path}`, fetchPolicy: { ignoreRobots: true } },
        }),
      ),
    );
    expect(h.sites.requestsTo('https://overlap.example.net/', true)).toHaveLength(2);
    expect(most).toBe(1);
  });

  it("a preview never overlaps an alarm's request to the same host", async () => {
    await at(clock + DAY);
    let inFlight = 0;
    let most = 0;
    const slow = async () => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 200));
      inFlight -= 1;
      return { headers: { 'content-type': 'text/html' }, body };
    };
    h.sites.set('https://shared.example.net/watched', slow);
    h.sites.set('https://shared.example.net/other', slow);
    await create('shared', { uri: 'https://shared.example.net/watched', fetchPolicy: { ignoreRobots: true } });
    await Promise.all([
      h.step(clock),
      h.api.previewWatch({
        watch: { displayName: 'p', uri: 'https://shared.example.net/other', fetchPolicy: { ignoreRobots: true } },
      }),
    ]);
    expect(most).toBe(1);
  });
});

describe('the 15 minutes per URL count previews too', () => {
  it('a preview refresh does not fetch the same URL again within 15 minutes', async () => {
    await at(clock + DAY);
    h.sites.html('https://again.example.net/p', body);
    const watch = { displayName: 'p', uri: 'https://again.example.net/p', fetchPolicy: { ignoreRobots: true } };
    await h.api.previewWatch({ watch, refresh: true });
    for (let n = 0; n < 2; n++) {
      await at(clock + 31_000);
      expect((await h.api.previewWatch({ watch, refresh: true })).fetch?.cached).toBe(true);
    }
    expect(h.sites.requestsTo('https://again.example.net/p')).toHaveLength(1);
  });

  it("a watch saved right after its preview is first checked 15 minutes after the preview's fetch", async () => {
    await at(clock + DAY);
    h.sites.html('https://saved.example.net/p', body);
    const watch = { displayName: 'p', uri: 'https://saved.example.net/p', fetchPolicy: { ignoreRobots: true } };
    await h.api.previewWatch({ watch });
    const previewed = clock;
    await at(clock + MINUTE);
    const created = await h.api.createWatch({ watchId: 'saved', requestId: op(), watch });
    expect(Number(created.health?.nextCheckTime?.seconds) * 1000).toBe(previewed + 15 * MINUTE);
    // An owner's check now says the same time.
    const checked = await h.api.checkWatch({ name: 'watches/saved', requestId: op() });
    expect(Number(checked.health?.nextCheckTime?.seconds) * 1000).toBe(previewed + 15 * MINUTE);
    await h.run(clock);
    expect(h.sites.requestsTo('https://saved.example.net/p')).toHaveLength(1);
    await h.run(previewed + 15 * MINUTE);
    expect(h.sites.requestsTo('https://saved.example.net/p')).toHaveLength(2);
  });

  it('a page fetched while the owner edits the watch still counts for the 15 minutes', async () => {
    await at(clock + DAY);
    const url = 'https://race.example.com/p';
    h.sites.html(url, body);
    await create('race', { uri: url });
    await h.run(clock);
    let edited = false;
    h.sites.set(url, async () => {
      if (!edited) {
        edited = true;
        const watch = await h.api.getWatch({ name: 'watches/race' });
        await h.api.updateWatch({
          watch: { name: watch.name, etag: watch.etag, trigger: { textAppears: { text: 'SOLD' } } },
          updateMask: { paths: ['trigger', 'etag'] },
          requestId: op(),
        });
      }
      return { headers: { 'content-type': 'text/html; charset=utf-8' }, body };
    });
    h.sites.clearRequests();
    const start = clock + 8 * HOUR;
    await at(start);
    for (let t = start; t <= start + 14 * MINUTE; t += MINUTE) await h.step(t);
    expect(h.sites.requestsTo(url)).toHaveLength(1);
    expect((await watchRow(h, 'race'))['last_fetch_at']).toBe(start);
    await h.run(start + 15 * MINUTE);
    expect(h.sites.requestsTo(url)).toHaveLength(2);
  });
});

describe('each check is stamped with its own time', () => {
  it('a check that starts minutes into a pass records that time for its host and its URL', async () => {
    await at(clock + DAY);
    const start = clock;
    // The first host's request takes "five minutes" (the test moves the clock while it is out); the two other lanes
    // answer only once the fourth host was asked (at most 400 ms of real time), so the fourth host is checked by the
    // first lane, after it.
    h.sites.set('https://lane1.example.net/p', async () => {
      await h.clock(start + 5 * MINUTE);
      return { headers: { 'content-type': 'text/html' }, body };
    });
    const afterLane4 = async () => {
      for (let waited = 0; waited < 400 && h.sites.requestsTo('https://lane4.example.net/p').length === 0; waited += 5)
        await new Promise((resolve) => setTimeout(resolve, 5));
      return { headers: { 'content-type': 'text/html' }, body };
    };
    for (const n of [2, 3]) h.sites.set(`https://lane${String(n)}.example.net/p`, afterLane4);
    h.sites.html('https://lane4.example.net/p', body);
    for (const n of [1, 2, 3, 4])
      await create(`lane${String(n)}`, {
        uri: `https://lane${String(n)}.example.net/p`,
        fetchPolicy: { ignoreRobots: true },
      });
    await h.step(start);
    expect((await watchRow(h, 'lane1'))['last_fetch_at']).toBe(start);
    expect((await watchRow(h, 'lane4'))['last_fetch_at']).toBe(start + 5 * MINUTE);
    const [host] = await h.sql<{ next_at: number }>('SELECT next_at FROM hosts WHERE host = ?', 'lane4.example.net');
    expect(host?.next_at).toBe(start + 5 * MINUTE + 30_000);
    await at(start + 5 * MINUTE);
  });
});

describe('spacing and backoff', () => {
  it('one host: the second page waits 30 seconds after the first started', async () => {
    await at(clock + DAY);
    h.sites.html('https://busy.example.com/a', body);
    h.sites.html('https://busy.example.com/b', body);
    await create('busy-a', { uri: 'https://busy.example.com/a' });
    await create('busy-b', { uri: 'https://busy.example.com/b' });
    await h.step(clock);
    const pages = () =>
      h.sites.requests.filter(
        (request) => request.url.startsWith('https://busy.example.com/') && !request.url.endsWith('/robots.txt'),
      );
    expect(pages()).toHaveLength(1);
    const deferred = [await watchRow(h, 'busy-a'), await watchRow(h, 'busy-b')].find(
      (row) => row['last_check_at'] === null,
    );
    expect(deferred?.['next_check_at']).toBe(clock + 30_000);
    await h.step(clock + 29_000);
    expect(pages()).toHaveLength(1);
    await h.step(clock + 30_000);
    expect(pages()).toHaveLength(2);
  });

  it('429 with Retry-After: the host is not asked before it; 503 without one backs off 15 minutes, doubling', async () => {
    await at(clock + DAY);
    h.sites.set('https://limited.example.com/p', {
      status: 429,
      headers: { 'retry-after': '7200' },
      body: 'slow down',
    });
    await create('limited', { uri: 'https://limited.example.com/p' });
    await h.run(clock);
    const watch = await h.api.getWatch({ name: 'watches/limited' });
    expect(watch.health?.lastFailure).toBe(FailureReason.RATE_LIMITED);
    expect(Number(watch.health?.backoffEndTime?.seconds) * 1000).toBe(clock + 2 * HOUR);
    // An owner's check waits for the backoff too.
    await h.api.checkWatch({ name: 'watches/limited', requestId: op() });
    await h.run(clock + HOUR);
    expect(h.sites.requestsTo('https://limited.example.com/p')).toHaveLength(1);

    h.sites.set('https://unavailable.example.com/p', { status: 503, body: 'busy' });
    await create('unavailable', { uri: 'https://unavailable.example.com/p' });
    await h.run(clock);
    const host = async () =>
      (
        await h.sql<{ backoff_until: number; backoff_level: number }>(
          'SELECT backoff_until, backoff_level FROM hosts WHERE host = ?',
          'unavailable.example.com',
        )
      )[0];
    expect(await host()).toEqual({ backoff_until: clock + 15 * MINUTE, backoff_level: 1 });
  });

  it("an owner's check runs at once, but never sooner than 15 minutes after the page's last fetch", async () => {
    await at(clock + DAY);
    h.sites.html('https://soon.example.com/p', body);
    await create('soon', { uri: 'https://soon.example.com/p', stability: { skipConfirmation: true } });
    await h.run(clock);
    await at(clock + 5 * MINUTE);
    const checked = await h.api.checkWatch({ name: 'watches/soon', requestId: op() });
    expect(Number(checked.health?.nextCheckTime?.seconds) * 1000).toBe(clock - 5 * MINUTE + 15 * MINUTE);
    await h.run(clock);
    expect(h.sites.requestsTo('https://soon.example.com/p')).toHaveLength(1);
    await h.run(clock + 10 * MINUTE);
    expect(h.sites.requestsTo('https://soon.example.com/p')).toHaveLength(2);
  });

  it('a page is read a second time after a minute only once: for its first text, and for a text that differs', async () => {
    await at(clock + DAY);
    const url = 'https://twice.example.com/p';
    const requests = () => h.sites.requestsTo(url).length;
    const text = (n: number) => page('P', `<p>Notice ${'abcdefgh'[n] ?? ''} of the synthetic council.</p>`);
    h.sites.html(url, text(0));
    await create('twice', { uri: url });
    await h.step(clock);
    const [host] = await h.sql<{ next_at: number }>('SELECT next_at FROM hosts WHERE host = ?', 'twice.example.com');
    expect(Number(host?.next_at) - clock).toBeLessThan(MINUTE);
    const first = Number((await watchRow(h, 'twice'))['next_check_at']);
    expect(first - clock).toBeGreaterThanOrEqual(MINUTE);
    expect(first - clock).toBeLessThan(2 * MINUTE);
    for (let t = clock; t < clock + 14 * MINUTE; t += 30_000) await h.step(t);
    expect(requests()).toBe(2);
    // A page that shows another text every time is read twice at once, and then no sooner than 15 minutes later.
    await at(clock + 8 * HOUR);
    h.sites.clearRequests();
    for (let i = 0; i < 28; i++) {
      h.sites.html(url, text(1 + (i % 7)));
      await h.step(clock + i * 30_000);
    }
    expect(requests()).toBe(2);
  });

  it('a second read that fails is not tried again for 15 minutes', async () => {
    await at(clock + DAY);
    const url = 'https://twicefail.example.com/p';
    h.sites.html(url, page('P', '<p>The synthetic council meets on Monday.</p>'));
    await create('twicefail', { uri: url });
    await h.step(clock);
    await at(clock + 8 * HOUR);
    await h.step(clock);
    h.sites.html(url, page('P', '<p>The synthetic council meets on Friday.</p>'));
    await at(clock + 8 * HOUR);
    await h.step(clock);
    h.sites.set(url, { status: 500, body: 'oops' });
    h.sites.clearRequests();
    for (let t = clock; t < clock + 16 * MINUTE; t += 30_000) await h.step(t);
    expect(h.sites.requestsTo(url)).toHaveLength(1);
  });
});

describe('redirects, size and time', () => {
  it('follows a redirect to an allowed URL; refuses one to an IP literal, the own zone, http or a sixth hop', async () => {
    await at(clock + DAY);
    h.sites.set('https://moved.example.com/old', { status: 301, headers: { location: '/new' } });
    h.sites.html('https://moved.example.com/new', body);
    const targets = [
      'http://127.0.0.1/admin',
      'https://home.ziyixi.science/',
      // The account's own workers.dev suffix (generated from config/cloud.toml).
      `https://app.${OWN_SUFFIXES.find((suffix) => suffix.endsWith('.workers.dev')) ?? ''}/`,
      'http://plain.example.com/',
      'https://[::1]/',
    ];
    targets.forEach((target, n) =>
      h.sites.set(`https://evil${String(n)}.example.com/p`, { status: 302, headers: { location: target } }),
    );
    for (let hop = 0; hop < 7; hop++)
      h.sites.set(`https://loop.example.com/${String(hop)}`, {
        status: 302,
        headers: { location: `/${String(hop + 1)}` },
      });
    await create('moved', { uri: 'https://moved.example.com/old' });
    for (const n of targets.keys()) await create(`evil${String(n)}`, { uri: `https://evil${String(n)}.example.com/p` });
    await create('loop', { uri: 'https://loop.example.com/0' });
    await h.run(clock);
    expect(await failureOf('moved')).toBe(FailureReason.UNSPECIFIED);
    for (const n of targets.keys())
      expect(await failureOf(`evil${String(n)}`), targets[n]).toBe(FailureReason.REDIRECT_REFUSED);
    expect(await failureOf('loop')).toBe(FailureReason.REDIRECT_REFUSED);
    // The refused targets were never requested.
    expect(
      h.sites.requests.filter(
        (request) =>
          request.url.includes('127.0.0.1') ||
          request.url.includes('ziyixi.science') ||
          request.url.includes('workers.dev') ||
          request.url.startsWith('http:'),
      ),
    ).toEqual([]);
    expect(
      h.sites.requestsTo('https://loop.example.com/', true).filter((request) => !request.url.endsWith('robots.txt')),
    ).toHaveLength(6);
  });

  it('a body over 2 MiB is TOO_LARGE; an answer slower than the timeout is TIMEOUT', async () => {
    await at(clock + DAY);
    h.sites.set('https://large.example.com/p', {
      headers: { 'content-type': 'text/html' },
      body: `<html><body><p>${'x'.repeat(2 * 1024 * 1024 + 10)}</p></body></html>`,
    });
    h.sites.set('https://slow.example.com/p', { headers: { 'content-type': 'text/html' }, body, delayMs: 1500 });
    await create('large', { uri: 'https://large.example.com/p' });
    await create('slow', { uri: 'https://slow.example.com/p' });
    await h.run(clock);
    expect(await failureOf('large')).toBe(FailureReason.TOO_LARGE);
    expect(await failureOf('slow')).toBe(FailureReason.TIMEOUT);
  });
});

describe('the alarm', () => {
  it('makes at most 40 external requests per pass and leaves the rest due for the next pass', async () => {
    await at(clock + DAY);
    for (let n = 0; n < 30; n++) {
      h.sites.html(`https://site${String(n)}.example.org/p`, body);
      await create(`many-${String(n)}`, { uri: `https://site${String(n)}.example.org/p` });
    }
    h.sites.clearRequests();
    const first = await h.step(clock);
    expect(first.requests).toBeLessThanOrEqual(40);
    expect(h.sites.requests.length).toBe(first.requests);
    expect(first.left).toBeGreaterThan(0);
    expect(first.next).toBe(clock + 1000);
    await h.run(clock + 1000);
    const { watches } = await h.api.listWatches({});
    expect(watches.filter((watch) => watch.health?.lastCheckTime === undefined)).toEqual([]);
    expect(watches.every((watch) => watch.state === Watch_State.ACTIVE)).toBe(true);
    // The day's ledger counts every request (robots.txt included).
    const [ledger] = await h.sql<{ fetches: number }>(
      'SELECT fetches FROM ledger WHERE day = ?',
      new Date(clock).toISOString().slice(0, 10),
    );
    expect(ledger?.fetches).toBeGreaterThanOrEqual(60);
  });
});

// ---- fake-net proxy streaming & passthrough (formerly runtime/fake-net.test.ts) ----

import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { BODY_SLICE_BYTES, FakeNet, type FakeHandler } from './fake-net.ts';

const FAKE_NET_PAGE = 'https://big.example.com/p';
const FAKE_NET_PAGE_BYTES = 2 * 1024 * 1024 - 200;
const FAKE_NET_STALL_MS = 300;
const FAKE_NET_MAX_AHEAD_BYTES = 2 * 32 * 1024;

function syntheticBody(size: number): { bytes: Uint8Array; sum: number } {
  const bytes = new Uint8Array(size);
  let sum = 0;
  for (let i = 0; i < size; i++) {
    bytes[i] = (i * 31 + 7) % 251;
    sum = (sum + (bytes[i] ?? 0)) % 65521;
  }
  return { bytes, sum };
}

const FAKE_NET_READER = `
export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === '/echo') {
      const response = await fetch('https://echo.example.com/x?q=1', { method: 'POST', headers: { 'x-sent': 'yes' }, body: 'hello' });
      return Response.json({ status: response.status, header: response.headers.get('x-answered'), body: await response.text() });
    }
    if (path === '/empty') {
      const answers = [];
      for (const url of ['https://echo.example.com/not-modified', 'https://echo.example.com/blank']) {
        const response = await fetch(url);
        answers.push({ status: response.status, body: response.body === null ? null : await response.text() });
      }
      return Response.json(answers);
    }
    const response = await fetch('${FAKE_NET_PAGE}');
    const reader = response.body.getReader();
    let read = 0;
    let sum = 0;
    const take = (value) => {
      read += value.byteLength;
      for (const byte of value) sum = (sum + byte) % 65521;
    };
    take((await reader.read()).value);
    await env.CONTROL.fetch('http://control/stalled?read=' + read);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      take(value);
    }
    return Response.json({ read, sum });
  },
};
`;

async function withReader<T>(
  handler: FakeHandler,
  onStall: (read: number, net: FakeNet) => Promise<void>,
  run: (mf: Miniflare, net: FakeNet) => Promise<T>,
): Promise<T> {
  const net = new FakeNet(handler);
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      host: '127.0.0.1',
      port: 0,
      workers: [
        {
          name: 'reader',
          modules: true,
          script: FAKE_NET_READER,
          compatibilityDate: '2026-12-16',
          outboundService: 'fake-net',
          serviceBindings: {
            CONTROL: async (request: Request) => {
              await onStall(Number(new URL(request.url).searchParams.get('read')), net);
              return new Response(null, { status: 204 });
            },
          },
        },
        net.worker('fake-net'),
      ],
    }),
  );
  try {
    await mf.ready;
    return await run(mf, net);
  } finally {
    await mf.dispose();
  }
}

describe('the fake network', () => {
  it('hands a body out only as the reader reads: a stalled reader holds at most two slices of a 2 MiB page', async () => {
    const pageData = syntheticBody(FAKE_NET_PAGE_BYTES);
    let stalled: { read: number; served: number } | undefined;
    const result = await withReader(
      (request) =>
        Promise.resolve(
          request.url === FAKE_NET_PAGE
            ? new Response(pageData.bytes, { headers: { 'content-type': 'text/html' } })
            : new Response('not found', { status: 404 }),
        ),
      async (read, net) => {
        await new Promise((resolve) => setTimeout(resolve, FAKE_NET_STALL_MS));
        stalled = { read, served: net.served.get(FAKE_NET_PAGE) ?? 0 };
      },
      async (mf) => (await mf.dispatchFetch('http://reader/stall')).json(),
    );
    expect(result, 'the whole page, intact').toEqual({ read: FAKE_NET_PAGE_BYTES, sum: pageData.sum });
    expect(stalled?.read).toBeGreaterThan(0);
    expect(
      (stalled?.served ?? Infinity) - (stalled?.read ?? 0),
      `bytes sent ahead of the stalled reader (a slice is ${String(BODY_SLICE_BYTES)})`,
    ).toBeLessThanOrEqual(FAKE_NET_MAX_AHEAD_BYTES);
  });

  it('passes the request (method, URL, headers, body) and the answer (status, headers, body, none, empty) through', async () => {
    const seen: { url: string; method: string; sent: string | null; body: string }[] = [];
    const answers = await withReader(
      async (request) => {
        seen.push({
          url: request.url,
          method: request.method,
          sent: request.headers.get('x-sent'),
          body: await request.text(),
        });
        if (request.url.endsWith('/not-modified')) return new Response(null, { status: 304 });
        if (request.url.endsWith('/blank')) return new Response('');
        return new Response('answered', { status: 201, headers: { 'x-answered': 'yes' } });
      },
      () => Promise.resolve(),
      async (mf) => [
        await (await mf.dispatchFetch('http://reader/echo')).json(),
        await (await mf.dispatchFetch('http://reader/empty')).json(),
      ],
    );
    expect(answers).toEqual([
      { status: 201, header: 'yes', body: 'answered' },
      [
        { status: 304, body: null },
        { status: 200, body: '' },
      ],
    ]);
    expect(seen).toEqual([
      { url: 'https://echo.example.com/x?q=1', method: 'POST', sent: 'yes', body: 'hello' },
      { url: 'https://echo.example.com/not-modified', method: 'GET', sent: null, body: '' },
      { url: 'https://echo.example.com/blank', method: 'GET', sent: null, body: '' },
    ]);
  });
});
