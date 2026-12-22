/** Optional private registration. Values stay in Home's secret and the authenticated owner API. */
import { RegistrySchema } from '@ziyixi/proto/dashboard/ui/v1/registry_pb';
import { fromWire } from '@ziyixi/proto/wire-json';
import { CAPABILITY_REPORTS, REPORTED_CAPABILITIES, type CapabilityReport } from './capability-report.ts';
import { DESIRED, type DesiredState } from './drift.ts';
import { isScopePath } from './items/schema.ts';
import { validateRegistry } from './registry-check.ts';
import { registryView } from './registry-view.ts';
import { OWNER_ZONE, REGISTRY } from './registry.ts';
import type { RegistryDef } from './registry-types.ts';
import type { DeclaredJob } from './job-overview.ts';
import { arePrivateJobs } from './private-jobs.ts';
import { DECLARED_JOBS } from './registry-jobs.ts';
import { shellRows, type ShellRow } from './shell-rows.ts';
import { PUBLIC_MAP, isMapPart, joinMap, type SystemMap } from './system-map.ts';

export const PRIVATE_CATALOG_ERROR = 'PRIVATE_CATALOG_INVALID';
/** One part's bound, in UTF-8 bytes: below Cloudflare's 5 KB per variable however its KB is counted (as the ops policy's). */
export const PRIVATE_CATALOG_CHUNK_BYTES = 4096;
/**
 * The secrets the registration is split into, in order (8 of the Worker's variables). The first keeps the name the
 * registration had while it was one secret.
 */
export const PRIVATE_CATALOG_CHUNK_NAMES = [
  'PRIVATE_CATALOG',
  'PRIVATE_CATALOG_01',
  'PRIVATE_CATALOG_02',
  'PRIVATE_CATALOG_03',
  'PRIVATE_CATALOG_04',
  'PRIVATE_CATALOG_05',
  'PRIVATE_CATALOG_06',
  'PRIVATE_CATALOG_07',
] as const;
export type PrivateCatalogChunkName = (typeof PRIVATE_CATALOG_CHUNK_NAMES)[number];
/** The registration's secrets as the Worker gets them. */
export type PrivateCatalogSecrets = { readonly [K in PrivateCatalogChunkName]?: string };
/** An unused part: one space, since a deploy cannot remove a secret it leaves out. */
export const PRIVATE_CATALOG_UNUSED = ' ';
/** The registration's bound, all its parts together. */
export const PRIVATE_CATALOG_MAX_BYTES = PRIVATE_CATALOG_CHUNK_BYTES * PRIVATE_CATALOG_CHUNK_NAMES.length;

/**
 * At most this many entries in a registration, each with at most one probe: Home's public registry keeps room for them in
 * every refresh and tick (test/registry.test.ts), so a public change never leaves a private catalogue over budget.
 */
export const PRIVATE_CATALOG_ENTRIES_MAX = 8;
/** At most this many capability reports in a registration (three capabilities for each of its entries). */
export const PRIVATE_CAPABILITY_REPORTS_MAX = 24;
/** At most this many private workflows tracked via salted digests. */
export const PRIVATE_WORKFLOWS_MAX = 16;

/** A private release sub-unit: its 16-hex HMAC id in public deploy-state and the catalogue entry it unblinds to. */
export interface PrivateReleaseUnit {
  readonly id: string;
  readonly entry: string;
}

/** A private repository workflow: its 16-hex HMAC id in public deploy-state, declared name and overdue bound. */
export interface PrivateWorkflowDef {
  readonly id: string;
  readonly name: string;
  readonly overdue_hours: number;
}

export interface PrivateCatalog {
  readonly registry: Pick<RegistryDef, 'entries' | 'workers' | 'resources'>;
  readonly desired: DesiredState;
  /**
   * The private apps' declared capabilities (their app.toml `[platform]`) and where their statuses report them, which
   * the parent's .github/scripts/private_catalog.py adds after the private revision writes the registration
   * (tools/service-catalog/completeness.py `private_capabilities`): each from one of the registration's own entries that
   * Home reads as an ops-v1 status (`body: 'ops_v1'`).
   */
  readonly capabilities?: readonly CapabilityReport[];
  /**
   * The private apps' places in the shared app switcher, each naming its page entry (shell-rows.ts), which the parent's
   * .github/scripts/private_catalog.py adds from their app.toml `[platform.switcher]`.
   */
  readonly switcher?: readonly { readonly entry: string; readonly order: number }[];
  /**
   * Each entry's app directory as the parent sees it (`private/<dir>`), which the parent's
   * .github/scripts/private_catalog.py adds (completeness.py `private_fix_roots`): the root of a code change's scope that
   * Home gives the ops round for an item of that entry (repo-layout.ts fixScopeOf).
   */
  readonly fix_roots?: readonly FixRoot[];
  /**
   * Each of those directories that a guarded path of the private ops policy touches without covering it, split around
   * them as repo-layout.ts splitTree splits a public one (the parent's tools/service-catalog/fix_splits.py): Home reads
   * no private tree, so the parent does it when it writes the catalogue. fixScopeOf checks each path against the policy
   * again when it serves one.
   */
  readonly fix_splits?: readonly FixSplit[];
  /**
   * The private apps' stops and links on the system map (system-map.ts), each reading one of the registration's or the
   * public entries, which the parent's .github/scripts/private_catalog.py adds.
   */
  readonly map?: SystemMap;
  /**
   * The app behind each private caller of the Model Router, naming its page entry, which the parent's
   * .github/scripts/private_catalog.py adds (tools/service-catalog/model_callers.py).
   */
  readonly callers?: readonly { readonly caller: string; readonly entry: string }[];
  /**
   * The private apps' scheduled jobs (their app.toml `[[jobs]]`), each naming its page entry, which the parent's
   * .github/scripts/private_catalog.py adds (tools/service-catalog/private_jobs.py).
   */
  readonly jobs?: readonly DeclaredJob[];
  /** Salted 16-hex release unit IDs mapped to catalogue entries for unblinding public deploy-state on 发布. */
  readonly release_units?: readonly PrivateReleaseUnit[];
  /** Salted 16-hex private workflow IDs mapped to declared names and overdue bounds. */
  readonly workflows?: readonly PrivateWorkflowDef[];
  /** Salted 64-hex endpoint digests keyed by canonical `https://<host>/healthz` URL for reconcile verification. */
  readonly endpoint_keys?: Readonly<Record<string, string>>;
}

/** A registration entry's app directory in the parent's tree. */
export interface FixRoot {
  readonly entry: string;
  readonly root: string;
}

/** A private app directory's split: its paths no guarded path touched when the parent wrote it, sorted. */
export interface FixSplit {
  readonly root: string;
  readonly paths: readonly string[];
  /** More paths exist than listed. */
  readonly truncated: boolean;
}

/** Paths per split (the agent's FixScope.paths max_items). */
export const PRIVATE_FIX_SPLIT_MAX = 256;

export interface HomeCatalog {
  readonly registry: RegistryDef;
  readonly desired: DesiredState;
  /** Every capability report Home watches: the public apps' (CAPABILITY_REPORTS), then the registration's. */
  readonly capabilities: readonly CapabilityReport[];
  /** The private apps' switcher rows (none without a registration), which ShellApps serves (shell-apps.ts). */
  readonly shellApps: readonly ShellRow[];
  /** Each private caller of the Model Router and its app's name (none without a registration), which ShellApps serves. */
  readonly callerNames: Readonly<Record<string, string>>;
  /** The registration entries' app directories (`private/<dir>`) by entry id; none without a registration. */
  readonly fixRoots: Readonly<Record<string, string>>;
  /** Those directories' splits by directory; none without a registration or for a directory not split. */
  readonly fixSplits: Readonly<Record<string, Omit<FixSplit, 'root'>>>;
  /** The system map: the public part, joined by the registration's. */
  readonly map: SystemMap;
  /** Every declared scheduled job: the public apps' (DECLARED_JOBS), then the registration's. */
  readonly jobs: readonly DeclaredJob[];
  /** Salted private release unit IDs to catalogue entry IDs for unblinding 发布; empty without a registration. */
  readonly releaseUnits: readonly PrivateReleaseUnit[];
  /** Salted private workflow IDs to declared workflow metadata; empty without a registration. */
  readonly privateWorkflows: readonly PrivateWorkflowDef[];
}

function requireCatalog(valid: boolean): asserts valid {
  if (!valid) throw new Error(PRIVATE_CATALOG_ERROR);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fields(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): asserts value is Record<string, unknown> {
  requireCatalog(
    record(value) &&
      required.every((key) => Object.hasOwn(value, key)) &&
      Object.keys(value).every((key) => required.includes(key) || optional.includes(key)),
  );
}

function strings(value: unknown, max: number): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= max &&
    value.every((item) => typeof item === 'string' && item.length <= 256) &&
    new Set(value).size === value.length
  );
}

function ownerHost(host: string): boolean {
  return (
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9-]+$/.test(host) &&
    (host === OWNER_ZONE || host.endsWith(`.${OWNER_ZONE}`))
  );
}

/**
 * A registration's entry: an app of its own with a public probe or only a link, never one of the public ids. Its
 * `domain` is its app's, which the parent's .github/scripts/private_catalog.py adds (completeness.py `private_domains`).
 */
function checkEntry(entry: unknown): void {
  fields(entry, [
    'id',
    'name',
    'description',
    'domain',
    'group',
    'icon',
    'accent',
    'url',
    'access',
    'status',
    'tile_metric',
    'app_only_signals',
    'order',
  ]);
  requireCatalog(typeof entry.id === 'string' && typeof entry.access === 'boolean' && Number.isInteger(entry.order));
  fields(entry.status, ['type'], ['enabled', 'url', 'expect', 'content_type', 'outside_access', 'error_rate', 'body']);
  const status = entry.status;
  requireCatalog(status.type === 'public_http' || status.type === 'link_only');
  if (status.type === 'link_only') requireCatalog(Object.keys(status).length === 1);
  else {
    requireCatalog(
      typeof status.enabled === 'boolean' && typeof status.url === 'string' && Array.isArray(status.expect),
    );
    requireCatalog(status.outside_access === undefined || status.outside_access === true);
    requireCatalog(status.error_rate === undefined || status.error_rate === true);
    requireCatalog(status.body === undefined || status.body === 'ops_v1');
  }
  requireCatalog(!REGISTRY.entries.some((publicEntry) => publicEntry.id === entry.id));
}

/** The capability reports: each of an entry of the registration, from one that answers an OpsStatus, once. */
function checkCapabilities(
  capabilities: unknown,
  entryIds: ReadonlySet<unknown>,
  reporters: ReadonlySet<unknown>,
): void {
  requireCatalog(Array.isArray(capabilities) && capabilities.length <= PRIVATE_CAPABILITY_REPORTS_MAX);
  const keys: string[] = [];
  for (const report of capabilities) {
    fields(report, ['source', 'capability', 'from', 'counter']);
    requireCatalog(
      entryIds.has(report.source) &&
        reporters.has(report.from) &&
        REPORTED_CAPABILITIES.includes(report.capability as CapabilityReport['capability']) &&
        (report.counter === null ||
          (typeof report.counter === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(report.counter))),
    );
    keys.push(`${String(report.source)}:${String(report.capability)}`);
  }
  requireCatalog(new Set(keys).size === keys.length);
}

/** A private app directory: under `private/`, a scope path a plan may name (items/schema.ts). */
const FIX_ROOT = /^private(?:\/[a-z0-9][a-z0-9_-]*)+$/;

/** The entries' app directories: each of an entry of the registration, once, under `private/`. */
function checkFixRoots(roots: unknown, entryIds: ReadonlySet<unknown>): void {
  requireCatalog(Array.isArray(roots) && roots.length <= PRIVATE_CATALOG_ENTRIES_MAX);
  for (const row of roots) {
    fields(row, ['entry', 'root']);
    requireCatalog(entryIds.has(row.entry) && typeof row.root === 'string' && FIX_ROOT.test(row.root));
  }
  requireCatalog(new Set(roots.map((row: Record<string, unknown>) => row.entry)).size === roots.length);
}

/** The directories' splits: each of a directory `fix_roots` names, once, with distinct paths under it. */
function checkFixSplits(splits: unknown, roots: ReadonlySet<unknown>): void {
  requireCatalog(Array.isArray(splits) && splits.length <= PRIVATE_CATALOG_ENTRIES_MAX);
  for (const row of splits) {
    fields(row, ['root', 'paths', 'truncated']);
    const { root, paths } = row;
    requireCatalog(
      roots.has(root) &&
        typeof row.truncated === 'boolean' &&
        Array.isArray(paths) &&
        paths.length <= PRIVATE_FIX_SPLIT_MAX &&
        paths.every((path) => isScopePath(path) && path.startsWith(`${String(root)}/`)) &&
        new Set(paths).size === paths.length,
    );
  }
  requireCatalog(new Set(splits.map((row: Record<string, unknown>) => row.root)).size === splits.length);
}

/** The Model Router's private callers: each once, of an entry of the registration. */
function checkCallers(callers: unknown, entryIds: ReadonlySet<unknown>): void {
  requireCatalog(Array.isArray(callers) && callers.length <= PRIVATE_CATALOG_ENTRIES_MAX);
  for (const row of callers) {
    fields(row, ['caller', 'entry']);
    requireCatalog(typeof row.caller === 'string' && CALLER.test(row.caller) && entryIds.has(row.entry));
  }
  requireCatalog(new Set(callers.map((row: Record<string, unknown>) => row.caller)).size === callers.length);
}

/** A 16-hex salted HMAC identifier carried in public deploy-state. */
const OPAQUE_ID = /^[0-9a-f]{16}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const WORKFLOW_NAME = /^[a-z][a-z0-9_]{0,63}$/;
/** A caller as a service binding's `props.app` names it to the Model Router. */
const CALLER = /^[a-z][a-z0-9-]{0,63}$/;

/** Salted private release units: each opaque id maps uniquely to one entry of the registration. */
function checkReleaseUnits(units: unknown, entryIds: ReadonlySet<unknown>): void {
  requireCatalog(Array.isArray(units) && units.length <= PRIVATE_CATALOG_ENTRIES_MAX);
  const ids: string[] = [];
  const entries: string[] = [];
  for (const row of units) {
    fields(row, ['id', 'entry']);
    requireCatalog(typeof row.id === 'string' && OPAQUE_ID.test(row.id) && entryIds.has(row.entry));
    ids.push(row.id);
    entries.push(String(row.entry));
  }
  requireCatalog(new Set(ids).size === ids.length && new Set(entries).size === entries.length);
}

/** Salted private workflows: distinct opaque ids and names, bounded overdue hours. */
function checkWorkflows(workflows: unknown): void {
  requireCatalog(Array.isArray(workflows) && workflows.length <= PRIVATE_WORKFLOWS_MAX);
  const ids: string[] = [];
  const names: string[] = [];
  for (const row of workflows) {
    fields(row, ['id', 'name', 'overdue_hours']);
    requireCatalog(
      typeof row.id === 'string' &&
        OPAQUE_ID.test(row.id) &&
        typeof row.name === 'string' &&
        WORKFLOW_NAME.test(row.name) &&
        typeof row.overdue_hours === 'number' &&
        Number.isInteger(row.overdue_hours) &&
        row.overdue_hours >= 0 &&
        row.overdue_hours <= 8760,
    );
    ids.push(row.id);
    names.push(row.name);
  }
  requireCatalog(new Set(ids).size === ids.length && new Set(names).size === names.length);
}

/** Salted 64-hex endpoint digests keyed by canonical owner `/healthz` URL. */
function checkEndpointKeys(keys: unknown): void {
  requireCatalog(record(keys));
  const entries = Object.entries(keys);
  requireCatalog(entries.length <= PRIVATE_CATALOG_ENTRIES_MAX);
  for (const [url, digest] of entries) {
    requireCatalog(
      /^https:\/\/[a-z0-9.-]+\/healthz$/.test(url) &&
        ownerHost(new URL(url).hostname) &&
        typeof digest === 'string' &&
        HEX64.test(digest),
    );
  }
}

/** The registration's Workers and resources: each of one of its entries, none of them a public one. */
function checkRows(workers: readonly unknown[], resources: readonly unknown[], entryIds: ReadonlySet<unknown>): void {
  for (const worker of workers) {
    fields(worker, ['script', 'entry', 'role']);
    requireCatalog(
      entryIds.has(worker.entry) && !REGISTRY.workers.some((publicWorker) => publicWorker.script === worker.script),
    );
  }
  for (const resource of resources) {
    fields(resource, ['id', 'kind', 'name', 'entry', 'match'], ['script']);
    requireCatalog(
      entryIds.has(resource.entry) && resource.match !== null && ['d1', 'do', 'r2'].includes(String(resource.kind)),
    );
    requireCatalog(
      !REGISTRY.resources.some(
        (publicResource) =>
          publicResource.id === resource.id ||
          (publicResource.kind === resource.kind && publicResource.match === resource.match),
      ),
    );
  }
}

/** A route on an owner host that no public Worker serves. */
function privateRoute(route: string, publicHosts: ReadonlySet<string>): boolean {
  const [host] = route.split('/');
  return host !== undefined && ownerHost(host) && !publicHosts.has(host) && /^[a-z0-9.-]+\/[a-z0-9._/*-]*$/.test(route);
}

/** A Worker's bindings: closed names, types and sources, each name once, every personal value among them. */
function checkBindings(bindings: unknown, personal: readonly string[]): void {
  requireCatalog(Array.isArray(bindings) && bindings.length <= 100);
  const names: string[] = [];
  for (const binding of bindings) {
    fields(binding, ['name', 'type', 'source'], ['optional']);
    requireCatalog(
      typeof binding.name === 'string' &&
        /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(binding.name) &&
        typeof binding.type === 'string' &&
        /^[a-z][a-z0-9_]{0,63}$/.test(binding.type) &&
        ['config', 'deploy', 'manual'].includes(String(binding.source)) &&
        (binding.optional === undefined || typeof binding.optional === 'boolean'),
    );
    names.push(binding.name);
  }
  requireCatalog(new Set(names).size === names.length && personal.every((name) => names.includes(name)));
}

/** A desired Worker: its config path, no workers.dev or preview URLs, its own owner hosts and routes, crons and bindings. */
function checkDesiredWorker(
  worker: unknown,
  publicHosts: ReadonlySet<string>,
): asserts worker is { readonly custom_domains: string[]; readonly routes: string[] } {
  fields(worker, [
    'config',
    'workers_dev',
    'preview_urls',
    'custom_domains',
    'routes',
    'crons',
    'bindings',
    'personal',
  ]);
  requireCatalog(
    typeof worker.config === 'string' &&
      /^[a-zA-Z0-9_./-]{1,256}$/.test(worker.config) &&
      !worker.config.startsWith('/') &&
      !worker.config.split('/').includes('..'),
  );
  requireCatalog(worker.workers_dev === false && worker.preview_urls === false);
  requireCatalog(
    strings(worker.custom_domains, 8) &&
      worker.custom_domains.every((host) => ownerHost(host) && !publicHosts.has(host)),
  );
  requireCatalog(strings(worker.routes, 8) && worker.routes.every((route) => privateRoute(route, publicHosts)));
  requireCatalog(strings(worker.crons, 10) && worker.crons.every((cron) => /^[0-9*,/ -]{9,128}$/.test(cron)));
  requireCatalog(strings(worker.personal, 100));
  checkBindings(worker.bindings, worker.personal);
}

/** The desired state: the owner's one zone, and a Worker for each of the registration's scripts, none a public one. */
function checkDesired(desired: unknown, scripts: readonly unknown[]): void {
  fields(desired, ['version', 'zones', 'workers']);
  requireCatalog(
    desired.version === DESIRED.version &&
      strings(desired.zones, 1) &&
      desired.zones.length === 1 &&
      desired.zones[0] === OWNER_ZONE &&
      record(desired.workers),
  );
  const workers = desired.workers;
  requireCatalog(
    Object.keys(workers).length === scripts.length &&
      Object.keys(workers).every((script) => scripts.includes(script) && !Object.hasOwn(DESIRED.workers, script)),
  );
  const publicHosts = new Set(Object.values(DESIRED.workers).flatMap((worker) => worker.custom_domains));
  const supplementalHosts: string[] = [];
  const supplementalRoutes: string[] = [];
  for (const worker of Object.values(workers)) {
    checkDesiredWorker(worker, publicHosts);
    supplementalHosts.push(...worker.custom_domains);
    supplementalRoutes.push(...worker.routes);
  }
  requireCatalog(
    new Set(supplementalHosts).size === supplementalHosts.length &&
      new Set(supplementalRoutes).size === supplementalRoutes.length,
  );
}

/** Validates the attachment before merging; diagnostics never contain supplied values. */
export function parsePrivateCatalog(raw: string): PrivateCatalog {
  try {
    requireCatalog(new TextEncoder().encode(raw).byteLength <= PRIVATE_CATALOG_MAX_BYTES);
    const value: unknown = JSON.parse(raw);
    fields(
      value,
      ['registry', 'desired'],
      [
        'capabilities',
        'switcher',
        'fix_roots',
        'fix_splits',
        'map',
        'callers',
        'jobs',
        'release_units',
        'workflows',
        'endpoint_keys',
      ],
    );
    fields(value.registry, ['entries', 'workers', 'resources']);
    const registration = value.registry;
    requireCatalog(
      Array.isArray(registration.entries) &&
        registration.entries.length <= PRIVATE_CATALOG_ENTRIES_MAX &&
        Array.isArray(registration.workers) &&
        registration.workers.length <= 8 &&
        Array.isArray(registration.resources) &&
        registration.resources.length <= 24,
    );
    for (const entry of registration.entries) checkEntry(entry);
    const entryIds = new Set(registration.entries.map((entry: Record<string, unknown>) => entry.id));
    const reporters = new Set(
      registration.entries
        .filter((entry: Record<string, unknown>) => record(entry.status) && entry.status.body === 'ops_v1')
        .map((entry: Record<string, unknown>) => entry.id),
    );
    if (value.capabilities !== undefined) checkCapabilities(value.capabilities, entryIds, reporters);
    if (value.switcher !== undefined)
      requireCatalog(privateShellRows(value.switcher, registration.entries) !== undefined);
    if (value.fix_roots !== undefined) checkFixRoots(value.fix_roots, entryIds);
    if (value.fix_splits !== undefined)
      checkFixSplits(
        value.fix_splits,
        new Set(Array.isArray(value.fix_roots) ? value.fix_roots.map((row: Record<string, unknown>) => row.root) : []),
      );
    if (value.map !== undefined)
      requireCatalog(
        isMapPart(value.map, new Set([...REGISTRY.entries.map((entry): unknown => entry.id), ...entryIds.values()])),
      );
    if (value.callers !== undefined) checkCallers(value.callers, entryIds);
    if (value.jobs !== undefined)
      requireCatalog(arePrivateJobs(value.jobs, entryIds, new Set(DECLARED_JOBS.map((job) => job.id))));
    if (value.release_units !== undefined) checkReleaseUnits(value.release_units, entryIds);
    if (value.workflows !== undefined) checkWorkflows(value.workflows);
    if (value.endpoint_keys !== undefined) checkEndpointKeys(value.endpoint_keys);
    checkRows(registration.workers, registration.resources, entryIds);
    checkDesired(
      value.desired,
      registration.workers.map((worker: Record<string, unknown>) => worker.script),
    );
    const catalog = value as unknown as PrivateCatalog;
    const registry = mergeRegistry(catalog.registry);
    requireCatalog(validateRegistry(registry).length === 0);
    // Validate every owner-visible value against the existing IDL before any projection can expose it.
    requireCatalog(fromWire(RegistrySchema, registryView('dev', registry)).unrecognized.length === 0);
    return catalog;
  } catch {
    throw new Error(PRIVATE_CATALOG_ERROR);
  }
}

/** The registration's switcher rows against its entries and the public ones (shell-rows.ts). */
function privateShellRows(
  places: unknown,
  entries: PrivateCatalog['registry']['entries'],
): readonly ShellRow[] | undefined {
  const publicRows = {
    ids: new Set(REGISTRY.entries.map((entry) => entry.id)),
    names: new Set(REGISTRY.entries.map((entry) => entry.name)),
  };
  return shellRows(places, entries, publicRows, OWNER_ZONE);
}

function callerNames(extra: PrivateCatalog): Readonly<Record<string, string>> {
  const names = new Map(extra.registry.entries.map((entry) => [entry.id, entry.name]));
  return Object.fromEntries((extra.callers ?? []).map((row) => [row.caller, names.get(row.entry) ?? row.caller]));
}

function mergeRegistry(extra: PrivateCatalog['registry']): RegistryDef {
  return {
    ...REGISTRY,
    entries: [...REGISTRY.entries, ...extra.entries],
    workers: [...REGISTRY.workers, ...extra.workers],
    resources: [...REGISTRY.resources, ...extra.resources],
  };
}

function utf8Size(codePoint: number): number {
  return codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
}

/**
 * The registration as its secrets: parts of at most PRIVATE_CATALOG_CHUNK_BYTES, cut between characters, then
 * PRIVATE_CATALOG_UNUSED for every name left, so no older part survives the deploy. Throws PRIVATE_CATALOG_INVALID for
 * an empty text or one over PRIVATE_CATALOG_MAX_BYTES.
 */
export function splitPrivateCatalog(raw: string): Record<PrivateCatalogChunkName, string> {
  const parts: string[] = [];
  let part = '';
  let bytes = 0;
  for (const char of raw) {
    const size = utf8Size(char.codePointAt(0) ?? 0);
    if (bytes + size > PRIVATE_CATALOG_CHUNK_BYTES) {
      parts.push(part);
      part = '';
      bytes = 0;
    }
    part += char;
    bytes += size;
  }
  if (part !== '') parts.push(part);
  requireCatalog(parts.length >= 1 && parts.length <= PRIVATE_CATALOG_CHUNK_NAMES.length);
  return Object.fromEntries(
    PRIVATE_CATALOG_CHUNK_NAMES.map((name, index) => [name, parts[index] ?? PRIVATE_CATALOG_UNUSED]),
  ) as Record<PrivateCatalogChunkName, string>;
}

/**
 * The registration from its secrets: the parts up to the first unused one (absent, empty or PRIVATE_CATALOG_UNUSED)
 * joined; undefined when there is none. Throws PRIVATE_CATALOG_INVALID for a part after an unused one or over
 * `partBytes` (PRIVATE_CATALOG_CHUNK_BYTES; a release reading a carried map allows a whole Worker secret). A part
 * missing at the end fails the registration's own parse.
 */
export function joinPrivateCatalog(
  secrets: PrivateCatalogSecrets,
  partBytes: number = PRIVATE_CATALOG_CHUNK_BYTES,
): string | undefined {
  const parts: string[] = [];
  let ended = false;
  for (const name of PRIVATE_CATALOG_CHUNK_NAMES) {
    const value: unknown = secrets[name];
    if (value === undefined || value === '' || value === PRIVATE_CATALOG_UNUSED) {
      ended = true;
      continue;
    }
    requireCatalog(!ended && typeof value === 'string' && new TextEncoder().encode(value).byteLength <= partBytes);
    parts.push(value);
  }
  return parts.length === 0 ? undefined : parts.join('');
}

let cachedRaw: string | undefined;
let cachedCatalog: HomeCatalog | undefined;

/** Empty means the public catalog. A malformed nonempty attachment always refuses configuration. */
export function homeCatalog(raw?: string): HomeCatalog {
  if (raw === undefined || raw === '')
    return {
      registry: REGISTRY,
      desired: DESIRED,
      capabilities: CAPABILITY_REPORTS,
      shellApps: [],
      callerNames: {},
      fixRoots: {},
      fixSplits: {},
      map: PUBLIC_MAP,
      jobs: DECLARED_JOBS,
      releaseUnits: [],
      privateWorkflows: [],
    };
  if (raw === cachedRaw && cachedCatalog !== undefined) return cachedCatalog;
  const extra = parsePrivateCatalog(raw);
  const catalog = {
    registry: mergeRegistry(extra.registry),
    desired: { ...DESIRED, workers: { ...DESIRED.workers, ...extra.desired.workers } },
    capabilities: [...CAPABILITY_REPORTS, ...(extra.capabilities ?? [])],
    shellApps: privateShellRows(extra.switcher ?? [], extra.registry.entries) ?? [],
    callerNames: callerNames(extra),
    fixRoots: Object.fromEntries((extra.fix_roots ?? []).map((row) => [row.entry, row.root])),
    fixSplits: Object.fromEntries(
      (extra.fix_splits ?? []).map((row) => [row.root, { paths: row.paths, truncated: row.truncated }]),
    ),
    map: joinMap(extra.map),
    jobs: [...DECLARED_JOBS, ...(extra.jobs ?? [])],
    releaseUnits: extra.release_units ?? [],
    privateWorkflows: extra.workflows ?? [],
  };
  cachedRaw = raw;
  cachedCatalog = catalog;
  return catalog;
}
