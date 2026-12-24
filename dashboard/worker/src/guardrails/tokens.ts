/**
 * Server-random ids and secrets (docs/design.md §14): lease, lock, run and plan ids, the round's lease token, a fix
 * run's lock token and the owner's one-time decision tokens. A secret is returned once and stored only as its SHA-256,
 * so a backup or a read of the tables never holds one. A decision token is handed out only by the owner's item read
 * (`/ops-owner`'s ops_item_get), bound to the item's version (its etag) when it was read; an approval spends it, used or
 * not, and any change of the item voids it.
 */
import type { ReadRows } from '../items/audit.ts';
import { TOKENS_MAX } from './schema.ts';

/** A secret: 64 lowercase hex digits (256 random bits), within ops-v1's RunId format like every id. */
const SECRET = /^[0-9a-f]{64}$/;

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** A new secret. */
export function newSecret(): string {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}

export function isSecret(value: unknown): value is string {
  return typeof value === 'string' && SECRET.test(value);
}

/** A new id with `prefix` (`l` a lease, `f` a fix lock, `op` a run, `p` a plan option, `w` a wake). */
export function newId(prefix: 'l' | 'f' | 'op' | 'p' | 'a' | 'w'): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

/** SHA-256 of `text`, as 64 hex digits. */
export async function sha256(text: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
}

/** A decision token's check: usable, or why not. */
export type TokenCheck = 'ok' | 'token_invalid' | 'token_expired' | 'token_used';

interface TokenRow extends Record<string, SqlStorageValue> {
  item: number;
  etag: string;
  expires_at: number;
  used_at: number | null;
}

/** The owner's decision tokens (`ops_tokens`). */
export class DecisionTokens {
  private readonly sql: SqlStorage;
  private readonly readRows: ReadRows;

  constructor(sql: SqlStorage, readRows: ReadRows) {
    this.sql = sql;
    this.readRows = readRows;
  }

  /**
   * Stores the hash of a new token for item `item` at version `etag`, valid `validMs` from `now`; expired and used
   * tokens go first, and the oldest beyond TOKENS_MAX.
   */
  issue(hash: string, item: number, etag: string, now: number, validMs: number): void {
    this.sql.exec('DELETE FROM ops_tokens WHERE expires_at <= ? OR used_at IS NOT NULL', now);
    this.sql.exec(
      'DELETE FROM ops_tokens WHERE hash IN (SELECT hash FROM ops_tokens ORDER BY issued_at DESC LIMIT -1 OFFSET ?)',
      TOKENS_MAX - 1,
    );
    this.sql.exec(
      'INSERT INTO ops_tokens (hash, item, etag, issued_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?, NULL)',
      hash,
      item,
      etag,
      now,
      now + validMs,
    );
  }

  /** Spends the token of `hash` for item `item` at version `etag`: marked used when it was valid, whatever comes next. */
  spend(hash: string, item: number, etag: string, now: number): TokenCheck {
    const row = this.readRows<TokenRow>(
      'SELECT item, etag, expires_at, used_at FROM ops_tokens WHERE hash = ?',
      hash,
    )[0];
    if (row?.item !== item || row.etag !== etag) return 'token_invalid';
    if (row.used_at !== null) return 'token_used';
    if (row.expires_at <= now) return 'token_expired';
    this.sql.exec('UPDATE ops_tokens SET used_at = ? WHERE hash = ?', now, hash);
    return 'ok';
  }
}
