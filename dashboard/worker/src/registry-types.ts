/**
 * The registry's definitions (docs/design-v2.md §3), as src/registry.ts compiles them into the Worker. Each is the
 * public message GetRegistry answers (proto/dashboard/ui/v1/registry.proto) plus what the public view leaves out on
 * purpose, so the IDL cannot describe it: how an entry's status is obtained (binding names, probe URLs) and the
 * account identifier a storage resource matches. The UI never imports this file.
 */
import type {
  Domain,
  EntryGroup,
  Flow,
  FlowGroup,
  OpsBinding,
  RegistryEntry,
  RegistryResource,
  RegistryWorker,
  Stage,
} from './api-types.ts';
import type { SignalCard } from './signal-cards.ts';

/**
 * One GET per tick from the Durable Object to a public (not Access-protected) URL: status code, Content-Type header and
 * latency only, `redirect: 'manual'`, body cancelled unread. A `public_http` status is one; an `ops_v1` status may add
 * one (`probe`), so a tile also shows what only an anonymous request sees: the app's Custom Domain and route.
 */
export interface PublicProbe {
  readonly url: string;
  readonly expect: readonly number[];
  /**
   * The media type (lowercase, without parameters) the answer must carry, e.g. `text/plain`: proves that the app's own
   * Worker answered and not an error or login page of the edge. A mismatch is `content_type`.
   */
  readonly content_type?: string;
  /**
   * The entry's `url` is behind Access but the probe path is not (a bypass application or a path-scoped one). Requires
   * `content_type` and 2xx-only `expect`, so Access's login redirect can never pass as healthy;
   * `.github/scripts/test_infra_config.py` checks the path against infra/access.tf.
   */
  readonly outside_access?: true;
  /** Also judge the error rate of the entry's Workers today (fresh GraphQL only), as an `analytics` stage does. */
  readonly error_rate?: true;
  /**
   * `ops_v1`: the answer is the app's contracts/ops-v1 OpsStatus as wire JSON, for an app Home cannot bind (a private
   * one): its signals and counters count as an ops_v1 entry's (the tile, the attention items, the backup overview).
   * Requires `content_type` `application/json` and `expect` [200]; only on a `public_http` status.
   */
  readonly body?: 'ops_v1';
}

/**
 * Why an entry has no status of its own (docs/service-catalog.md, `none`): its Ops entrypoint exists and a later
 * release binds it (the only `none` whose declared operations Home will reach), Fleet's status shows it, or the entry
 * only names a resource. tools/service-catalog declares the first two; the third is registry.ts's hand-kept
 * `self-hosted` entry.
 */
export type UnmonitoredReason = 'binding_pending' | 'via_fleet' | 'resource_only';

/** Where an entry's own health comes from (docs/design-v2.md §3). Its `type` is RegistryEntry.status_type. */
export type StatusSource =
  /**
   * contracts/ops-v1 `Ops.status()` over the named service binding; guard: receives setGuard. With `probe`, the tile is
   * the worse of the app's answer and the probe's.
   */
  | {
      readonly type: 'ops_v1';
      readonly binding: OpsBinding;
      readonly guard: boolean;
      readonly provider?: 'fleet';
      readonly probe?: PublicProbe;
    }
  /** The probe alone; `enabled: false` shows 未接入 instead. */
  | ({ readonly type: 'public_http'; readonly enabled: boolean } & PublicProbe)
  /** From the tick's GraphQL data of the entry's workers: error rate and hours since the last request. */
  | { readonly type: 'analytics'; readonly max_idle_hours: number }
  /** The dashboard's own tick freshness (tick_stale). */
  | { readonly type: 'self' }
  /** Access-protected or private: a link, never probed (an anonymous probe sees only Access). */
  | { readonly type: 'link_only' }
  /** Not monitored (未接入), always declared: its reason and a short Chinese note. */
  | { readonly type: 'none'; readonly reason: UnmonitoredReason; readonly note: string };

/** An entry: its public view without what GetRegistry computes (status_type, host, scripts), and its status source. */
export type EntryDef = Omit<RegistryEntry, 'status_type' | 'host' | 'scripts' | 'domain' | 'app_only_signals'> & {
  readonly status: StatusSource;
  readonly domain: Domain['id'];
  /** A registration's own codes, until its apps have cards. */
  readonly app_only_signals?: readonly string[];
};

/** A Cloudflare Worker script that belongs to an entry (its flows are computed). */
export type WorkerDef = Omit<RegistryWorker, 'flows'>;

/**
 * A storage resource and its owner. GraphQL names D1 by `databaseId` (UUID), DO periodic data by `namespaceId` (32
 * hex) and R2 by `bucketName`. `match` is that identifier; null is a TODO placeholder (the value lives in a GitHub
 * variable, not in the repo): such a resource matches nothing, and the account's row stays 未登记 with its raw ID
 * until `match` is filled in.
 */
export type ResourceDef = RegistryResource & {
  readonly match: string | null;
  /** Where `match` comes from while it is null. */
  readonly todo?: string;
};

/** A flow, its stages and its canary are exactly their public messages. */
export type FlowDef = Flow;
export type StageDef = Stage;
/** A flow as registry-flows.ts writes it: the signals of its stages come from the cards (registry.ts). */
export type FlowPlan = Omit<Flow, 'stages'> & {
  readonly stages: readonly Omit<Stage, 'signals' | 'hold_signals'>[];
};
/**
 * Who asks Home for an operation run: ops.catalog.v1 `RunOpInput.via`'s values. A value the IDL adds stops
 * op-catalog-client.ts compiling (`via.includes(input.via)`); registry-check.ts checks each declared one against the IDL.
 */
export type OpVia = 'home' | 'agent' | 'owner_mcp' | 'owner_home';

/**
 * A signal a run itself causes (`guard_shed` while a shed lasts, `backup_active` while a backup holds its lease): the
 * app's own (`source` is the entry) or Home's (`dashboard`). It belongs to the run and never opens an item.
 */
export interface ExpectedSignal {
  readonly source: string;
  readonly code: string;
}

/**
 * A runtime operation an app declares in its app.toml `[[operations]]` (docs/service-catalog.md "Operations"),
 * generated by tools/service-catalog. It is the app's own code acting on its own state; Home reaches it over the
 * entry's Ops binding: ops.catalog.v1 `runOp` (`run_op`) or ops-v1 `setGuard` (`set_guard`, the guard's `shed`). Home's
 * own operations (`home`, only on its own entry) are its own code paths (op-queue.ts HOME_OPERATIONS). Never served by GetRegistry yet.
 */
export interface OperationDef {
  /** The entry whose Ops binding carries it. */
  readonly entry: string;
  /** ops.catalog.v1 `Code`, unique per entry. */
  readonly id: string;
  /** The same Chinese text for people and agents, written by the app's author, never by an agent. */
  readonly title: string;
  readonly description: string;
  readonly method: 'run_op' | 'set_guard' | 'home';
  /** T1 runs without an approval; T2 needs one. T3 never enters the catalog. */
  readonly tier: 'T1' | 'T2';
  /** How a run is undone: harmless to repeat, ending by itself (within `until_max_hours`), or by hand. */
  readonly undo: 'idempotent' | 'expires' | 'manual';
  readonly until_max_hours: number | null;
  /**
   * For a change undone by hand: the mode of the entry's ops-v1 status that is true while it holds, so Home sees when
   * anyone put it back; null: a run leaves nothing to put back once it ended.
   */
  readonly effect_mode: string | null;
  /** The kind of the app's own object a run acts on (its value is an ops.catalog.v1 `Target`); null: none. */
  readonly target: string | null;
  /** The app's own limit of runs per UTC day; null: it has none. */
  readonly per_utc_day: number | null;
  /** Who may ask, when the app refuses everyone else; null: anyone. */
  readonly via: readonly OpVia[] | null;
  /** Per-run caps; null: not bounded by a count (the app's own work limits apply), 0: none at all. */
  readonly cost: {
    readonly source_requests: number | null;
    readonly storage_requests: number | null;
    readonly model_microusd: number | null;
  };
  readonly expected_signals: readonly ExpectedSignal[];
}

/** The registry as compiled into the Worker. */
export interface RegistryDef {
  readonly domains: readonly Domain[];
  readonly entry_groups: readonly EntryGroup[];
  readonly flow_groups: readonly FlowGroup[];
  readonly entries: readonly EntryDef[];
  readonly workers: readonly WorkerDef[];
  readonly resources: readonly ResourceDef[];
  readonly flows: readonly FlowDef[];
  readonly operations: readonly OperationDef[];
  /** What can go wrong, one card each (signal-cards.ts). */
  readonly signals: readonly SignalCard[];
}
