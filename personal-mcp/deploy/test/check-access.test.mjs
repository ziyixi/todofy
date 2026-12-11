import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DEADLINE_MS, checkAccessChallenge, checkConnections, connectionHosts } from '../check-access.mjs';

const host = 'mcp.example.com';
const challenge = 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"';
const reply = (status, header = challenge) => new Response(null, { status, headers: { 'WWW-Authenticate': header } });
/** The challenge Access sends for the host of `url`. */
const own = (url) =>
  reply(401, `Bearer resource_metadata="${new URL(url).origin}/.well-known/oauth-protected-resource"`);
/** Repeats without waiting: each wait is recorded and moves a fake clock on by its length. */
const waits = [];
const lines = [];
const clock = { ms: 0 };
const quick = {
  sleep: async (ms) => {
    waits.push(ms);
    clock.ms += ms;
  },
  now: () => clock.ms,
  log: (line) => {
    lines.push(line);
  },
};
/** The repeats a probe that never settles gets on its own: 15 s, 30 s, then 60 s while the next start fits in 6 min. */
const backoff = [15_000, 30_000, 60_000, 60_000, 60_000, 60_000, 60_000];
const sum = (values) => values.reduce((total, value) => total + value, 0);

test('accepts the managed OAuth challenge without following redirects or logging tokens', async () => {
  await checkAccessChallenge(host, async (url, options) => {
    assert.equal(url, 'https://mcp.example.com/mcp');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.Accept, 'application/json');
    return reply(401);
  });
});

test('rejects interactive redirects and unprotected or failed responses', async () => {
  for (const status of [200, 302, 403, 500]) {
    await assert.rejects(
      checkAccessChallenge(host, async () => reply(status)),
      /MANAGED_OAUTH_CHALLENGE_MISSING/,
    );
  }
});

test('rejects missing metadata and another origin in the challenge', async () => {
  for (const header of [
    'Bearer',
    'Basic realm="owner"',
    challenge.replace('mcp.example.com', 'elsewhere.example.com'),
  ]) {
    await assert.rejects(checkAccessChallenge(host, async () => reply(401, header)));
  }
});

test('the committed config names the main and both operations connections, and each gets one probe', async () => {
  const hosts = connectionHosts(readFileSync(new URL('../../wrangler.toml', import.meta.url), 'utf8'));
  const zone = hosts.main.replace(/^mcp\./, '');
  assert.deepEqual(hosts, { main: `mcp.${zone}`, ops_agent: `mcp-ops.${zone}`, ops_owner: `mcp-owner.${zone}` });
  const probed = [];
  assert.deepEqual(
    await checkConnections(
      hosts,
      async (url) => {
        probed.push(url);
        return own(url);
      },
      quick,
    ),
    {},
  );
  assert.deepEqual(
    probed,
    Object.values(hosts).map((name) => `https://${name}/mcp`),
  );
});

test('each connection reports its own failure', async () => {
  const hosts = { main: 'mcp.example.com', ops_agent: 'mcp-ops.example.com', ops_owner: 'mcp-owner.example.com' };
  // The Worker itself answers on the agent's host (no Access application gates it): only that probe fails, after its
  // repeats, since a 5xx may be a Custom Domain still settling.
  waits.length = 0;
  assert.deepEqual(
    await checkConnections(
      hosts,
      async (url) =>
        url.startsWith('https://mcp-ops.') ? new Response('{"error":"not_configured"}', { status: 503 }) : own(url),
      quick,
    ),
    { ops_agent: 'MANAGED_OAUTH_CHALLENGE_MISSING' },
  );
  assert.deepEqual(waits, backoff);
  // The main connection's challenge never stands in for another host's, and that is never repeated.
  waits.length = 0;
  assert.deepEqual(await checkConnections(hosts, async () => reply(401), quick), {
    ops_agent: 'MANAGED_OAUTH_METADATA_INVALID',
    ops_owner: 'MANAGED_OAUTH_METADATA_INVALID',
  });
  assert.deepEqual(waits, []);
  // A host the config lacks (or names only in a comment) fails its probe without a request.
  const named = connectionHosts('PUBLIC_HOST = "mcp.example.com"\n# OPS_HOST = "mcp-ops.example.com"\n');
  assert.deepEqual(named, { main: 'mcp.example.com', ops_agent: '', ops_owner: '' });
  const probed = [];
  assert.deepEqual(
    await checkConnections(
      named,
      async (url) => {
        probed.push(url);
        return own(url);
      },
      quick,
    ),
    { ops_agent: 'HOST_INVALID', ops_owner: 'HOST_INVALID' },
  );
  assert.deepEqual(probed, ['https://mcp.example.com/mcp']);
});

test('a new host is probed again, backing off, while it cannot be reached or answers 5xx, and nothing else is repeated', async () => {
  const hosts = { ops_owner: 'mcp-owner.example.com' };
  for (const [answers, failures, calls, expected] of [
    [['throw', 502, 'own'], {}, 3, [15_000, 30_000]],
    [Array(20).fill('throw'), { ops_owner: 'MANAGED_OAUTH_UNREACHABLE' }, 8, backoff],
    [Array(20).fill(503), { ops_owner: 'MANAGED_OAUTH_CHALLENGE_MISSING' }, 8, backoff],
    [[403, 'own'], { ops_owner: 'MANAGED_OAUTH_CHALLENGE_MISSING' }, 1, []],
    [[302, 'own'], { ops_owner: 'MANAGED_OAUTH_CHALLENGE_MISSING' }, 1, []],
    // A contract answer after a settling host still fails on that answer.
    [['throw', 502, 404, 'own'], { ops_owner: 'MANAGED_OAUTH_CHALLENGE_MISSING' }, 3, [15_000, 30_000]],
    [['throw', 'bearer', 'own'], { ops_owner: 'MANAGED_OAUTH_METADATA_MISSING' }, 2, [15_000]],
  ]) {
    let call = 0;
    const fetcher = async (url) => {
      const answer = answers[call++];
      if (answer === 'throw') throw new TypeError('synthetic connection failure');
      if (answer === 'bearer') return reply(401, 'Bearer realm="owner"');
      return answer === 'own' ? own(url) : reply(answer);
    };
    waits.length = 0;
    assert.deepEqual(await checkConnections(hosts, fetcher, quick), failures);
    assert.equal(call, calls);
    assert.deepEqual(waits, expected);
  }
  assert.ok(sum(backoff) <= DEADLINE_MS && sum(backoff) + 60_000 > DEADLINE_MS);
});

test('all connections share one deadline, and the time of each probe counts against it', async () => {
  const hosts = { main: 'mcp.example.com', ops_agent: 'mcp-ops.example.com', ops_owner: 'mcp-owner.example.com' };
  const unreachable = {
    main: 'MANAGED_OAUTH_UNREACHABLE',
    ops_agent: 'MANAGED_OAUTH_UNREACHABLE',
    ops_owner: 'MANAGED_OAUTH_UNREACHABLE',
  };
  const probed = [];
  const gone = async (url) => {
    probed.push(new URL(url).host);
    throw new TypeError('synthetic connection failure');
  };
  // The first host spends the budget; the second gets the 15 s left; the third is probed once.
  waits.length = 0;
  lines.length = 0;
  const start = clock.ms;
  assert.deepEqual(await checkConnections(hosts, gone, quick), unreachable);
  assert.deepEqual(probed, [...Array(8).fill(hosts.main), hosts.ops_agent, hosts.ops_agent, hosts.ops_owner]);
  assert.deepEqual(waits, [...backoff, 15_000]);
  assert.equal(clock.ms - start, DEADLINE_MS);
  // The log names connections and safe codes only, never a host.
  assert.equal(lines.length, 8);
  assert.equal(lines[0], 'main: MANAGED_OAUTH_UNREACHABLE on attempt 1; probing again in 15 s.');
  assert.ok(
    lines.every((line) =>
      /^(main|ops_agent): MANAGED_OAUTH_UNREACHABLE on attempt \d; probing again in \d+ s\.$/.test(line),
    ),
  );
  // Each probe that runs into its 15 s timeout also uses up the budget.
  probed.length = 0;
  waits.length = 0;
  const begin = clock.ms;
  const slow = async (url) => {
    clock.ms += 15_000;
    return gone(url);
  };
  assert.deepEqual(await checkConnections({ main: hosts.main }, slow, quick), { main: 'MANAGED_OAUTH_UNREACHABLE' });
  assert.equal(probed.length, 6);
  assert.deepEqual(waits, [15_000, 30_000, 60_000, 60_000, 60_000]);
  assert.ok(clock.ms - begin <= DEADLINE_MS + 15_000);
});
