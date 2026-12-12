/**
 * The machine routes' gate in the Worker (README "HTTP protocol"), before any Durable Object request: an Access Bypass
 * application lets the machine paths through Access, so the Worker answers every key it does not know itself. A
 * malformed Authorization is 401 at once. A well-formed key is compared, by its SHA-256, with the deployment's derived
 * keys (the VPS backup job's VPS_BACKUP_KEY and the code backup's CODE_BACKUP_KEY, each with its _PREVIOUS slot while
 * the Fleet key changes, hashed here) and with the digests of the keys StorageState holds unrevoked, which this isolate
 * keeps for KEYS_CACHE_MS: a key that is not among them is 401 without a call, and the digests are read again at most
 * once per KEYS_RECHECK_MS for such a key (to see a key created since). StorageState still authenticates every
 * forwarded key itself (a key revoked since the read is refused there). While a restore is unfinished StorageState
 * answers no digests, and every well-formed key goes on to the object, which refuses it with RESTORE_RUNNING.
 *
 * Each read of the digests carries the refusals this isolate counted since its last read (refusals.ts), so a refused
 * key costs no call of its own. With the loopback development bypass (the workerd suite) the digests are read for every
 * request. Nothing here logs a key, a digest or a path.
 */
import { Code } from '@ziyixi/proto/rpc-status';
import { MACHINE_AUTHORIZATION, STATE_NAME, type Env } from './env.ts';
import { failure } from './errors.ts';
import { digest } from './keys.ts';

/** How long this isolate keeps StorageState's digests, and how often a key not among them reads them again. */
export const KEYS_CACHE_MS = 60_000;
export const KEYS_RECHECK_MS = 10_000;

/** StorageState's RPC the gate calls (state.ts). */
export interface KeyHolder {
  /** The digests of the keys not revoked, after adding `refused` refusals; null while a restore is unfinished. */
  machineDigests(refused: number): Promise<string[] | null>;
}

let held: { readonly at: number; readonly digests: ReadonlySet<string> } | null = null;
let refused = 0;
/** The derived keys' digests by key, hashed once per isolate (a new secret is a new Worker version). */
const derived = new Map<string, string>();

/** Test hook: forget the digests and the count kept in memory. */
export function forgetMachineKeys(): void {
  held = null;
  refused = 0;
  derived.clear();
}

/** The digests, read again when older than `maxAge`; null while a restore is unfinished. */
async function heldDigests(env: Env, maxAge: number): Promise<ReadonlySet<string> | null> {
  const now = Date.now();
  if (held !== null && now - held.at < maxAge) return held.digests;
  const holder = env.STORAGE.get(env.STORAGE.idFromName(STATE_NAME)) as unknown as KeyHolder;
  const count = refused;
  refused = 0;
  let answer: string[] | null;
  try {
    answer = await holder.machineDigests(count);
  } catch {
    // The count waits for the next read; the request is answered as an unavailable dependency.
    refused += count;
    throw failure(Code.UNAVAILABLE, 'UNAVAILABLE');
  }
  if (answer === null) {
    held = null;
    return null;
  }
  held = { at: now, digests: new Set(answer) };
  return held.digests;
}

/** The derived keys, each with the slot of the key derived from the previous Fleet key (deploy-vars.mjs). */
const DERIVED = [
  ['VPS_BACKUP_KEY', 'VPS_BACKUP_KEY_PREVIOUS'],
  ['CODE_BACKUP_KEY', 'CODE_BACKUP_KEY_PREVIOUS'],
  ['KV_BACKUP_KEY', 'KV_BACKUP_KEY_PREVIOUS'],
] as const;

/**
 * Whether `hash` is a derived key's: the VPS backup job's or the code backup's (vps-backup.ts, code-backup.ts), or,
 * beside a configured one, the key derived from the previous Fleet key (a cleared slot, one space, matches no key).
 */
async function derivedKey(env: Env, hash: string): Promise<boolean> {
  for (const [current, previous] of DERIVED) {
    if (env[current] === undefined) continue;
    for (const key of [env[current], env[previous]]) {
      if (key === undefined) continue;
      const value = derived.get(key) ?? (await digest(key));
      derived.set(key, value);
      if (hash === value) return true;
    }
  }
  return false;
}

/**
 * Throws 401 UNAUTHORIZED unless the request carries a well-formed key that is a derived one or one StorageState holds
 * (or StorageState is restoring); `fresh` reads the digests for this request (the loopback development bypass).
 */
export async function machineGate(request: Request, env: Env, fresh: boolean): Promise<void> {
  const authorization = request.headers.get('authorization') ?? '';
  if (!MACHINE_AUTHORIZATION.test(authorization)) throw failure(Code.UNAUTHENTICATED, 'UNAUTHORIZED');
  const hash = await digest(authorization.slice('Bearer '.length));
  if (await derivedKey(env, hash)) return;
  let digests = await heldDigests(env, fresh ? 0 : KEYS_CACHE_MS);
  if (digests !== null && !digests.has(hash) && !fresh) digests = await heldDigests(env, KEYS_RECHECK_MS);
  if (digests === null || digests.has(hash)) return;
  refused += 1;
  throw failure(Code.UNAUTHENTICATED, 'UNAUTHORIZED');
}
