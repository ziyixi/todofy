// The export destination (../trace-export.mjs) against a fake of Cloudflare's API. Synthetic keys and IDs only.
import { ingestDigest, ingestToken, main } from '../trace-export.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

const REPORT_KEY = 'ab'.repeat(32);
const ACCOUNT = '1'.repeat(32);
const ARGV = ['register', '--account', ACCOUNT, '--host', 'traces.example.org'];
const ENV = { CLOUDFLARE_API_TOKEN: 'a-synthetic-token', FLEET_REPORT_HMAC_KEY: REPORT_KEY };

/** Runs the command against `answers`, one [status, result] per request; gives its lines, code and requests. */
async function run(answers, { argv = ARGV, env = ENV } = {}) {
  const requests = [];
  const lines = [];
  const code = await main(argv, env, {
    log: (line) => lines.push(line),
    fetchImpl: async (url, init) => {
      requests.push({ url, method: init.method, body: init.body && JSON.parse(init.body) });
      const [status, result] = answers.shift() ?? [500, null];
      return Response.json({ success: status < 400, result }, { status });
    },
  });
  for (const secret of [REPORT_KEY, ENV.CLOUDFLARE_API_TOKEN, ingestToken(REPORT_KEY)])
    assert.ok(!lines.join('\n').includes(secret));
  return { code, lines, requests };
}

test('the token is a one-way derivation, and the Worker gets only its digest', () => {
  // The Go services derive it themselves (packages/go-tracing, TestTokenIsTheOneTheStoreKnows).
  assert.equal(ingestToken(REPORT_KEY), 'trc_OZGzUAXV3uEAKesR3DNEtHN7e44pcPU1QE3K1VSldsg');
  assert.notEqual(ingestToken(REPORT_KEY), ingestToken('cd'.repeat(32)));
  assert.equal(ingestDigest(REPORT_KEY), createHash('sha256').update(ingestToken(REPORT_KEY)).digest('hex'));
});

test('a new account gets the destination, before anything can answer there', async () => {
  const { code, lines, requests } = await run([
    [200, [{ name: 'another', slug: 'another' }]],
    [201, {}],
  ]);
  assert.deepEqual([code, lines], [0, ['TRACE_DESTINATION_CREATED']]);
  assert.equal(
    requests[1].url,
    `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/observability/destinations`,
  );
  assert.deepEqual(requests[1].body, {
    name: 'traces',
    enabled: true,
    skipPreflightCheck: true,
    configuration: {
      type: 'logpush',
      logpushDataset: 'opentelemetry-traces',
      url: 'https://traces.example.org/v1/traces',
      headers: { authorization: `Bearer ${ingestToken(REPORT_KEY)}` },
    },
  });
});

test('an existing destination is written again, so a changed key or host reaches it', async () => {
  const { code, lines, requests } = await run([
    [200, [{ name: 'traces', slug: 'traces-1' }]],
    [200, {}],
  ]);
  assert.deepEqual([code, lines], [0, ['TRACE_DESTINATION_UPDATED']]);
  assert.equal(requests[1].method, 'PATCH');
  assert.ok(requests[1].url.endsWith('/destinations/traces-1'));
  assert.equal(requests[1].body.configuration.replaceHeaders, true);
});

test('a token without the permission is reported and does not fail the release', async () => {
  for (const answers of [
    [[403, null]],
    [
      [200, []],
      [403, null],
    ],
  ]) {
    const { code, lines } = await run(answers);
    assert.equal(code, 0);
    assert.match(lines[0], /^::warning::TRACE_DESTINATION_REFUSED/);
  }
});

test('any other answer, a missing input or another command fails', async () => {
  assert.equal((await run([[500, null]])).code, 1);
  assert.equal((await run([[200, {}]])).code, 1);
  assert.equal((await run([], { env: { ...ENV, FLEET_REPORT_HMAC_KEY: 'short' } })).code, 1);
  assert.equal((await run([], { env: { ...ENV, CLOUDFLARE_API_TOKEN: '' } })).code, 1);
  assert.equal((await run([], { argv: ['remove'] })).code, 1);
  assert.equal((await run([], { argv: ARGV.with(2, 'an-account') })).code, 1);
  assert.equal((await run([], { argv: ARGV.with(4, 'https://traces.example.org') })).code, 1);
});
