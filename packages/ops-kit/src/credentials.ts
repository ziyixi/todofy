/**
 * The fingerprints of the credentials an app holds (ops-v1 OpsStatus.credentials): for the dashboard to tell whether
 * the owner's offline copy of each still matches what the app holds, without either side showing a value. A
 * fingerprint is the first 64 bits of SHA-256 over a fixed label, the app's name, the credential's name and its value
 * (one per line), in lowercase hex: the same value under another app or name fingerprints differently, and 64 bits of
 * a random key's hash say nothing usable about the key. Only the high-entropy credentials an app.toml marks for the
 * offline copy are fingerprinted: each app's VAULT_CREDENTIALS is generated from its app.toml
 * (tools/service-catalog/catalog.py, region `vault-credentials`). The offline copy's tool computes the same function;
 * contracts/ops-v1/credential-fingerprints.json holds synthetic cases both sides check.
 */
import type { CredentialFingerprint } from '@ziyixi/proto/ops/v1/ops_pb';
import type { OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';

/** The label that starts every fingerprinted text; a new scheme takes a new label. */
export const CREDENTIAL_FINGERPRINT_LABEL = 'todofy-credential-fingerprint-v1';
/** OpsStatus.credentials holds at most this many. */
export const MAX_CREDENTIALS = 16;

/** An app's generated VAULT_CREDENTIALS: its name in the offline copy and the credentials it holds there. */
export interface VaultCredentials<N extends string = string> {
  readonly app: string;
  readonly names: readonly N[];
}

const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'));

/** One credential's fingerprint: 16 lowercase hex digits. */
export async function credentialFingerprint(app: string, name: string, value: string): Promise<string> {
  const text = `${CREDENTIAL_FINGERPRINT_LABEL}\n${app}\n${name}\n${value}`;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(digest.subarray(0, 8), (byte) => HEX[byte]).join('');
}

/**
 * OpsStatus.credentials: each named credential's fingerprint, in the generated order. One without a value (unset, or
 * empty) is left out, as one the app does not hold.
 */
export async function credentialFingerprints<N extends string>(
  credentials: VaultCredentials<N>,
  values: Readonly<Record<N, string | null | undefined>>,
): Promise<Pick<CredentialFingerprint, 'name' | 'fingerprint'>[]> {
  if (credentials.names.length > MAX_CREDENTIALS) throw new Error('too_many_credentials');
  const held = credentials.names.flatMap((name) => {
    const value = values[name];
    return typeof value === 'string' && value !== '' ? [[name, value] as const] : [];
  });
  return Promise.all(
    held.map(async ([name, value]) => ({
      name,
      fingerprint: await credentialFingerprint(credentials.app, name, value),
    })),
  );
}

/** The named Worker secrets from an app's env (each name must be one its Env declares); one that is not a string is unset. */
export function heldSecrets<E extends object, N extends keyof E & string>(
  env: E,
  names: readonly N[],
): Record<N, string | undefined> {
  const values = {} as Record<N, string | undefined>;
  for (const name of names) {
    const value: unknown = env[name];
    values[name] = typeof value === 'string' ? value : undefined;
  }
  return values;
}

/** The status (wire JSON) with OpsStatus.credentials; as it is when the app holds none of them. */
export function withCredentials(
  status: OpsStatus,
  credentials: readonly Pick<CredentialFingerprint, 'name' | 'fingerprint'>[],
): OpsStatus {
  if (credentials.length === 0) return status;
  return { ...status, credentials: credentials.map(({ name, fingerprint }) => ({ name, fingerprint })) };
}

/** The status with the fingerprints of the Worker secrets its generated VAULT_CREDENTIALS names, read from the env. */
export async function withSecretFingerprints<E extends object, N extends keyof E & string>(
  status: OpsStatus,
  credentials: VaultCredentials<N>,
  env: E,
): Promise<OpsStatus> {
  return withCredentials(status, await credentialFingerprints(credentials, heldSecrets(env, credentials.names)));
}
