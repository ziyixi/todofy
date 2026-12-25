/**
 * The deployment's fixed machine clients (vps-backup.ts, code-backup.ts): their usage is counted under an id no row of
 * `clients` has, so whoever reads the counters takes the namespace from here.
 */
import { CODE_CLIENT_ID, CODE_NAMESPACE } from './code-backup.ts';
import { VPS_CLIENT_ID, VPS_NAMESPACE } from './vps-backup.ts';

/** Each fixed client's id and its one namespace. */
export const FIXED_NAMESPACES: ReadonlyMap<string, string> = new Map([
  [VPS_CLIENT_ID, VPS_NAMESPACE],
  [CODE_CLIENT_ID, CODE_NAMESPACE],
]);
