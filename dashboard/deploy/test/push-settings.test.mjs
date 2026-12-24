import assert from 'node:assert/strict';
import { test } from 'node:test';
import { policySetting, signalsSetting, splitsSetting } from '../push-settings.ts';

const revision = 'a'.repeat(40);

for (const [name, of, code] of [
  ['ops_policy', policySetting, /SETTINGS_POLICY_REFUSED/],
  ['fix_splits', splitsSetting, /SETTINGS_FIX_SPLITS_REFUSED/],
  ['private_signals', signalsSetting, /SETTINGS_PRIVATE_SIGNALS_REFUSED/],
])
  test(`writes ${name} byte for byte, and nothing that is not one`, () => {
    const text = '{"synthetic":true}';
    assert.deepEqual(of(text, revision), { name, body: text, revision });
    for (const bad of ['', 'H4sIAAAA', '{'.padEnd(256 * 1024 + 1, ' ')]) assert.throws(() => of(bad, revision), code);
    assert.throws(() => of(text, 'main'), /SETTINGS_REVISION_INVALID/);
  });
