/**
 * contracts/ops-v1 for ui (proto/ops/v1/ops.proto): the status its `Ops` entrypoint (ops.ts) answers, written by
 * the wire codec (`toWire`), which checks the contract's rules before a byte leaves. It reports the app's own
 * configuration: whether an owner request can be verified. Kept free of `cloudflare:workers` so Node tests import it.
 *
 * Signals (critical: each one stops every owner page): access_not_configured. Each code is in app.toml's
 * app_only_signals. No counters, no guard, no mode besides maintenance (always false), and no backup: the app holds no
 * data yet.
 */
import { create } from '@ziyixi/proto/protobuf';
import { GuardLevel, Health, OpsStatusSchema, Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { toWire } from '@ziyixi/proto/wire-json';

export interface AppFacts {
  /** Owner requests can be verified: the Access issuer, audience and owner are complete and no dev bypass refuses. */
  readonly access: boolean;
  /** `https://<PUBLIC_HOST>/`, or null when PUBLIC_HOST is not a plain host name. */
  readonly uiUrl: string | null;
}

/** The owner page's URL from PUBLIC_HOST, or null unless it is a bare lowercase host name with a dot (no port, path,
 * user or upper case: the URL parser would change or add to such a value). */
export function appUrl(host: string | undefined): string | null {
  if (!host) return null;
  try {
    const url = new URL(`https://${host}/`);
    return url.host === host && url.port === '' && url.hostname.includes('.') ? url.href : null;
  } catch {
    return null;
  }
}

/** What this status never changes: no mode besides maintenance, the normal guard, no counters, no capabilities. */
const STEADY = { modes: { maintenance: false }, guard: { level: GuardLevel.NORMAL }, counters: {}, capabilities: [] };

export function appStatus(facts: AppFacts, now: number): wire.OpsStatus {
  const signals = facts.access ? [] : [{ code: 'access_not_configured', severity: Severity.CRITICAL }];
  return toWire(
    OpsStatusSchema,
    create(OpsStatusSchema, {
      ...STEADY,
      version: 'ops-v1',
      app: 'ui',
      generatedAt: new Date(now).toISOString(),
      health: signals.length > 0 ? Health.DEGRADED : Health.OK,
      signals,
      ...(facts.uiUrl ? { uiUrl: facts.uiUrl } : {}),
    }),
  );
}
