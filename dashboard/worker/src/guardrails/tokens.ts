/**
 * Server-random ids and secrets (docs/design.md §14): lock, run and wake ids, and a repair run's lock token. A secret is
 * returned once and stored only as its SHA-256, so a backup or a read of the tables never holds one.
 */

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

/** A new id with `prefix` (`f` a repair's lock, `op` an operation's run, `h` a step of Home's own, `w` a wake). */
export function newId(prefix: 'f' | 'op' | 'h' | 'w'): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

/** SHA-256 of `text`, as 64 hex digits. */
export async function sha256(text: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
}
