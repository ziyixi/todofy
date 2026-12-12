/**
 * HomeState's Ed25519 key for the deployment daemon's signed operations method (`platform.ops.v1`,
 * proto/platform/ops/v1/ops_command_service.proto; platform/src/personal_cloud/deployment/README.md "Operations
 * channel"). Home signs every request it sends there (platform-ops-client.ts); the VPS holds only the public key, which
 * the owner copies from Home (GetPlatformOpsKey) into the daemon's installed keys.
 *
 * The pair is made with WebCrypto on first use (the owner's first read of the public key, or the first signed request)
 * and kept in one row of HomeState's table `platform_ops_key`. A backup leaves the table out and a restore never fills
 * it (backup.ts EXCLUDED_TABLES), so the private key never leaves this object: a restored or new object makes a key of
 * its own, whose public key the owner installs on the VPS again (docs/backup.md). Nothing serves, logs or records the
 * private key; the owner API answers the key id and the public key only.
 *
 * The key id is `home_` and the first 12 hex digits of the public key's SHA-256: a `Code` of the daemon, and a
 * fingerprint the owner can compare with what the VPS holds. A new key in place of this one (rotate) is an action only
 * Home takes, with a proof of the owner's passkey for replacing exactly the stored key (passkeys.ts, purpose
 * `rotate_platform_ops_key` with its id), so a page that showed an older key replaces nothing.
 */

export const PLATFORM_OPS_KEY_TABLE = 'platform_ops_key';
/** The tables a backup leaves out and a restore does not fill (backup.ts EXCLUDED_TABLES). */
export const PLATFORM_OPS_KEY_TABLES: readonly string[] = [PLATFORM_OPS_KEY_TABLE];
/** HomeState's table (state-store.ts SCHEMA): one row, the private key as unpadded base64url PKCS#8. */
export const PLATFORM_OPS_KEY_SCHEMA = `CREATE TABLE IF NOT EXISTS ${PLATFORM_OPS_KEY_TABLE} (
    slot INTEGER PRIMARY KEY CHECK (slot = 1),
    key_id TEXT NOT NULL,
    public_key TEXT NOT NULL,
    private_key TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`;

const ED25519 = { name: 'Ed25519' } as const;

/** The key as the owner sees it: its id, its raw public key in unpadded base64url (43 characters) and when it was made. */
export interface PlatformOpsPublicKey {
  readonly key_id: string;
  readonly public_key: string;
  readonly created_at: number;
}

/** A new key pair's parts: the raw public key and the PKCS#8 private key. */
export interface KeyMaterial {
  readonly public_raw: Uint8Array;
  readonly private_pkcs8: Uint8Array;
}

/** Makes a key pair; WebCrypto's in production, a fixed synthetic one in the tests. */
export type KeyMaker = () => Promise<KeyMaterial>;

export type KeyStorage = Pick<DurableObjectStorage, 'sql' | 'transactionSync'>;

interface KeyRow extends Record<string, SqlStorageValue> {
  key_id: string;
  public_key: string;
  private_key: string;
  created_at: number;
}

/** Unpadded base64url (RFC 4648 §5). */
export function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** The key id of a raw public key: `home_` and the first 12 hex digits of its SHA-256. */
export async function keyIdOf(publicRaw: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', publicRaw));
  return `home_${Array.from(digest.slice(0, 6), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** A new Ed25519 pair from WebCrypto, exported once to be stored. */
export const webCryptoKey: KeyMaker = async () => {
  const pair = (await crypto.subtle.generateKey(ED25519, true, ['sign', 'verify'])) as CryptoKeyPair;
  const [publicRaw, privatePkcs8] = await Promise.all([
    crypto.subtle.exportKey('raw', pair.publicKey),
    crypto.subtle.exportKey('pkcs8', pair.privateKey),
  ]);
  return {
    public_raw: new Uint8Array(publicRaw as ArrayBuffer),
    private_pkcs8: new Uint8Array(privatePkcs8 as ArrayBuffer),
  };
};

export class PlatformOpsKey {
  readonly #storage: KeyStorage;
  readonly #make: KeyMaker;
  /** The stored private key, imported once per instance (not extractable). */
  #signer: { readonly key_id: string; readonly key: CryptoKey } | null = null;

  constructor(storage: KeyStorage, make: KeyMaker = webCryptoKey) {
    this.#storage = storage;
    this.#make = make;
  }

  #row(): KeyRow | null {
    return (
      this.#storage.sql
        .exec<KeyRow>(
          `SELECT key_id, public_key, private_key, created_at FROM ${PLATFORM_OPS_KEY_TABLE} WHERE slot = 1`,
        )
        .toArray()[0] ?? null
    );
  }

  /** The stored key's public part, or null before its first use. */
  stored(): PlatformOpsPublicKey | null {
    const row = this.#row();
    return row === null ? null : { key_id: row.key_id, public_key: row.public_key, created_at: row.created_at };
  }

  /** The key's public part, the key made at `now` on first use; of two first uses at once the first stored one stays. */
  async current(now: number): Promise<PlatformOpsPublicKey> {
    const stored = this.stored();
    if (stored !== null) return stored;
    const made = await this.#make();
    const publicRaw = new Uint8Array(made.public_raw);
    const keyId = await keyIdOf(publicRaw);
    this.#storage.transactionSync(() => {
      if (this.#row() !== null) return;
      this.#storage.sql.exec(
        `INSERT INTO ${PLATFORM_OPS_KEY_TABLE} (slot, key_id, public_key, private_key, created_at) VALUES (1, ?, ?, ?, ?)`,
        keyId,
        base64url(publicRaw),
        base64url(made.private_pkcs8),
        now,
      );
    });
    const key = this.stored();
    if (key === null) throw new Error('platform_ops_key_missing');
    return key;
  }

  /** `bytes` signed with Ed25519 by the key (made at `now` on first use): its id and the unpadded base64url signature. */
  async sign(bytes: Uint8Array, now: number): Promise<{ readonly key_id: string; readonly signature: string }> {
    const { key_id: keyId } = await this.current(now);
    if (this.#signer?.key_id !== keyId) {
      const row = this.#row();
      if (row === null) throw new Error('platform_ops_key_missing');
      this.#signer = {
        key_id: row.key_id,
        key: await crypto.subtle.importKey('pkcs8', fromBase64url(row.private_key), ED25519, false, ['sign']),
      };
    }
    const signer = this.#signer;
    return {
      key_id: signer.key_id,
      signature: base64url(new Uint8Array(await crypto.subtle.sign(ED25519, signer.key, bytes))),
    };
  }

  /**
   * A new key in place of the stored one, only when `spend` passes for the stored key's id: the caller spends the
   * owner's passkey proof for exactly that key there (an empty id before the first key, which no proof is for). The
   * pair is made before the transaction (WebCrypto is asynchronous); inside it the proof is spent and the row replaced,
   * so of two rotations with one proof only the first replaces the key. Answers the new key's public part, or the
   * proof's refusal; the old key signs nothing more.
   */
  async rotate<R extends string>(
    spend: (keyId: string) => 'ok' | R,
    now: number,
  ): Promise<{ readonly ok: true; readonly key: PlatformOpsPublicKey } | { readonly ok: false; readonly code: R }> {
    const made = await this.#make();
    const publicRaw = new Uint8Array(made.public_raw);
    const keyId = await keyIdOf(publicRaw);
    const refused = this.#storage.transactionSync((): R | null => {
      const check = spend(this.#row()?.key_id ?? '');
      if (check !== 'ok') return check;
      this.#storage.sql.exec(
        `UPDATE ${PLATFORM_OPS_KEY_TABLE} SET key_id = ?, public_key = ?, private_key = ?, created_at = ? WHERE slot = 1`,
        keyId,
        base64url(publicRaw),
        base64url(made.private_pkcs8),
        now,
      );
      return null;
    });
    if (refused !== null) return { ok: false, code: refused };
    this.#signer = null;
    const key = this.stored();
    if (key === null) throw new Error('platform_ops_key_missing');
    return { ok: true, key };
  }
}
