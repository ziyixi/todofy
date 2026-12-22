import assert from 'node:assert/strict';
import { test } from 'node:test';
import { policySetting } from '../push-settings.ts';

const revision = 'a'.repeat(40);

test('writes the compiled policy byte for byte, and nothing that is not one', () => {
  const text = '{"synthetic":true}';
  assert.deepEqual(policySetting(text, revision), { name: 'ops_policy', body: text, revision });
  for (const bad of ['', 'H4sIAAAA', '{'.padEnd(256 * 1024 + 1, ' ')])
    assert.throws(() => policySetting(bad, revision), /SETTINGS_POLICY_REFUSED/);
  assert.throws(() => policySetting(text, 'main'), /SETTINGS_REVISION_INVALID/);
});
