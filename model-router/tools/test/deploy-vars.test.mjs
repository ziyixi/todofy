import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { CONFIG, generateSecrets, injectedVars, placeholderIn, refusal } from '../deploy-vars.mjs'

const secrets = { ACCESS_OWNER: 'owner@example.test' }

test('release requires its complete owner map and leaves owner-machine provider secrets out', () => {
  assert.deepEqual(generateSecrets({ MODEL_ROUTER_WORKER_SECRETS: JSON.stringify(secrets) }), { ...secrets, ACCESS_OWNER_ALIASES: ' ' })
  assert.throws(() => generateSecrets({}), /MODEL_ROUTER_WORKER_SECRETS/)
  for (const name of ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'CODEX_ACCESS_CLIENT_ID', 'CODEX_ACCESS_CLIENT_SECRET', 'MODEL_ROUTER_NEWSLETTER_TOKEN']) {
    assert.throws(() => generateSecrets({ MODEL_ROUTER_WORKER_SECRETS: JSON.stringify({ ...secrets, [name]: 'synthetic' }) }), /MODEL_ROUTER_WORKER_SECRETS/)
  }
})

test('the optional admin key for the monthly cost read comes only from its own secret, checked and trimmed', () => {
  const map = JSON.stringify(secrets)
  const key = 'sk-ant-synthetic-' + '0'.repeat(32)
  assert.deepEqual(generateSecrets({ MODEL_ROUTER_WORKER_SECRETS: map, MODEL_ROUTER_ANTHROPIC_ADMIN_KEY: `${key}\n` }),
    { ...secrets, ANTHROPIC_ADMIN_KEY: key, ACCESS_OWNER_ALIASES: ' ' })
  assert.deepEqual(generateSecrets({ MODEL_ROUTER_WORKER_SECRETS: map, MODEL_ROUTER_ANTHROPIC_ADMIN_KEY: '' }), { ...secrets, ACCESS_OWNER_ALIASES: ' ' })
  assert.throws(() => generateSecrets({ MODEL_ROUTER_WORKER_SECRETS: map, MODEL_ROUTER_ANTHROPIC_ADMIN_KEY: 'not-a-key' }), /MODEL_ROUTER_ANTHROPIC_ADMIN_KEY/)
})

test('release identity uses the selected source SHA and refuses caller overrides', () => {
  assert.deepEqual(injectedVars({ GITHUB_SHA: 'a'.repeat(40), BUILD_SOURCE_SHA: 'b'.repeat(40), MODEL_ROUTER_MAINTENANCE_MODE: 'false' }), { BUILD_SHA: 'b'.repeat(40), MAINTENANCE_MODE: 'false' })
  assert.match(refusal(['wrangler', 'deploy', '--env', 'other']), /--env/)
  assert.match(refusal(['wrangler', 'deploy', '--keep-vars']), /--keep-vars/)
  assert.match(refusal(['wrangler', 'deploy', '--var', 'BUILD_SHA:other']), /--var/)
})

test('every release requires an explicit maintenance true or false', () => {
  for (const value of ['true', 'false']) {
    assert.equal(injectedVars({ GITHUB_SHA: 'a'.repeat(40), MODEL_ROUTER_MAINTENANCE_MODE: value }).MAINTENANCE_MODE, value)
  }
  for (const value of [undefined, '', 'TRUE', '0']) {
    assert.throws(() => injectedVars({ GITHUB_SHA: 'a'.repeat(40), MODEL_ROUTER_MAINTENANCE_MODE: value }), /MODEL_ROUTER_MAINTENANCE_MODE/)
  }
})

test('actual resource identities are required before any real release', () => {
  assert.equal(placeholderIn('database_id = ""'), 'database_id')
  assert.equal(placeholderIn('database_id = "00000000-0000-0000-0000-000000000000"'), 'database_id')
  const database = 'database_id = "11111111-1111-4111-8111-111111111111"\n'
  assert.equal(placeholderIn(database), 'ACCESS_AUDIENCE')
  assert.equal(placeholderIn(database + `ACCESS_AUDIENCE = "${'a'.repeat(64)}"`), null)
})

test('production has one private domain and private storage without previews', () => {
  const config = readFileSync(CONFIG, 'utf8')
  assert.match(config, /workers_dev = false/)
  assert.match(config, /preview_urls = false/)
  assert.match(config, /run_worker_first = true/)
  assert.match(config, /binding = "REQUEST_BODIES"/)
  assert.match(config, /new_sqlite_classes = \["RouterEngine"\]/)
  assert.doesNotMatch(config, /\[env\.|keep_vars|DEV_AUTH_BYPASS/)
})
