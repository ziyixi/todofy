/**
 * Lookups over the public registry (GetRegistry, `GET /api/v1/registry`). The UI never hard-codes an entry, a
 * Worker or a flow: names, order, groups and links all come from the registry the Worker serves.
 */
import type {
  Domain,
  Flow as FlowDef,
  GuardView,
  OpsView,
  RegistryEntry,
  Registry,
  StorageKind,
  Stage as StageDef,
  Target,
} from '../../../worker/src/api-types.ts';
import { routeHash } from '../router';
import { PLATFORM_SOURCES } from './labels';
import { httpsUrl } from './url';

export type Reg = Registry;

export function entryOf(reg: Reg, id: string | null | undefined): RegistryEntry | undefined {
  return id ? reg.entries.find((entry) => entry.id === id) : undefined;
}

/** Display name of an entry id or a platform source (dashboard, cloudflare); unknown ids stay raw. */
export function nameOf(reg: Reg, id: string): string {
  return entryOf(reg, id)?.name ?? (Object.hasOwn(PLATFORM_SOURCES, id) ? (PLATFORM_SOURCES[id] as string) : id);
}

/** The owner's groups in order; none from a Home older than them. */
export function domainsOf(reg: Reg): readonly Domain[] {
  return reg.domains ?? [];
}

/** The group a source counts to: its entry's, the platform for Home's own and the account's; none for an unknown one. */
export function domainOf(reg: Reg, source: string | null): Domain | undefined {
  const own = source !== null && Object.hasOwn(PLATFORM_SOURCES, source) ? 'platform' : entryOf(reg, source)?.domain;
  return domainsOf(reg).find((domain) => domain.id === own);
}

/** `items` in the groups' order, each group's in the order given. */
export function byDomain<T>(reg: Reg, items: readonly T[], sourceOf: (item: T) => string): T[] {
  const domains = domainsOf(reg);
  const place = (item: T): number => {
    const domain = domainOf(reg, sourceOf(item));
    return domain === undefined ? domains.length : domains.indexOf(domain);
  };
  return items.toSorted((a, b) => place(a) - place(b));
}

export function flowOf(reg: Reg, id: string | null | undefined): FlowDef | undefined {
  return id ? reg.flows.find((flow) => flow.id === id) : undefined;
}

export function stageOf(flow: FlowDef | undefined, id: string | null | undefined): StageDef | undefined {
  return id ? flow?.stages.find((stage) => stage.id === id) : undefined;
}

export function resourceOf(reg: Reg, id: string | null | undefined) {
  return id ? reg.resources.find((resource) => resource.id === id) : undefined;
}

/**
 * How an unregistered resource is shown after 未登记: an opaque D1/DO ID by its first 8 characters, an
 * R2 bucket by its (non-secret) name in full, so buckets sharing a prefix stay distinguishable.
 */
export function unregisteredId(kind: StorageKind, id: string): string {
  return kind === 'r2' ? id : id.slice(0, 8);
}

/** The one wording of an unregistered resource, in the resource table and the quota breakdowns alike. */
export function unregisteredLabel(kind: StorageKind, id: string): string {
  return `未登记 · ${unregisteredId(kind, id)}`;
}

/** Usage measured without its resource dimension (R2 operations without a bucket, like the table). */
export function unclassifiedLabel(kind: StorageKind): string {
  return kind === 'r2' ? '未归类操作' : '未归类';
}

export function workerOf(reg: Reg, script: string) {
  return reg.workers.find((worker) => worker.script === script);
}

/** The scripts a stage runs on: its `workers`, or every Worker of its entry. */
export function stageScripts(reg: Reg, stage: StageDef): readonly string[] {
  if (stage.entry === null) return [];
  return stage.workers ?? entryOf(reg, stage.entry)?.scripts ?? [];
}

/** Groups sorted by order; `hidden` launcher entries have no tile. */
export function sortedByOrder<T extends { readonly order: number }>(items: readonly T[]): T[] {
  return items.toSorted((a, b) => a.order - b.order);
}

/** Flows an entry takes part in, business-group order. */
export function flowsOfEntry(reg: Reg, entry: string): FlowDef[] {
  const groupOrder = (flow: FlowDef) => reg.flow_groups.find((group) => group.id === flow.group)?.order ?? 99;
  return reg.flows
    .toSorted((a, b) => groupOrder(a) - groupOrder(b) || a.order - b.order)
    .filter((flow) => flow.stages.some((stage) => stage.entry === entry));
}

/**
 * The hash an attention item links to: a flow's stage, a Worker's usage row, or the page of the app it is about; the tab
 * otherwise. An `ops` target without an entry is
 * Home's own item (its backup, its ticks, the guard): Home's page, which lists it under 信号.
 */
export function targetHash(reg: Reg, target: Target): string {
  switch (target.view) {
    case 'flows':
      if (!target.flow) return routeHash({ view: 'flows' });
      return routeHash(
        target.stage ? { view: 'flows', flow: target.flow, stage: target.stage } : { view: 'flows', flow: target.flow },
      );
    case 'cloudflare':
      return routeHash(target.script ? { view: 'usage', script: target.script } : { view: 'usage' });
    case 'ops': {
      const app = target.entry ?? selfEntry(reg)?.id;
      return routeHash(app ? { view: 'apps', app } : { view: 'apps' });
    }
    case 'home':
      return routeHash(target.entry ? { view: 'apps', app: target.entry } : { view: 'home' });
  }
}

/** An app's page. */
export function appHash(entry: string): string {
  return routeHash({ view: 'apps', app: entry });
}

/** Home's own entry (status `self`), whose page holds what the source `dashboard` reports. */
function selfEntry(reg: Reg): RegistryEntry | undefined {
  return reg.entries.find((entry) => entry.status_type === 'self');
}

/**
 * Where an item's or a change's source leads: Home's own (`dashboard`) to Home's page, the account's (`cloudflare`) to
 * 用量, an entry to its page; null for anything else (it has no page).
 */
export function sourceHash(reg: Reg, source: string): string | null {
  if (source === 'cloudflare') return routeHash({ view: 'usage' });
  const entry = source === 'dashboard' ? selfEntry(reg) : entryOf(reg, source);
  return entry === undefined ? null : appHash(entry.id);
}

/** "邮件 → 任务 › Todofy 摘要", "Mail Hero", "Worker todofy" or the source's name. */
export function targetLabel(reg: Reg, target: Target, source: string): string {
  const flow = flowOf(reg, target.flow);
  if (flow) {
    const stage = stageOf(flow, target.stage);
    return stage ? `${flow.name} › ${stage.name}` : flow.name;
  }
  if (target.entry) return nameOf(reg, target.entry);
  if (target.script) return `Worker ${target.script}`;
  return nameOf(reg, source);
}

/**
 * Background services without pages of their own, read in another app's console: every Codex request is recorded by
 * the Model Router, and the Newsletter engine's runs, issues and their copies in the notes are read in the Newsletter
 * console (from the engine's own SQLite record).
 */
const READ_IN: Readonly<Record<string, { readonly app: string; readonly what: string }>> = {
  'codex-gateway': { app: 'model-router', what: '在模型路由查看用量' },
  newsletter: { app: 'newsletter-console', what: '在每日简报查看运行与期刊' },
};

/** The console an entry without a URL is read in (READ_IN), when the registry links that console. */
export function readIn(reg: Reg, entry: RegistryEntry | undefined): { url: string; name: string; what: string } | null {
  const target = entry && entry.url === null && Object.hasOwn(READ_IN, entry.id) ? READ_IN[entry.id] : undefined;
  const app = entryOf(reg, target?.app);
  const url = httpsUrl(app?.url);
  return target && app && url ? { url, name: app.name, what: target.what } : null;
}

/**
 * Whether Home reads the entry's own status: an ops_v1 entry's, or one whose public probe answers an OpsStatus (the ops
 * view then has its card).
 */
export function readsStatus(entry: RegistryEntry, ops: OpsView | undefined): boolean {
  return entry.status_type === 'ops_v1' || (ops?.apps.some((card) => card.entry === entry.id) ?? false);
}

/**
 * The entries with a page on 应用, by the owner's groups, inside one by launcher group and order: every entry but the
 * hidden ones, of which only Home itself (`self`) has a page (the others declare that nothing is monitored).
 */
export function appGroups(reg: Reg): { domain: Domain; entries: RegistryEntry[] }[] {
  const entries = sortedByOrder(reg.entry_groups).flatMap((group) =>
    sortedByOrder(
      reg.entries.filter(
        (entry) => entry.group === group.id && (group.id !== 'hidden' || entry.status_type === 'self'),
      ),
    ),
  );
  return domainsOf(reg)
    .map((domain) => ({ domain, entries: entries.filter((entry) => entry.domain === domain.id) }))
    .filter((group) => group.entries.length > 0);
}

/** The guarded entries in registry order (the keys of guard.apps), then any the registry lacks. */
export function guardedEntries(reg: Reg, guard: GuardView): string[] {
  const ids = Object.keys(guard.apps);
  const known = sortedByOrder(reg.entries.filter((entry) => ids.includes(entry.id))).map((entry) => entry.id);
  return [...known, ...ids.filter((id) => !known.includes(id))];
}
