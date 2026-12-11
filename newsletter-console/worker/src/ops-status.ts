/**
 * contracts/ops-v1 for the Newsletter console (proto/ops/v1/ops.proto): the status its `Ops` entrypoint (ops.ts)
 * answers, written by the wire codec (`toWire`), which checks the contract's rules before a byte leaves. It reports the
 * console's own availability only: whether an owner request can be verified, whether reads have a Newsletter origin
 * to go to, and whether the page is served on PUBLIC_HOST. Newsletter itself (the engine, its runs and its Notion
 * backup) is Fleet's to report: the console cannot read it without the owner's own login, and never tries. Kept free
 * of `cloudflare:workers` so Node tests import it.
 *
 * Signals (all critical: each one stops every owner page): access_not_configured, upstream_not_configured,
 * ui_unavailable. No counters, no guard, no mode besides maintenance (always false), no capabilities, and no backup:
 * the console holds no data.
 */
import { create } from '@ziyixi/proto/protobuf';
import { GuardLevel, Health, OpsStatusSchema, Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { toWire } from '@ziyixi/proto/wire-json';

export interface ConsoleFacts {
  /** Owner requests can be verified: the Access issuer, audience and owner are complete and no dev bypass refuses. */
  readonly access: boolean;
  /** NEWSLETTER_ORIGIN is the exact https origin reads are forwarded to. */
  readonly upstream: boolean;
  /** PUBLIC_HOST is a plain host name (http.ts answers 404 to every other host) and the static assets answered the
   * page with 200 text/html. */
  readonly ui: boolean;
  /** `https://<PUBLIC_HOST>/`, or null when PUBLIC_HOST is not a plain host name. */
  readonly uiUrl: string | null;
}

const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** The owner UI's URL from PUBLIC_HOST, or null when it is not a plain lowercase host name. */
export function consoleUrl(host: string | undefined): string | null {
  return typeof host === 'string' && HOST.test(host) ? `https://${host}/` : null;
}

export function consoleStatus(facts: ConsoleFacts, now: number): wire.OpsStatus {
  // Codes in order: every signal is critical, so they sort by code alone.
  const signals = [
    ...(facts.access ? [] : ['access_not_configured']),
    ...(facts.ui ? [] : ['ui_unavailable']),
    ...(facts.upstream ? [] : ['upstream_not_configured']),
  ].map((code) => ({ code, severity: Severity.CRITICAL }));
  return toWire(
    OpsStatusSchema,
    create(OpsStatusSchema, {
      version: 'ops-v1',
      app: 'newsletter-console',
      generatedAt: new Date(now).toISOString(),
      health: signals.length > 0 ? Health.DEGRADED : Health.OK,
      modes: { maintenance: false },
      guard: { level: GuardLevel.NORMAL },
      signals,
      counters: {},
      capabilities: [],
      ...(facts.uiUrl ? { uiUrl: facts.uiUrl } : {}),
    }),
  );
}
