/** The registry's public view: what GetRegistry answers (proto/dashboard/ui/v1/registry.proto). */
import type {
  Domain,
  EntryGroup,
  FlowGroup,
  Registry,
  RegistryEntry,
  RegistrySignalCard,
  Stage,
  TileMetricDef,
} from './api-types.ts';
import type { RegistryDef } from './registry-types.ts';
import { flowsOfScript, REGISTRY } from './registry.ts';
import type { SignalCard } from './signal-cards.ts';

function hostOf(url: string | null): string | null {
  return url === null ? null : new URL(url).hostname;
}

/** The resource name of the registry singleton (dashboard.ui.v1.Registry). */
export const REGISTRY_NAME = 'registry';

/**
 * Every object below is written field by field in the IDL's field order (proto/dashboard/ui/v1/registry.proto), not
 * spread from the definitions, so the serialized body is what the wire profile writes whatever order a definition's
 * keys were typed in (test/wire-conformance.test.ts); a key a stage leaves out stays out.
 */
function tileMetricView(metric: TileMetricDef | null): TileMetricDef | null {
  if (metric === null) return null;
  return metric.kind === 'counter' ? { kind: metric.kind, name: metric.name } : { kind: metric.kind };
}

function stageView(stage: Stage): Stage {
  return {
    id: stage.id,
    name: stage.name,
    entry: stage.entry,
    ...(stage.workers === undefined ? {} : { workers: stage.workers }),
    signals: stage.signals,
    ...(stage.hold_signals === undefined ? {} : { hold_signals: stage.hold_signals }),
    ...(stage.counters === undefined ? {} : { counters: stage.counters }),
    ...(stage.analytics === undefined ? {} : { analytics: stage.analytics }),
    ...(stage.note === undefined ? {} : { note: stage.note }),
  };
}

/** What a page shows of a card; the rest is for Home and the repair run. */
function signalView(card: SignalCard): RegistrySignalCard {
  return {
    source: card.source,
    code: card.code,
    name: card.name,
    loss: card.loss,
    ...(card.loss_text !== undefined && { loss_text: card.loss_text }),
    repair: card.repair,
    ...(card.owner_step !== undefined && { owner_step: card.owner_step }),
  };
}

/** The body of GetRegistry; no binding names or probe URLs. */
export function registryView(build: string, registry: RegistryDef = REGISTRY): Registry {
  return {
    name: REGISTRY_NAME,
    build,
    entry_groups: registry.entry_groups.map(({ id, name, order }): EntryGroup => ({ id, name, order })),
    flow_groups: registry.flow_groups.map(({ id, name, order }): FlowGroup => ({ id, name, order })),
    entries: registry.entries.map((entry): RegistryEntry => ({
      id: entry.id,
      name: entry.name,
      description: entry.description,
      group: entry.group,
      icon: entry.icon,
      accent: entry.accent,
      url: entry.url,
      access: entry.access,
      tile_metric: tileMetricView(entry.tile_metric),
      app_only_signals: [
        ...(entry.app_only_signals ?? []),
        ...registry.signals.flatMap((card) =>
          card.source === entry.id && card.stage === undefined ? [card.code] : [],
        ),
      ],
      order: entry.order,
      status_type: entry.status.type,
      host: hostOf(entry.url),
      scripts: registry.workers.filter((worker) => worker.entry === entry.id).map((worker) => worker.script),
      domain: entry.domain,
    })),
    workers: registry.workers.map(({ script, entry, role }) => ({
      script,
      entry,
      role,
      flows: flowsOfScript(script, registry),
    })),
    resources: registry.resources.map(({ id, kind, name, entry, script }) =>
      script === undefined ? { id, kind, name, entry } : { id, kind, name, entry, script },
    ),
    flows: registry.flows.map((flow) => ({
      id: flow.id,
      name: flow.name,
      group: flow.group,
      description: flow.description,
      order: flow.order,
      stages: flow.stages.map(stageView),
      canary:
        flow.canary === null
          ? null
          : {
              id: flow.canary.id,
              runner: flow.canary.runner,
              stage_map: { delivery: flow.canary.stage_map.delivery, consumer: flow.canary.stage_map.consumer },
              fresh_hours: flow.canary.fresh_hours,
              scope_note: flow.canary.scope_note,
            },
    })),
    domains: registry.domains.map(({ id, name }): Domain => ({ id, name })),
    signals: registry.signals.map(signalView),
  };
}

const serialized = new WeakMap<RegistryDef, Map<string, string>>();

/** registryView serialized once per build per isolate (the handler only passes the string through). */
export function registryBody(build: string, registry: RegistryDef = REGISTRY): string {
  let builds = serialized.get(registry);
  if (builds === undefined) {
    builds = new Map();
    serialized.set(registry, builds);
  }
  let body = builds.get(build);
  if (body === undefined) {
    body = JSON.stringify(registryView(build, registry));
    builds.set(build, body);
  }
  return body;
}
