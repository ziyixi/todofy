// Cloudflare's bound of one Worker variable, secrets included: 5 KB, in UTF-8 bytes. Home's secrets-file writers
// (deploy-vars.mjs, private-catalog.mjs, ops-policy.mjs) refuse any value over it, so a release fails before wrangler
// uploads the file, not at the upload. The ops policy's parts stay below it (worker/src/ops-policy.ts).
export const WORKER_SECRET_MAX_BYTES = 5 * 1024;

/** Whether `value` is a nonempty string without NUL that one Worker secret can hold. */
export function fitsWorkerSecret(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !value.includes('\0') &&
    new TextEncoder().encode(value).byteLength <= WORKER_SECRET_MAX_BYTES
  );
}
