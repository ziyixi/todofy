#!/usr/bin/env node
// Home validates the catalogue generated from its selected private source before deployment and adds it to the
// secrets map as the ordered parts PRIVATE_CATALOG and PRIVATE_CATALOG_01 to PRIVATE_CATALOG_07 (Cloudflare caps each
// variable at 5 KB), every one of them so that no older part survives the deploy. The file replaces any older value in
// the secrets map; a registration the map carried is checked and cut the same way. The optional environment input
// remains available to standalone callers. Bazel bundles this script with Home's parser into the checked release
// archive.
//
//   node ../.compiled/tools/private-catalog.mjs "$RUNNER_TEMP/home-secrets.json" "$RUNNER_TEMP/private-catalog.json"
//
// Diagnostics are the fixed PRIVATE_CATALOG_INVALID, or PRIVATE_CATALOG_TOO_LARGE for a registration over Home's bound
// (nothing is cut to fit); no supplied value or secret is ever printed.
import { readFileSync, writeFileSync } from 'node:fs';
import home from '../../tools/cloud-config/secrets/home.json' with { type: 'json' };
import {
  joinPrivateCatalog,
  parsePrivateCatalog,
  PRIVATE_CATALOG_CHUNK_NAMES,
  PRIVATE_CATALOG_ERROR,
  PRIVATE_CATALOG_TOO_LARGE,
  splitPrivateCatalog,
} from '../worker/src/private-catalog.ts';
import { fitsWorkerSecret, WORKER_SECRET_MAX_BYTES } from './worker-secret-size.mjs';

/** Home's materialized secrets with the registration added, or null when there is none to add. */
function attach(secrets, raw) {
  if (raw === undefined || raw === '') {
    // A registration the map carried (a part may fill a whole Worker secret there), deployed in the same parts.
    const carried =
      secrets !== null && typeof secrets === 'object' && !Array.isArray(secrets)
        ? joinPrivateCatalog(secrets, WORKER_SECRET_MAX_BYTES)
        : undefined;
    if (carried === undefined) return null;
    raw = carried;
  }
  parsePrivateCatalog(raw);
  // Only the file deploy-vars.mjs wrote for Home: its declared names, each a value one Worker secret holds.
  const { required, optional } = home;
  const valid =
    secrets !== null &&
    typeof secrets === 'object' &&
    !Array.isArray(secrets) &&
    required.every((name) => Object.hasOwn(secrets, name)) &&
    Object.entries(secrets).every(
      ([name, value]) => (required.includes(name) || optional.includes(name)) && fitsWorkerSecret(value),
    );
  if (!valid) throw new Error(PRIVATE_CATALOG_ERROR);
  const parts = splitPrivateCatalog(raw);
  if (!Object.values(parts).every(fitsWorkerSecret)) throw new Error(PRIVATE_CATALOG_ERROR);
  const others = Object.fromEntries(
    Object.entries(secrets).filter(([name]) => !PRIVATE_CATALOG_CHUNK_NAMES.includes(name)),
  );
  return { ...others, ...parts };
}

const [path, catalogPath, ...extra] = process.argv.slice(2);
if (!path || extra.length) {
  console.error('Usage: private-catalog.mjs <secrets file> [catalogue file]');
  process.exit(2);
}
try {
  const raw = catalogPath === undefined ? process.env.PRIVATE_CATALOG : readFileSync(catalogPath, 'utf8');
  if (catalogPath !== undefined && !raw) throw new Error(PRIVATE_CATALOG_ERROR);
  const secrets = attach(JSON.parse(readFileSync(path, 'utf8')), raw);
  if (secrets) {
    // Rewriting the owner-only file in place keeps its mode.
    writeFileSync(path, JSON.stringify(secrets, null, 2) + '\n');
    console.log('Private registration added to the Worker secrets file (values not printed).');
  }
} catch (error) {
  console.error(error.message === PRIVATE_CATALOG_TOO_LARGE ? PRIVATE_CATALOG_TOO_LARGE : PRIVATE_CATALOG_ERROR);
  process.exitCode = 1;
}
