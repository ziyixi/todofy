import { checkWorkerBundle, isMain } from '../../tools/bundle-size/bundle-size.mjs';

// A ratchet: about 1.2 times the measured gzip bundle. Raise it only in the commit that needs it, saying why there.
export const BUDGET_GZIP_BYTES = 57 * 1024;

if (isMain(import.meta.url)) {
  process.exitCode = checkWorkerBundle('ui', process.argv[2], BUDGET_GZIP_BYTES);
}
