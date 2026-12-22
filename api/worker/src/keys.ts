/**
 * A program's key: `pcloud_<the program's ID>_<32 random bytes>`. The prefix lets a secret scanner know one, and the ID
 * finds the row whose digest it is compared with. Only its SHA-256 is kept; the key itself is in one answer to the owner.
 */
import { sha256Hex } from '@ziyixi/backup-kit';

export const PROGRAM_ID = /^[0-9a-f]{32}$/;
const KEY = /^Bearer (pcloud_([0-9a-f]{32})_[A-Za-z0-9_-]{43})$/;
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const digestOf = (text: string): Promise<string> => sha256Hex(new TextEncoder().encode(text));

/** What a caller says of itself: which program it is, and the digest of the key it shows. */
export interface Caller {
  readonly id: string;
  readonly digest: string;
}

/** The program a request names; null without a key of this form. */
export async function callerOf(request: Request): Promise<Caller | null> {
  const [, key, id] = KEY.exec(request.headers.get('authorization') ?? '') ?? [];
  return key === undefined || id === undefined ? null : { id, digest: await digestOf(key) };
}

/** A new key of a program, and the digest that is kept of it. */
export async function newKey(id: string): Promise<{ readonly key: string; readonly digest: string }> {
  const random = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  const key = `pcloud_${id}_${random.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')}`;
  return { key, digest: await digestOf(key) };
}

/** The ID a CreateProgram request makes: the same one each time it is sent. Null for a request ID that is no UUID4. */
export function idOfRequest(requestId: string): string | null {
  const id = requestId === '' ? crypto.randomUUID() : requestId.toLowerCase();
  return UUID4.test(id) ? id.replaceAll('-', '') : null;
}

/** The request_id (AIP-155) an app gets for a program's own number of a call: the same UUID4 each time. */
export async function requestIdFor(program: string, idempotencyKey: string): Promise<string> {
  const hex = await digestOf(`${program}\n${idempotencyKey}`);
  const variant = ((parseInt(hex.slice(16, 17), 16) & 3) | 8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}
