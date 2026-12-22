/**
 * Home's own warning while the private registration (private-catalog.ts) still fits but nears its bound. Over the bound
 * the release that carries it is refused with PRIVATE_CATALOG_TOO_LARGE, so Home would stay on its last release.
 */
import type { InboxCondition } from './items/project.ts';
import { PRIVATE_CATALOG_MAX_BYTES } from './private-catalog.ts';

export const CATALOG_NEAR_LIMIT_CODE = 'private_catalog_near_limit';
/** From here on: what is left still holds several more apps' rows, so there is time to move a list out of it. */
export const CATALOG_NEAR_LIMIT_PCT = 75;

/** The warning for a registration of `bytes`, none below CATALOG_NEAR_LIMIT_PCT. */
export function catalogSizeConditions(bytes: number): InboxCondition[] {
  const used = Math.floor((bytes * 100) / PRIVATE_CATALOG_MAX_BYTES);
  if (used < CATALOG_NEAR_LIMIT_PCT) return [];
  return [{ source: 'dashboard', code: CATALOG_NEAR_LIMIT_CODE, severity: 'warning', metrics: { percent: used } }];
}
