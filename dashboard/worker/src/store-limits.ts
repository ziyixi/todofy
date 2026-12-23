/**
 * The size each app's D1 database or R2 bucket may reach, as its app.toml declares it (`[[platform.data]]` `max_gb`,
 * docs/service-catalog.md "Data stores"), against the sizes the usage read measured. A store over its limit raises the
 * item of its kind (`d1_store_over_limit`, `r2_store_over_limit`; digest.ts). The analytics have one total for every
 * Durable Object, so a class has no measured size here: the total's own row and the class's app watch it.
 */
import { REGISTRY } from './registry.ts';
import type { RegistryDef } from './registry-types.ts';
import type { ResourceUsage } from './usage.ts';

/** GB by `d1:<registry id>` and `r2:<bucket>`: the public apps' declarations. */
export const STORE_LIMITS_GB: Readonly<Record<string, number>> = {
  // BEGIN service-catalog store-limits
  'd1:home-db': 0.1,
  'd1:links-db': 0.1,
  'd1:mail-hero-db': 1,
  'd1:model-router-db': 1,
  'd1:tasks-db': 1,
  'd1:todofy-db': 1,
  'r2:api-backups': 0.1,
  'r2:books-backups': 20,
  'r2:books-files': 10,
  'r2:flows-backups': 0.5,
  'r2:home-backups': 0.2,
  'r2:links-backups': 0.1,
  'r2:mail-hero-backups': 2,
  'r2:mail-hero-store': 1,
  'r2:mailsort-backups': 0.5,
  'r2:memory-backups': 0.1,
  'r2:model-router-backups': 0.5,
  'r2:model-router-request-bodies': 0.5,
  'r2:money-backups': 0.3,
  'r2:personal-mcp-backups': 0.2,
  'r2:piano-backups': 20,
  'r2:recall-store': 1.5,
  'r2:storage-backups': 1.5,
  'r2:tasks-backups': 0.2,
  'r2:todofy-backups': 1,
  'r2:traces-backups': 5,
  'r2:watch-backups': 0.3,
  'r2:watch-evidence': 0.5,
  // END service-catalog store-limits
};

export interface StoreOverLimit {
  readonly kind: 'd1' | 'r2';
  /** The registry's id of the store. */
  readonly id: string;
  readonly used_bytes: number;
  readonly limit_bytes: number;
}

/** The stores over their declared size, the furthest over first. A store without a size or a limit is never one. */
export function storesOverLimit(
  usage: Pick<ResourceUsage, 'd1' | 'r2'> | undefined,
  registry: RegistryDef = REGISTRY,
  limits: Readonly<Record<string, number>> = STORE_LIMITS_GB,
): readonly StoreOverLimit[] {
  const over = registry.resources.flatMap((resource): StoreOverLimit[] => {
    if (resource.kind === 'do' || resource.match === null) return [];
    const { id, kind, match } = resource;
    const limit = limits[kind === 'd1' ? `d1:${id}` : `r2:${match}`];
    const used = usage?.[kind].find((row) => row.id === match)?.size_bytes ?? null;
    if (limit === undefined || used === null || used <= limit * 1e9) return [];
    return [{ kind, id, used_bytes: used, limit_bytes: limit * 1e9 }];
  });
  return over.sort((a, b) => b.used_bytes / b.limit_bytes - a.used_bytes / a.limit_bytes);
}
