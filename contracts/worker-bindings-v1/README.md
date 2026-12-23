# Worker bindings v1

What a Worker config may bind, and whose name a call through each binding carries. Several platform entrypoints take
their caller from a service binding's `props`, which the caller's own config sets and nothing checks again at run time:
Home's `OpsAgentApi` (the role), `OpsReportApi` (the reporting application), Model Router's `Inference` (the caller
whose monthly budget a call spends, [model-budget-v1](../model-budget-v1/README.md)), Storage's `BackupObjects` (the
application and namespace), Tasks' `TaskInbox` and Personal MCP's `PrivateActionBridge` (the source). Home's Durable
Object trusts the role and clock it is given, and an application's `Ops` entrypoint runs a catalog operation for
whoever binds it. So the bindings are the access boundary between Workers, and
[ops_bindings.py](../../.github/scripts/ops_bindings.py) holds every config to it: `test_wrangler_configs.py` runs it
over this repository's configs and `private-check.yml` over the pinned private checkout's. The rule and what it
guarantees live in one Lean file, [WorkerBindings.lean](WorkerBindings.lean). Nothing is generated from Lean: the
checker stays hand-written and its test runs the worlds Lean exports.

## Rules

This repository's configs (`publicOk`: `ops_entrypoint_findings` with `home_only_findings`):

- Only Personal MCP's config binds `OpsAgentApi`, of Home, with props exactly `role` agent or owner; each role once.
- No config binds `OpsReportApi`.
- Only Home's config binds a Durable Object of class `HomeState` or of Home's script, or an application's `Ops`
  entrypoint.

A private checkout's configs (`privateOk`: `private_findings` with `surface_findings`):

- None of the above but one `OpsReportApi` binding, of Home, with props exactly `app` its own Worker's name.
- A name that is set, not empty and no public Worker's.
- No top-level key but the plain ones (`PLAIN_KEYS`) and the three binding kinds.
- A service binding goes to another private Worker, or to one of the listed public entrypoints with listed props:
  `Inference` as a private caller, `BackupObjects` with a pair Storage lists that no public config binds, `TaskInbox`
  and `PrivateActionBridge` as the private source, `HomeApi` without props, `OpsReportApi` as itself.
- Every bucket has a name, and neither name is a public bucket; every Durable Object is its own (no other
  `script_name`).

## Guarantees

Lean proofs over every config:

- `agent_api_only_mcp`, `agent_roles_once`: only Personal MCP holds Home's agent entrypoint, of Home, with one known role
  per binding and each role once.
- `no_public_report`, `only_home_operates`: no public config reports as an application, and only Home's binds Home's
  Durable Object or an application's `Ops` entrypoint.
- `private_never_operates`: a private Worker holds none of Home's Durable Object, an `Ops` entrypoint or the agent
  entrypoint.
- `private_reports_as_itself`, `private_reports_once`: it reports at most once, as itself, under a name no public Worker
  has.
- `private_public_entrypoints_listed`: every public entrypoint it binds is listed, with listed props.
- Given the premises: `private_never_poses_as_public` (no call it makes carries a public Worker's name),
  `private_inference_is_private` (its model calls spend only private callers' budgets) and `private_backup_namespaces`
  (it writes backups only under a free pair).
- `private_state_isolated`, `private_kinds_closed`: no public bucket by either name, no other Worker's Durable Object,
  no binding kind outside the known ones.

**Premises** (`Premises`; external facts, checked against this repository by
`test_wrangler_configs.py`'s `test_the_worker_bindings_contracts_premises_hold`): no private caller
(`PRIVATE_INFERENCE_APPS`), private source (`PRIVATE_SOURCE`) or free backup pair is a public Worker's name.

## Cases

`:cases` (`cases.json`, built, not committed) holds `statement` (the SHA-256 of `WorkerBindings.lean`), the constants
(`home`, `home_state`, `plain_keys`, `binding_keys`), a sample public surface and sample private callers and source,
and 572 worlds: a valid public and private base, one world per single change to a base (each kind of binding, props
and key the rules tell apart), a private Worker named like a public one, and 500 random worlds drawn mostly from
accepted bindings. Each world lists the configs the rule flags. `//.github/scripts:worker_bindings_contract_test`
runs the checks on every world with the sample callers and source in place of the module's constants, and requires
them to flag exactly those configs (a finding names its config's path first), and the constants to be the contract's.

Before writing the cases the exporter checks that the base worlds pass and that they have teeth: 30 broken checkers
(`Flaw`: agent entrypoint from any config, of any service, with extra props or any role, a role twice, public reports,
Home's object by class or script only, `Ops` for anyone, Home not exempt; private agent entrypoint, reports as another
app, to another service or twice, no Home-only check, private by name alone, any inference caller, any backup pair or
its app alone, any source, props on `HomeApi`, unknown kinds, public buckets, previews unchecked, nameless buckets,
foreign objects, any name, unknown targets, refusing private-to-private bindings or an explicit own script) each flag
a different set of configs on at least one world.

`bazel test //contracts/worker-bindings-v1:check` runs the proofs (`contract_proofs`: warnings as errors, no declared
axioms, every theorem on `propext`, `Quot.sound` and `Classical.choice` only) and the checker's test. The toolchain runs
on Linux and macOS, x86-64 and arm64 (`@lean_toolchain`); these targets are skipped on other hosts.

Not covered: the parsing of the configs (`private_configs`, `public_surface`), the rule that this repository's configs
bind `TaskInbox` only under their own Worker's name (`inbox_source_findings`), and Access in front of the Workers'
hosts (`infra/access.tf`).

## Versioning

Changing a rule is a new contract version (`worker-bindings-v2`), with its own cases. A new binding kind or public
entrypoint for private Workers is such a change.
