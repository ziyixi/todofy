/** What is never remembered (src/secret.ts). Every key and number here is made up. */
import { expect, it } from 'vitest';
import { looksSecret } from '../src/secret.ts';

it.each([
  ['-----BEGIN', 'PRIVATE KEY-----'].join(' '),
  `the key is sk-${'a1'.repeat(12)}`,
  ['gh', 'p_', 'a1B2'.repeat(6)].join(''),
  '银行的密码是 hunter2!',
  'password: correct-horse',
  '社保号 123-45-6789',
  '卡号 4242 4242 4242 4242',
  `登录用 ${'aB3x'.repeat(8)}`,
])('refuses %s', (text) => {
  expect(looksSecret(text)).toBe(true);
});

it.each([
  '密码都放在密码管理器里，不要问我要',
  '号码保留，2027-10-22 前要续',
  '房租每月 2450，订单 2026122200451234',
  'https://example.org/a-long-path/of-many-words/that-says-nothing',
  '喜欢 token 这个词，不喜欢 secret',
])('keeps %s', (text) => {
  expect(looksSecret(text)).toBe(false);
});
