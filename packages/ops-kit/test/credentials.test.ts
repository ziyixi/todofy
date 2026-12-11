/** The credentials' fingerprints (src/credentials.ts) against the contract's synthetic cases. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CREDENTIAL_FINGERPRINT_LABEL,
  credentialFingerprint,
  credentialFingerprints,
  heldSecrets,
  MAX_CREDENTIALS,
  withCredentials,
  withSecretFingerprints,
} from '../src/index.ts';
import type { OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';

interface Golden {
  readonly label: string;
  readonly cases: readonly {
    readonly app: string;
    readonly name: string;
    readonly value: string;
    readonly fingerprint: string;
  }[];
}

const GOLDEN = JSON.parse(
  readFileSync(
    join(import.meta.dirname, '..', '..', '..', 'contracts', 'ops-v1', 'credential-fingerprints.json'),
    'utf8',
  ),
) as Golden;

describe('credentialFingerprint', () => {
  it('gives each synthetic case of the contract its fingerprint', async () => {
    expect(GOLDEN.label).toBe(CREDENTIAL_FINGERPRINT_LABEL);
    expect(GOLDEN.cases.length).toBeGreaterThanOrEqual(4);
    for (const golden of GOLDEN.cases) {
      expect(await credentialFingerprint(golden.app, golden.name, golden.value), `${golden.app}/${golden.name}`).toBe(
        golden.fingerprint,
      );
    }
  });

  it('is 16 lowercase hex digits, and another app or name changes it', async () => {
    const one = await credentialFingerprint('example-app', 'EXAMPLE_TOKEN', 'synthetic-value');
    expect(one).toMatch(/^[0-9a-f]{16}$/);
    expect(await credentialFingerprint('other-app', 'EXAMPLE_TOKEN', 'synthetic-value')).not.toBe(one);
    expect(await credentialFingerprint('example-app', 'OTHER_TOKEN', 'synthetic-value')).not.toBe(one);
  });
});

describe('credentialFingerprints', () => {
  const CREDENTIALS = { app: 'example-app', names: ['EXAMPLE_TOKEN', 'EXAMPLE_KEY', 'EXAMPLE_PREVIOUS'] } as const;

  it('fingerprints the held ones in the generated order and leaves out one without a value', async () => {
    const answer = await credentialFingerprints(CREDENTIALS, {
      EXAMPLE_PREVIOUS: '',
      EXAMPLE_KEY: 'line-one\nline-two',
      EXAMPLE_TOKEN: 'synthetic-value',
    });
    expect(answer).toEqual([
      { name: 'EXAMPLE_TOKEN', fingerprint: '1d5b9068a61fb1c0' },
      { name: 'EXAMPLE_KEY', fingerprint: 'b4e1d720e1fefefd' },
    ]);
    expect(
      await credentialFingerprints(CREDENTIALS, {
        EXAMPLE_TOKEN: undefined,
        EXAMPLE_KEY: null,
        EXAMPLE_PREVIOUS: undefined,
      }),
    ).toEqual([]);
  });

  it(`refuses more than ${String(MAX_CREDENTIALS)} names`, async () => {
    const names = Array.from({ length: MAX_CREDENTIALS + 1 }, (_, index) => `EXAMPLE_${String(index)}`);
    await expect(credentialFingerprints({ app: 'example-app', names }, {})).rejects.toThrow('too_many_credentials');
  });
});

describe('heldSecrets', () => {
  it('reads the named env values, a value that is not a string as unset', () => {
    const env = {
      EXAMPLE_TOKEN: 'synthetic-value',
      EXAMPLE_KEY: undefined as string | undefined,
      EXAMPLE_BINDING: { get: () => null },
    };
    expect(heldSecrets(env, ['EXAMPLE_TOKEN', 'EXAMPLE_KEY', 'EXAMPLE_BINDING'])).toEqual({
      EXAMPLE_TOKEN: 'synthetic-value',
      EXAMPLE_KEY: undefined,
      EXAMPLE_BINDING: undefined,
    });
  });
});

describe('withCredentials', () => {
  const STATUS = {
    version: 'ops-v1',
    app: 'example-app',
    generatedAt: '2026-11-28T12:00:00Z',
    health: 'ok',
  } as unknown as OpsStatus;

  it('adds the fingerprints, and leaves a status without any as it is', () => {
    expect(withCredentials(STATUS, [])).toBe(STATUS);
    expect(withCredentials(STATUS, [{ name: 'EXAMPLE_TOKEN', fingerprint: '1d5b9068a61fb1c0' }]).credentials).toEqual([
      { name: 'EXAMPLE_TOKEN', fingerprint: '1d5b9068a61fb1c0' },
    ]);
  });

  it('reads the named Worker secrets from the env', async () => {
    const credentials = { app: 'example-app', names: ['EXAMPLE_TOKEN', 'EXAMPLE_PREVIOUS'] } as const;
    const env = { EXAMPLE_TOKEN: 'synthetic-value', EXAMPLE_PREVIOUS: undefined as string | undefined, OTHER: 'x' };
    expect((await withSecretFingerprints(STATUS, credentials, env)).credentials).toEqual([
      { name: 'EXAMPLE_TOKEN', fingerprint: '1d5b9068a61fb1c0' },
    ]);
    expect(await withSecretFingerprints(STATUS, credentials, { ...env, EXAMPLE_TOKEN: undefined })).toBe(STATUS);
  });
});
