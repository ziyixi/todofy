/**
 * ops-v1's rules for the dashboard's tests, from the IDL (proto/ops/v1/ops.proto) and the wire codec: a value's errors
 * as a producer of the contract writes it (a strict read: nothing unknown, every rule), and each app's entrypoint
 * methods (the generated services it implements). Shared by the unit tests and the workerd harness (whose stub apps
 * expose exactly those methods).
 */
import type { DescMessage } from '@ziyixi/proto/protobuf';
import { SettingsService } from '@ziyixi/proto/common/settings/v1/settings_pb';
import { WebsiteSyncService } from '@ziyixi/proto/website/sync/v1/sync_pb';
import * as catalog from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import * as ops from '@ziyixi/proto/ops/v1/ops_pb';
import { fromWire, fromWireArguments, WireJsonError } from '@ziyixi/proto/wire-json';
import type { OpsApp } from '../src/api-types.ts';

/** The contract's messages by name (the names of contracts/ops-v1/fixtures/). */
const MESSAGES = {
  OpsStatus: ops.OpsStatusSchema,
  GuardState: ops.GuardStateSchema,
  SetGuardInput: ops.SetGuardInputSchema,
  StartCanaryInput: ops.StartCanaryInputSchema,
  StartCanaryResult: ops.StartCanaryResultSchema,
  CanaryDelivery: ops.CanaryDeliverySchema,
  CanaryResult: ops.CanaryResultSchema,
  OpsReportItem: ops.OpsReportItemSchema,
  OpsReportReceipt: ops.OpsReportReceiptSchema,
  // ops.catalog.v1, on the same Ops entrypoint.
  RunOpInput: catalog.RunOpInputSchema,
  OpRun: catalog.OpRunSchema,
} satisfies Record<string, DescMessage>;

/** A message of ops-v1 (or ops.catalog.v1) by name, the event ID a canary lookup takes, or the run ID getOpRun takes. */
export type ContractName = keyof typeof MESSAGES | 'EventId' | 'OpRunId';

/** What the contract refuses in `value` as a `name`: empty when it is valid. */
export function contractErrors(name: ContractName, value: unknown): string[] {
  try {
    if (name === 'EventId') fromWireArguments(ops.CanaryProducerService.method.canaryDelivery, [value]);
    else if (name === 'OpRunId') fromWireArguments(catalog.OpCatalogService.method.getOpRun, [value]);
    else fromWire(MESSAGES[name], value, { strict: true });
    return [];
  } catch (error) {
    if (error instanceof WireJsonError) return [error.message];
    throw error;
  }
}

/**
 * The generated services each app's Ops entrypoint implements. An app not listed implements OpsService alone, as the
 * one tools/new_app.py makes does.
 */
const SERVICES: { readonly [App in OpsApp]?: readonly { readonly method: object }[] } = {
  'mail-hero': [ops.OpsService, ops.CanaryProducerService, catalog.OpCatalogService],
  todofy: [ops.OpsService, ops.CanaryConsumerService, catalog.OpCatalogService],
  watch: [ops.OpsService, catalog.OpCatalogService],
  fleet: [ops.OpsService],
  newsletter: [ops.OpsService],
  'codex-gateway': [ops.OpsService],
  'notion-publish': [ops.OpsService, WebsiteSyncService],
  mailsort: [ops.OpsService, catalog.OpCatalogService],
  recall: [ops.OpsService, catalog.OpCatalogService],
  tasks: [ops.OpsService, catalog.OpCatalogService],
  'personal-mcp': [ops.OpsService, catalog.OpCatalogService],
  'model-router': [ops.OpsService, catalog.OpCatalogService, SettingsService],
  links: [ops.OpsService, catalog.OpCatalogService],
  storage: [ops.OpsService, catalog.OpCatalogService],
  'newsletter-console': [ops.OpsService],
};

/** The methods of `app`'s Ops entrypoint, sorted: the dashboard calls only these, the stubs expose exactly these. */
export function declaredMethods(app: OpsApp): string[] {
  return (SERVICES[app] ?? [ops.OpsService]).flatMap((service) => Object.keys(service.method)).sort();
}
