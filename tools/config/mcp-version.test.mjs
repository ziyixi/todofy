// house/no-hardcoded-mcp-version (mcp-version.mjs) over small modules.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Linter } from 'eslint';

import { noHardcodedMcpVersion } from './mcp-version.mjs';

const CONFIG = {
  plugins: { house: { rules: { 'no-hardcoded-mcp-version': noHardcodedMcpVersion } } },
  rules: { 'house/no-hardcoded-mcp-version': 'error' },
};

function lint(code) {
  return new Linter().verify(code, CONFIG);
}

test('flags hardcoded string and static template versions on new McpServer', () => {
  for (const code of [
    "new McpServer({ name: 'personal-cloud', version: '0.1.0' });",
    "new McpServer({ name: 'personal-cloud', 'version': '1.0.0' });",
    "new McpServer({ name: 'personal-cloud', version: `0.1.0` });",
    "new sdk.McpServer({ name: 'personal-cloud', version: '0.1.0' });",
  ]) {
    const messages = lint(code);
    assert.deepEqual(
      messages.map(({ ruleId }) => ruleId),
      ['house/no-hardcoded-mcp-version'],
      code,
    );
  }
});

test('allows dynamic build identifiers and unrelated constructors', () => {
  for (const code of [
    "new McpServer({ name: 'personal-cloud', version: env.BUILD_SHA ?? 'development' });",
    "new McpServer({ name: 'personal-cloud', version: buildSha || 'development' });",
    'new McpServer({ name: "personal-cloud", version: `sha-${buildSha}` });',
    "new OtherClass({ name: 'personal-cloud', version: '0.1.0' });",
  ]) {
    assert.deepEqual(lint(code), [], code);
  }
});
