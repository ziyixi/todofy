// What the shelf's own wrapper (../deploy-vars.mjs) derives: the converter's token, of which the Worker gets the digest.
// Synthetic keys only; the shared recipe's rules are tools/cloud-config's tests.
import { convertDigest, convertToken, generateSecrets, SettingError } from '../deploy-vars.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

const KEY = 'ab'.repeat(32);
const OLD_KEY = 'cd'.repeat(32);
const environment = (more) => ({
  BOOKS_ACCESS_OWNER: 'owner@example.com',
  BOOKS_ACCESS_OWNER_ALIASES: '',
  FLEET_REPORT_HMAC_KEY: KEY,
  ...more,
});

test('the token is the one the converter derives', () => {
  // books-convert/tests/test_shelf.py holds the same pair.
  const token = 'bkc_jn6Vcbd6Xx25ymWTF5hcWqm9kgdiB31zRrrjEmaNkFs';
  assert.equal(convertToken(KEY), token);
  assert.equal(convertDigest(KEY), createHash('sha256').update(token).digest('hex'));
});

test('the Worker gets digests only; the previous one is cleared when no key is being replaced', () => {
  const written = generateSecrets(environment());
  assert.equal(written.CONVERT_TOKEN_SHA256, convertDigest(KEY));
  assert.equal(written.CONVERT_TOKEN_SHA256_PREVIOUS, ' ');
  assert.ok(!JSON.stringify(written).includes(KEY) && !JSON.stringify(written).includes('bkc_'));
  const changing = generateSecrets(environment({ FLEET_REPORT_HMAC_KEY_PREVIOUS: OLD_KEY }));
  assert.equal(changing.CONVERT_TOKEN_SHA256_PREVIOUS, convertDigest(OLD_KEY));
  for (const value of [undefined, '', 'ab', 'x'.repeat(64)])
    assert.throws(() => generateSecrets(environment({ FLEET_REPORT_HMAC_KEY: value })), SettingError);
});
