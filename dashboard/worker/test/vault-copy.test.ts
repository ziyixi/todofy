/** The offline copy's check (src/vault-copy.ts): VAULT_FINGERPRINTS read strictly, Home's own fingerprints, the conditions. */
import { credentialFingerprint } from '@ziyixi/ops-kit';
import { describe, expect, it } from 'vitest';
import {
  homeCredentials,
  MAX_VAULT_FINGERPRINTS,
  VAULT_CREDENTIALS,
  vaultCopy,
  vaultCopyConditions,
} from '../src/vault-copy.ts';

const A = '0123456789abcdef';
const B = 'fedcba9876543210';

describe('vaultCopy', () => {
  it('reads a JSON array of fingerprints', () => {
    expect(vaultCopy(JSON.stringify([A, B]))).toEqual(new Set([A, B]));
    expect(vaultCopy('[]')).toEqual(new Set());
  });

  it('is unset without the secret and invalid for anything but fingerprints', () => {
    expect(vaultCopy(undefined)).toBe('unset');
    expect(vaultCopy(' ')).toBe('unset');
    for (const text of [
      '{',
      '{}',
      '"0123456789abcdef"',
      '["0123456789ABCDEF"]',
      '["0123456789abcde"]',
      '[1]',
      '[null]',
      JSON.stringify(Array.from({ length: MAX_VAULT_FINGERPRINTS + 1 }, () => A)),
    ]) {
      expect(vaultCopy(text), text).toBe('invalid');
    }
  });
});

describe('homeCredentials', () => {
  it("fingerprints the Worker secrets Home holds under the copy's name for Home, and leaves out unset ones", async () => {
    expect(VAULT_CREDENTIALS.app).toBe('dashboard');
    const [name] = VAULT_CREDENTIALS.names;
    expect(await homeCredentials({})).toEqual([]);
    expect(await homeCredentials({ [name]: 'synthetic-value', OTHER: 'x' })).toEqual([
      { name, fingerprint: await credentialFingerprint('dashboard', name, 'synthetic-value') },
    ]);
  });
});

describe('vaultCopyConditions', () => {
  const reports = [
    { source: 'dashboard', credentials: [{ name: 'EXAMPLE_TOKEN', fingerprint: A }] },
    {
      source: 'mailsort',
      credentials: [
        { name: 'EXAMPLE_TOKEN', fingerprint: A },
        { name: 'EXAMPLE_KEY', fingerprint: B },
      ],
    },
    { source: 'links', credentials: [] },
  ];

  it('reports nothing while no source reports a credential', () => {
    expect(vaultCopyConditions('unset', [{ source: 'links', credentials: [] }])).toEqual([]);
  });

  it("warns once, as Home's, without a readable copy", () => {
    expect(vaultCopyConditions('unset', reports)).toEqual([
      {
        source: 'dashboard',
        code: 'vault_copy_unchecked',
        severity: 'warning',
        metrics: { credentials_reported: 3, fingerprints_invalid: 0 },
      },
    ]);
    expect(vaultCopyConditions('invalid', reports)[0]?.metrics.fingerprints_invalid).toBe(1);
  });

  it('warns per source for each held credential the copy lacks', () => {
    expect(vaultCopyConditions(new Set([A, B]), reports)).toEqual([]);
    expect(vaultCopyConditions(new Set([A]), reports)).toEqual([
      {
        source: 'mailsort',
        code: 'vault_copy_stale',
        severity: 'warning',
        metrics: { credentials_unmatched: 1, credentials_reported: 2 },
      },
    ]);
    expect(vaultCopyConditions(new Set(), reports).map((condition) => condition.source)).toEqual([
      'dashboard',
      'mailsort',
    ]);
  });
});
