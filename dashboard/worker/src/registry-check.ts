/**
 * The registry's validation (test/registry.test.ts): every problem of a registry as one line each. Kept apart from
 * registry.ts, which the UI's tests import as data, because it checks the ops-v1 codes the registry names with the
 * contract's own `Code` format (the IDL through ops-client.ts), and the UI has no business importing that.
 */
import { MAX_OUTBOUND_PER_REFRESH, MAX_OUTBOUND_PER_TICK, MAX_WORKER_CALLS } from './api-types.ts';
import type { EntryDef, OperationDef, PublicProbe, RegistryDef, UnmonitoredReason } from './registry-types.ts';
import { ACCENTS, FLOW_STAGES_MAX, ICON_KEYS } from './idl.ts';
import { file_ops_catalog_v1_op_catalog, RunOpInputSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import { file_ops_v1_ops } from '@ziyixi/proto/ops/v1/ops_pb';
import { RunOperationRequestSchema } from '@ziyixi/proto/platform/ops/v1/ops_command_service_pb';
import { fieldRules, formatMatches } from '@ziyixi/proto/wire-json';
import { OPS_LIMITS } from '../../../contracts/ops-v1/ops-v1.ts';
import {
  OWNER_ZONE,
  PLATFORM_SIGNALS,
  outboundPerRefresh,
  outboundPerTick,
  stageScripts,
  workerCallsPerTick,
} from './registry.ts';

const isOpsCode = (value: string): boolean => formatMatches(file_ops_v1_ops, 'Code', value);
/** ops.catalog.v1's `Code`: an operation id, a target kind. */
const isCatalogCode = (value: string): boolean => formatMatches(file_ops_catalog_v1_op_catalog, 'Code', value);
/** RunOpInput.via's values, from the IDL. */
const VIA: ReadonlySet<string> = new Set(fieldRules(RunOpInputSchema.field.via).allowed);
/** The deployment daemon's closed list of operations (platform.ops.v1 RunOperationRequest.op_id), from the IDL. */
const PLATFORM_OPS: ReadonlySet<string> = new Set(fieldRules(RunOperationRequestSchema.field.opId).allowed);
/** The bounds tools/service-catalog/catalog.py applies to `[[operations]]`, checked again on what it generated. */
export const OPERATION_BOUNDS = {
  title: 16,
  description: 160,
  untilMaxHours: 30 * 24,
  perUtcDay: 100,
  cost: { source_requests: 1_000_000, storage_requests: 1_000_000, model_microusd: 100_000_000 },
  expectedSignals: 8,
} as const;
/** Home's own item source, the one other source a run's expected signals may name. */
const HOME_SOURCE = 'dashboard';
/** A `none` status's reasons (registry-types.ts) and its note's bound, as tools/service-catalog/catalog.py checks them. */
const UNMONITORED_REASONS: ReadonlySet<string> = new Set<UnmonitoredReason>([
  'binding_pending',
  'via_fleet',
  'resource_only',
]);
const UNMONITORED_NOTE_MAX = 40;

const ENTRY_ID = /^[a-z][a-z0-9-]{0,31}$/;
const RESOURCE_ID = /^[a-z][a-z0-9-]{0,47}$/;
const STAGE_ID = /^[a-z][a-z0-9_]{0,31}$/;
const SCRIPT = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const BINDING = /^[A-Z][A-Z0-9_]{1,31}$/;
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** What must never appear anywhere in the registry (privacy rule). */
const FORBIDDEN: readonly [string, RegExp][] = [
  ['email address', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
  ['IPv4 address', /\b(?:\d{1,3}\.){3}\d{1,3}\b/],
  ['IPv6 address', /\b[0-9a-f]{1,4}(?::[0-9a-f]{0,4}){2,7}\b/i],
  ['localhost', /localhost/i],
  ['credential word', /token|secret|password|passwd|api[_-]?key|key=/i],
  ['account-like identifier', /\b[0-9a-f]{32}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],
];

/** A media type as the probe compares it: lowercase `type/subtype`, no parameters. */
const MEDIA_TYPE = /^[a-z]+\/[a-z0-9][a-z0-9.+-]{0,62}$/;

/**
 * `dir`: an entry's link, `/` or a directory of the host (`/_/`, ending in `/`); `path`: a probe's file.
 */
function httpsProblems(where: string, value: string, pathRule: 'dir' | 'path'): string[] {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return [`${where}: not a URL`];
  }
  const problems: string[] = [];
  if (url.protocol !== 'https:') problems.push(`${where}: not https`);
  if (url.username !== '' || url.password !== '') problems.push(`${where}: userinfo`);
  if (url.port !== '') problems.push(`${where}: explicit port`);
  if (url.search !== '' || url.hash !== '' || value.includes('?') || value.includes('#'))
    problems.push(`${where}: query or fragment`);
  if (!HOST.test(url.hostname)) problems.push(`${where}: host is not a lowercase domain`);
  if (url.hostname !== OWNER_ZONE && !url.hostname.endsWith(`.${OWNER_ZONE}`))
    problems.push(`${where}: host outside ${OWNER_ZONE}`);
  if (pathRule === 'dir' && !/^\/(?:[a-z0-9._-]+\/)*$/.test(url.pathname))
    problems.push(`${where}: path must be / or a directory ending in /`);
  if (pathRule === 'path' && !/^\/[a-z0-9._/-]*$/.test(url.pathname)) problems.push(`${where}: path`);
  if (url.href !== value) problems.push(`${where}: not in canonical form (${url.href})`);
  return problems;
}

/** The host and the path of a URL, or null when it does not parse (httpsProblems reports that). */
function hostOf(value: string): string | null {
  return URL.canParse(value) ? new URL(value).hostname : null;
}

function pathOf(value: string): string | null {
  return URL.canParse(value) ? new URL(value).pathname : null;
}

function sameHost(a: string, b: string): boolean {
  const host = hostOf(a);
  return host !== null && host === hostOf(b);
}

/** A probe's problems (a public_http status, or an ops_v1 one's `probe`); `scripts`: the entry's Workers. */
function probeProblems(where: string, entry: EntryDef, probe: PublicProbe, scripts: number): string[] {
  const problems = httpsProblems(`${where} probe`, probe.url, 'path');
  const add = (condition: boolean, problem: string): void => {
    if (!condition) problems.push(problem);
  };
  add(
    probe.expect.length > 0 && probe.expect.every((code) => Number.isInteger(code) && code >= 200 && code <= 399),
    `${where}: expect`,
  );
  if (probe.content_type !== undefined)
    add(MEDIA_TYPE.test(probe.content_type), `${where}: content_type is not a lowercase media type`);
  if (entry.access) {
    // An anonymous probe of an Access path sees only Access. A path outside Access is allowed when declared,
    // and only in a form where Access's login redirect (3xx, an HTML page) can never look healthy.
    add(probe.outside_access === true, `${where}: an Access-protected host cannot be probed publicly`);
    if (probe.outside_access === true) {
      add(probe.content_type !== undefined, `${where}: a probe outside Access needs content_type`);
      add(
        probe.expect.every((code) => code >= 200 && code <= 299),
        `${where}: a probe outside Access expects 2xx only`,
      );
      add(
        entry.url !== null && sameHost(probe.url, entry.url),
        `${where}: a probe outside Access is on the entry's own host`,
      );
      add(
        entry.url === null || pathOf(probe.url) !== pathOf(entry.url),
        `${where}: a probe outside Access cannot be the Access-protected url`,
      );
    }
  } else {
    add(probe.outside_access === undefined, `${where}: outside_access is only for an Access-protected host`);
  }
  if (probe.error_rate === true) add(scripts > 0, `${where}: error_rate needs a worker`);
  if (probe.body !== undefined) {
    add(probe.content_type === 'application/json', `${where}: an ops_v1 body needs content_type application/json`);
    add(probe.expect.length === 1 && probe.expect[0] === 200, `${where}: an ops_v1 body expects 200 only`);
    add(entry.status.type === 'public_http', `${where}: an ops_v1 body is only for a public_http status`);
  }
  return problems;
}

/** An operation's problems; `placed`: the signal codes the registry places for its entry. */
function operationProblems(
  operation: OperationDef,
  entry: EntryDef | undefined,
  placed: ReadonlySet<string>,
): string[] {
  const where = `operation ${operation.entry}:${operation.id}`;
  const problems: string[] = [];
  const add = (condition: boolean, problem: string): void => {
    if (!condition) problems.push(problem);
  };
  const integer = (value: number | null, low: number, high: number): boolean =>
    value === null || (Number.isInteger(value) && value >= low && value <= high);
  add(entry !== undefined, `${where}: unknown entry`);
  add(isCatalogCode(operation.id), `${where}: id pattern`);
  add(operation.title.length >= 1 && operation.title.length <= OPERATION_BOUNDS.title, `${where}: title length`);
  add(
    operation.description.length >= 1 && operation.description.length <= OPERATION_BOUNDS.description,
    `${where}: description length`,
  );
  add(
    (operation.until_max_hours !== null) === (operation.undo === 'expires'),
    `${where}: until_max_hours exactly when it expires`,
  );
  add(integer(operation.until_max_hours, 1, OPERATION_BOUNDS.untilMaxHours), `${where}: until_max_hours`);
  add(operation.tier === 'T2' || operation.undo !== 'manual', `${where}: a T1 operation undoes itself`);
  add(
    operation.target === null || (isCatalogCode(operation.target) && operation.target !== 'none'),
    `${where}: target kind`,
  );
  add(integer(operation.per_utc_day, 1, OPERATION_BOUNDS.perUtcDay), `${where}: per_utc_day`);
  if (operation.via !== null) {
    add(
      operation.via.length > 0 &&
        operation.via.length < VIA.size &&
        new Set(operation.via).size === operation.via.length &&
        operation.via.every((via) => VIA.has(via)),
      `${where}: via`,
    );
    add(operation.tier === 'T2' || operation.via.includes('agent'), `${where}: a T1 operation is the agent's to run`);
  }
  for (const [name, high] of Object.entries(OPERATION_BOUNDS.cost))
    add(integer(operation.cost[name as keyof OperationDef['cost']], 0, high), `${where}: cost ${name}`);
  add(
    operation.tier === 'T2' || operation.cost.model_microusd !== null,
    `${where}: a T1 operation declares its model spend cap`,
  );
  add(operation.expected_signals.length <= OPERATION_BOUNDS.expectedSignals, `${where}: expected_signals`);
  for (const signal of operation.expected_signals) {
    add(
      signal.source === operation.entry || signal.source === HOME_SOURCE,
      `${where}: expected signal source ${signal.source}`,
    );
    add(isOpsCode(signal.code), `${where}: expected signal code ${signal.code}`);
    if (signal.source === operation.entry)
      add(placed.has(signal.code), `${where}: expected signal ${signal.code} is not one the registry places`);
  }
  const keys = operation.expected_signals.map((signal) => `${signal.source}:${signal.code}`);
  add(new Set(keys).size === keys.length, `${where}: expected signal twice`);
  const status = entry?.status;
  if (operation.method === 'set_guard') {
    // ops-v1's guard: the entry's setGuard, at most the contract's bound ahead.
    add(
      operation.id === 'shed' &&
        operation.tier === 'T1' &&
        operation.undo === 'expires' &&
        operation.target === null &&
        operation.via === null &&
        operation.per_utc_day === null,
      `${where}: the guard is the T1 operation shed`,
    );
    add(
      operation.until_max_hours !== null && operation.until_max_hours * 3600 === OPS_LIMITS.guardMaxAheadSeconds,
      `${where}: the guard's bound is ops-v1's`,
    );
    add(status?.type === 'ops_v1' && status.guard, `${where}: set_guard needs a guarded ops_v1 entry`);
  } else if (operation.method === 'home') {
    // Home's own code (op-queue.ts HOME_OPERATIONS), on Home's own entry only.
    add(status?.type === 'self', `${where}: home needs Home's own entry`);
  } else if (operation.method === 'platform_op') {
    // The deployment daemon's signed method (platform-ops-client.ts): one of its own operations, for a VPS app (an entry
    // whose status Fleet provides), with nothing the daemon takes no part in: a target, an until, a daily limit, callers.
    add(status?.type === 'ops_v1' && status.provider === 'fleet', `${where}: platform_op needs a VPS app's entry`);
    add(PLATFORM_OPS.has(operation.id), `${where}: platform_op is one of platform.ops.v1's operations`);
    add(
      operation.target === null &&
        operation.until_max_hours === null &&
        operation.per_utc_day === null &&
        operation.via === null,
      `${where}: platform_op takes no target, until, daily limit or caller restriction`,
    );
  } else {
    add(
      (status?.type === 'none' && status.reason === 'binding_pending') ||
        (status?.type === 'ops_v1' && status.provider === undefined),
      `${where}: run_op needs the entry's own Ops binding (or none yet)`,
    );
  }
  return problems;
}

function duplicates(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const value of values) (seen.has(value) ? dup : seen).add(value);
  return [...dup];
}

export interface ValidationOptions {
  /** Every signal code each ops_v1 entry is known to emit (contracts/ops-v1/README.md "Signal codes"). */
  readonly knownSignals?: Readonly<Record<string, readonly string[]>>;
}

/** Every problem of `registry` as one line each; empty when it is valid. */
export function validateRegistry(registry: RegistryDef, options: ValidationOptions = {}): string[] {
  const problems: string[] = [];
  const add = (condition: boolean, problem: string): void => {
    if (!condition) problems.push(problem);
  };

  // Groups.
  for (const [kind, groups] of [
    ['entry group', registry.entry_groups],
    ['flow group', registry.flow_groups],
  ] as const) {
    for (const id of duplicates(groups.map((g) => g.id))) problems.push(`${kind} ${id}: duplicate id`);
    for (const group of groups)
      add(group.name.length >= 1 && group.name.length <= 12, `${kind} ${group.id}: name length`);
  }
  const entryGroups = new Set<string>(registry.entry_groups.map((g) => g.id));
  const flowGroups = new Set<string>(registry.flow_groups.map((g) => g.id));

  // Entries.
  const entries = new Map(registry.entries.map((entry) => [entry.id, entry]));
  for (const id of duplicates(registry.entries.map((e) => e.id))) problems.push(`entry ${id}: duplicate id`);
  for (const group of entryGroups) {
    const orders = registry.entries.filter((e) => e.group === group).map((e) => String(e.order));
    for (const order of duplicates(orders)) problems.push(`entry group ${group}: duplicate order ${order}`);
  }
  const bindings: string[] = [];
  for (const entry of registry.entries) {
    const where = `entry ${entry.id}`;
    const scripts = registry.workers.filter((w) => w.entry === entry.id);
    add(ENTRY_ID.test(entry.id), `${where}: id pattern`);
    add(entry.name.length >= 1 && entry.name.length <= 16, `${where}: name length`);
    add(entry.description.length >= 1 && entry.description.length <= 40, `${where}: description length`);
    add(entryGroups.has(entry.group), `${where}: unknown group ${entry.group}`);
    add((ICON_KEYS as readonly string[]).includes(entry.icon), `${where}: unknown icon ${entry.icon}`);
    add((ACCENTS as readonly string[]).includes(entry.accent), `${where}: unknown accent ${entry.accent}`);
    if (entry.url !== null) problems.push(...httpsProblems(`${where} url`, entry.url, 'dir'));
    // A launcher tile opens something; only background services and the hidden group may lack a URL.
    if (entry.group === 'apps' || entry.group === 'sites') add(entry.url !== null, `${where}: a tile needs a url`);
    for (const code of entry.app_only_signals) add(isOpsCode(code), `${where}: app_only_signals code ${code}`);
    const status = entry.status;
    switch (status.type) {
      case 'ops_v1':
        bindings.push(status.binding);
        // The type allows only the two bindings env.ts declares; the pattern guards a future widening.
        add(BINDING.test(status.binding), `${where}: binding name`);
        add(
          scripts.length > 0 ||
            (status.provider === 'fleet' &&
              !status.guard &&
              ((entry.id === 'newsletter' && status.binding === 'NEWSLETTER') ||
                (entry.id === 'codex-gateway' && status.binding === 'CODEX_GATEWAY'))),
          `${where}: ops_v1 needs a worker or explicit fleet provider`,
        );
        // The probe beside the status reaches the app's own Worker, never a fleet-provided one.
        if (status.probe !== undefined) {
          add(scripts.length > 0, `${where}: a probe beside ops_v1 needs a worker`);
          problems.push(...probeProblems(where, entry, status.probe, scripts.length));
        }
        break;
      case 'public_http':
        problems.push(...probeProblems(where, entry, status, scripts.length));
        break;
      case 'analytics':
        add(scripts.length > 0, `${where}: analytics needs a worker`);
        add(
          Number.isInteger(status.max_idle_hours) && status.max_idle_hours >= 1 && status.max_idle_hours <= 24 * 14,
          `${where}: max_idle_hours`,
        );
        break;
      case 'link_only':
        add(entry.url !== null, `${where}: link_only needs a url`);
        break;
      case 'self':
        add(entry.group === 'hidden', `${where}: self belongs to the hidden group`);
        break;
      case 'none':
        // Not monitored is declared: one of the reasons and a short Chinese note, never a silent default.
        add(UNMONITORED_REASONS.has(status.reason), `${where}: unknown reason ${status.reason} for none`);
        add(
          status.note.length >= 1 &&
            status.note.length <= UNMONITORED_NOTE_MAX &&
            /\p{Script=Han}/u.test(status.note) &&
            !/[\p{Cc}\p{Cf}]/u.test(status.note),
          `${where}: none needs a short Chinese note`,
        );
        break;
    }
    // An app status: an ops_v1 one, or the OpsStatus a public_http probe reads (`body: 'ops_v1'`).
    const reports = status.type === 'ops_v1' || (status.type === 'public_http' && status.body === 'ops_v1');
    if (!reports) add(entry.app_only_signals.length === 0, `${where}: signals need an ops_v1 status`);
    const metric = entry.tile_metric;
    if (metric !== null) {
      const fits =
        (metric.kind === 'counter' && reports && isOpsCode(metric.name)) ||
        (metric.kind === 'latency' &&
          (status.type === 'public_http' || (status.type === 'ops_v1' && status.probe !== undefined))) ||
        (metric.kind === 'last_active' && scripts.length > 0);
      add(fits, `${where}: tile_metric ${metric.kind} does not fit status ${status.type}`);
    }
  }
  for (const binding of duplicates(bindings)) problems.push(`binding ${binding}: used twice`);

  // Workers.
  for (const script of duplicates(registry.workers.map((w) => w.script)))
    problems.push(`worker ${script}: belongs to more than one entry`);
  for (const worker of registry.workers) {
    add(SCRIPT.test(worker.script), `worker ${worker.script}: script pattern`);
    add(entries.has(worker.entry), `worker ${worker.script}: unknown entry ${worker.entry}`);
    add(worker.role.length >= 1 && worker.role.length <= 24, `worker ${worker.script}: role length`);
  }
  const scriptEntry = new Map(registry.workers.map((w) => [w.script, w.entry]));

  // Resources.
  for (const id of duplicates(registry.resources.map((r) => r.id))) problems.push(`resource ${id}: duplicate id`);
  for (const match of duplicates(
    registry.resources.filter((r) => r.match !== null).map((r) => `${r.kind}:${r.match ?? ''}`),
  )) {
    problems.push(`resource match ${match}: used twice`);
  }
  for (const resource of registry.resources) {
    const where = `resource ${resource.id}`;
    add(RESOURCE_ID.test(resource.id), `${where}: id pattern`);
    add(entries.has(resource.entry), `${where}: unknown entry ${resource.entry}`);
    add(resource.name.length >= 1 && resource.name.length <= 32, `${where}: name length`);
    if (resource.kind === 'do') {
      add(
        resource.script !== undefined && scriptEntry.get(resource.script) === resource.entry,
        `${where}: script must be a worker of its entry`,
      );
    } else {
      add(resource.script === undefined, `${where}: only a DO names a script`);
    }
    if (resource.match === null) {
      add(
        resource.todo !== undefined && resource.todo.length > 0,
        `${where}: a TODO placeholder says where the identifier comes from`,
      );
    } else if (resource.kind === 'r2') {
      add(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(resource.match), `${where}: bucket name`);
    } else if (resource.kind === 'd1') {
      add(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(resource.match), `${where}: D1 UUID`);
    } else {
      add(/^[0-9a-f]{32}$/.test(resource.match), `${where}: namespace ID`);
    }
  }

  // Flows.
  for (const id of duplicates(registry.flows.map((f) => f.id))) problems.push(`flow ${id}: duplicate id`);
  const claimed = new Map<string, Set<string>>();
  for (const flow of registry.flows) {
    const where = `flow ${flow.id}`;
    add(ENTRY_ID.test(flow.id), `${where}: id pattern`);
    add(flowGroups.has(flow.group), `${where}: unknown group ${flow.group}`);
    add(flow.name.length >= 1 && flow.name.length <= 16, `${where}: name length`);
    add(
      flow.stages.length >= 2 && flow.stages.length <= FLOW_STAGES_MAX,
      `${where}: 2 to ${String(FLOW_STAGES_MAX)} stages`,
    );
    for (const id of duplicates(flow.stages.map((s) => s.id))) problems.push(`${where}: duplicate stage ${id}`);
    const inFlow = new Set<string>();
    for (const stage of flow.stages) {
      const at = `${where} stage ${stage.id}`;
      add(STAGE_ID.test(stage.id), `${at}: id pattern`);
      add(stage.name.length >= 1 && stage.name.length <= 12, `${at}: name length`);
      const entry = stage.entry === null ? null : entries.get(stage.entry);
      if (stage.entry !== null) add(entry !== undefined, `${at}: unknown entry ${stage.entry}`);
      const signals = stage.signals;
      const ops = entry?.status.type === 'ops_v1';
      if (!ops) {
        add(
          signals.length === 0 && (stage.counters ?? []).length === 0 && (stage.hold_signals ?? []).length === 0,
          `${at}: signals and counters need an ops_v1 entry`,
        );
      }
      if (stage.entry === null || entry?.status.type === 'none' || entry?.status.type === 'link_only') {
        add(stage.note !== undefined && stage.note.length > 0, `${at}: an unmonitored stage says why (note)`);
      }
      for (const code of [...signals, ...(stage.counters ?? [])]) add(isOpsCode(code), `${at}: code ${code}`);
      for (const code of stage.hold_signals ?? [])
        add(signals.includes(code), `${at}: hold signal ${code} is not one of its signals`);
      for (const code of signals) {
        const key = `${stage.entry ?? ''}:${code}`;
        add(!inFlow.has(key), `${where}: ${key} claimed twice`);
        inFlow.add(key);
        if (stage.entry !== null) {
          const set = claimed.get(stage.entry) ?? new Set<string>();
          set.add(code);
          claimed.set(stage.entry, set);
        }
      }
      if (stage.workers !== undefined) {
        add(stage.entry !== null && stage.workers.length > 0, `${at}: workers need an entry`);
        for (const script of stage.workers)
          add(
            scriptEntry.get(script) === stage.entry,
            `${at}: worker ${script} is not a worker of ${stage.entry ?? 'null'}`,
          );
      }
      if (stage.analytics === true) add(stageScripts(stage, registry).length > 0, `${at}: analytics needs workers`);
    }
    if (flow.canary !== null) {
      const ids = flow.stages.map((s) => s.id);
      add(
        ids.includes(flow.canary.stage_map.delivery) && ids.includes(flow.canary.stage_map.consumer),
        `${where}: canary stage_map`,
      );
      add(flow.canary.fresh_hours >= 1 && flow.canary.fresh_hours <= 72, `${where}: canary fresh_hours`);
      add(flow.canary.scope_note.length > 0, `${where}: canary scope_note`);
    }
  }
  for (const id of duplicates(registry.flows.filter((f) => f.canary !== null).map((f) => f.canary?.id ?? '')))
    problems.push(`canary ${id}: bound twice`);

  // Every known signal of an ops_v1 entry is placed: a stage, the entry's detail, or the platform.
  for (const [entryId, codes] of Object.entries(options.knownSignals ?? {})) {
    const entry = entries.get(entryId);
    if (entry === undefined) {
      problems.push(`knownSignals: unknown entry ${entryId}`);
      continue;
    }
    for (const code of codes) {
      const placed =
        claimed.get(entryId)?.has(code) === true ||
        entry.app_only_signals.includes(code) ||
        PLATFORM_SIGNALS.includes(code);
      add(placed, `entry ${entryId}: signal ${code} is claimed by no stage (add it to a stage or app_only_signals)`);
    }
  }
  for (const entry of registry.entries) {
    for (const code of entry.app_only_signals)
      add(claimed.get(entry.id)?.has(code) !== true, `entry ${entry.id}: ${code} is both app-only and claimed`);
  }

  // Operations (app.toml `[[operations]]`): each on an entry Home reaches it through, and the guard on every guarded entry.
  for (const key of duplicates(registry.operations.map((op) => `${op.entry}:${op.id}`)))
    problems.push(`operation ${key}: duplicate`);
  for (const operation of registry.operations) {
    const entry = entries.get(operation.entry);
    const placed = new Set([
      ...(claimed.get(operation.entry) ?? []),
      ...(entry?.app_only_signals ?? []),
      ...PLATFORM_SIGNALS,
    ]);
    problems.push(...operationProblems(operation, entry, placed));
  }
  for (const entry of registry.entries) {
    const guarded = entry.status.type === 'ops_v1' && entry.status.guard;
    const shed = registry.operations.some((op) => op.entry === entry.id && op.method === 'set_guard');
    add(guarded === shed, `entry ${entry.id}: a guarded entry declares the operation shed, and only a guarded one`);
  }

  // Budgets: subrequests per invocation, and calls into other Workers (Cloudflare: 32 Worker invocations per request).
  add(
    outboundPerTick(registry) <= MAX_OUTBOUND_PER_TICK,
    `budget: ${String(outboundPerTick(registry))} outbound calls per tick > ${String(MAX_OUTBOUND_PER_TICK)}`,
  );
  add(
    outboundPerRefresh(registry) <= MAX_OUTBOUND_PER_REFRESH,
    `budget: ${String(outboundPerRefresh(registry))} outbound calls per refresh > ${String(MAX_OUTBOUND_PER_REFRESH)}`,
  );
  add(
    workerCallsPerTick(registry) <= MAX_WORKER_CALLS,
    `budget: ${String(workerCallsPerTick(registry))} Worker calls per tick > ${String(MAX_WORKER_CALLS)}`,
  );

  // Privacy: nothing that looks like an address, a credential or an account identifier. A D1 or DO
  // resource's `match` is such an identifier by design (checked by its format above, never served:
  // the public registry drops `match`), so only that field is left out of the scan.
  const scanned = {
    ...registry,
    resources: registry.resources.map((resource) => (resource.kind === 'r2' ? resource : { ...resource, match: null })),
  };
  const text = JSON.stringify(scanned);
  for (const [name, pattern] of FORBIDDEN) add(!pattern.test(text), `privacy: the registry contains a ${name}`);

  return problems;
}
