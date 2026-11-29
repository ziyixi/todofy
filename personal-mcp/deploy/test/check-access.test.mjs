import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { checkAccessChallenge, checkConnections, connectionHosts } from '../check-access.mjs'

const host = 'mcp.example.com'
const challenge = 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"'
const reply = (status, header = challenge) => new Response(null, { status, headers: { 'WWW-Authenticate': header } })
/** The challenge Access sends for the host of `url`. */
const own = (url) => reply(401, `Bearer resource_metadata="${new URL(url).origin}/.well-known/oauth-protected-resource"`)
/** Repeats without waiting, each wait recorded. */
const waits = []
const quick = { sleep: async (ms) => { waits.push(ms) } }

test('accepts the managed OAuth challenge without following redirects or logging tokens', async () => {
  await checkAccessChallenge(host, async (url, options) => {
    assert.equal(url, 'https://mcp.example.com/mcp')
    assert.equal(options.redirect, 'manual')
    assert.equal(options.headers.Accept, 'application/json')
    return reply(401)
  })
})

test('rejects interactive redirects and unprotected or failed responses', async () => {
  for (const status of [200, 302, 403, 500]) {
    await assert.rejects(checkAccessChallenge(host, async () => reply(status)), /MANAGED_OAUTH_CHALLENGE_MISSING/)
  }
})

test('rejects missing metadata and another origin in the challenge', async () => {
  for (const header of ['Bearer', 'Basic realm="owner"', challenge.replace('mcp.example.com', 'elsewhere.example.com')]) {
    await assert.rejects(checkAccessChallenge(host, async () => reply(401, header)))
  }
})

test('the committed config names the main and both operations connections, and each gets one probe', async () => {
  const hosts = connectionHosts(readFileSync(new URL('../../wrangler.toml', import.meta.url), 'utf8'))
  const zone = hosts.main.replace(/^mcp\./, '')
  assert.deepEqual(hosts, { main: `mcp.${zone}`, ops_agent: `mcp-ops.${zone}`, ops_owner: `mcp-owner.${zone}` })
  const probed = []
  assert.deepEqual(await checkConnections(hosts, async (url) => { probed.push(url); return own(url) }, quick), {})
  assert.deepEqual(probed, Object.values(hosts).map((name) => `https://${name}/mcp`))
})

test('each connection reports its own failure', async () => {
  const hosts = { main: 'mcp.example.com', ops_agent: 'mcp-ops.example.com', ops_owner: 'mcp-owner.example.com' }
  // The Worker itself answers on the agent's host (no Access application gates it): only that probe fails, after its
  // repeats, since a 5xx may be a Custom Domain still settling.
  waits.length = 0
  assert.deepEqual(await checkConnections(hosts, async (url) => url.startsWith('https://mcp-ops.')
    ? new Response('{"error":"not_configured"}', { status: 503 }) : own(url), quick), { ops_agent: 'MANAGED_OAUTH_CHALLENGE_MISSING' })
  assert.deepEqual(waits, Array(9).fill(15_000))
  // The main connection's challenge never stands in for another host's, and that is never repeated.
  waits.length = 0
  assert.deepEqual(await checkConnections(hosts, async () => reply(401), quick),
    { ops_agent: 'MANAGED_OAUTH_METADATA_INVALID', ops_owner: 'MANAGED_OAUTH_METADATA_INVALID' })
  assert.deepEqual(waits, [])
  // A host the config lacks (or names only in a comment) fails its probe without a request.
  const named = connectionHosts('PUBLIC_HOST = "mcp.example.com"\n# OPS_HOST = "mcp-ops.example.com"\n')
  assert.deepEqual(named, { main: 'mcp.example.com', ops_agent: '', ops_owner: '' })
  const probed = []
  assert.deepEqual(await checkConnections(named, async (url) => { probed.push(url); return own(url) }, quick),
    { ops_agent: 'HOST_INVALID', ops_owner: 'HOST_INVALID' })
  assert.deepEqual(probed, ['https://mcp.example.com/mcp'])
})

test('a new host is probed again while it cannot be reached or answers 5xx, and nothing else is repeated', async () => {
  const hosts = { ops_owner: 'mcp-owner.example.com' }
  for (const [answers, failures, calls] of [
    [['throw', 502, 'own'], {}, 3],
    [Array(10).fill('throw'), { ops_owner: 'MANAGED_OAUTH_UNREACHABLE' }, 10],
    [[403, 'own'], { ops_owner: 'MANAGED_OAUTH_CHALLENGE_MISSING' }, 1],
    [[302, 'own'], { ops_owner: 'MANAGED_OAUTH_CHALLENGE_MISSING' }, 1],
  ]) {
    let call = 0
    const fetcher = async (url) => {
      const answer = answers[call++]
      if (answer === 'throw') throw new TypeError('synthetic connection failure')
      return answer === 'own' ? own(url) : reply(answer)
    }
    assert.deepEqual(await checkConnections(hosts, fetcher, quick), failures)
    assert.equal(call, calls)
  }
})
