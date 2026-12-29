import assert from 'node:assert/strict';
import { test } from 'node:test';
import { field, isOwnerHost } from '../session.mjs';

test('the agent is named to the hosts of the zone only', () => {
  const named = (url) => isOwnerHost(url, 'example.com');
  for (const url of ['https://home.example.com/', 'https://a.b.example.com/x?y=1', 'wss://home.example.com/ws'])
    assert.equal(named(url), true, url);
  for (const url of [
    'http://home.example.com/',
    'ws://home.example.com/ws',
    'https://example.com/',
    'https://home.example.com.other.test/',
    'https://notexample.com/',
    'https://other.test/?u=home.example.com',
    'https://team.cloudflareaccess.com/cdn-cgi/access/login/home.example.com',
  ])
    assert.equal(named(url), false, url);
});

test('a setting is read from the top of the file, not from a table', () => {
  const toml = 'version = 1\nzone = "example.com"\n\n[other]\nagent = "in-a-table"\n';
  assert.equal(field(toml, 'zone'), 'example.com');
  assert.equal(field(toml, 'agent'), null);
});
