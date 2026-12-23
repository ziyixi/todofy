# Model Router deployment

Production is declared in [wrangler.toml](../wrangler.toml), generated from the existing public cloud/resource
configuration. The private console is behind owner Access; `workers.dev` and preview URLs are disabled.

## Resources and connections

Router owns its request-history D1, private request-body and backup buckets, one SQLite `RouterEngine`, Workers AI
and static console assets. Create/adopt resources through the existing [bootstrap](../../tools/cloud-bootstrap/README.md),
then publish their generated identities. Do not hand-edit provider resources to bypass the infrastructure gate.

The protected GitHub Worker map contains only owner identity inputs. The connections declared in [app.toml](../app.toml)
remain Router secrets and survive normal publication:

- One `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` and `OPENAI_API_KEY`, shared by every caller.
- Executor Access client identity for the existing private Codex endpoint.
- Newsletter's inference-only credential; it may use Codex and Claude text models, not other providers or embeddings.
  An optional second slot, `MODEL_ROUTER_NEWSLETTER_TOKEN_PREVIOUS`, is accepted as well, so the credential can
  change without a gap; both compare in constant time.

Application bindings use immutable `props.app`; request JSON cannot choose caller identity. Home binds the
content-free Ops API. Owner mutations validate Access, Origin, CSRF header and JSON before reading the body.
Backups contain no connection credentials or SDK state.

The monthly budget is data, neither code nor a deploy variable: `settings/budget.json` holds each provider's stop and
each caller's cap, in-flight limit and per-call bound (plus, under `months`, any UTC month's own amounts, which lapse
when that month ends). `//model-router:settings_check` holds every test that reads it: the Lean gate, which proves the
callers' bounds fit the total of the base budget and of each such month, and the Worker's own reader. A budget change is
a PR that releases nothing: the [Settings](../../.github/workflows/settings.yml) workflow writes the file into the D1
table `settings` when it reaches `main`, and hourly if the two differ (`tools/push-settings.ts`), and the Worker reads
the row at most 30 seconds later. A row the Worker cannot read leaves the last good budget in force; an isolate that has
none refuses calls, so the writer first has the reader of the release in production read the file, and waits for the
next release when that one refuses it. No budget passes `TOTAL_CEILING_USD` in `budget.ts`, which only a release
changes. A call without reported usage counts its reserved amount; in-flight calls can still differ from the estimate,
and the Console's monthly spend limit stays the real invoice cap. See [design](design.md#月度预算).

## Check and publish

```sh
bazel test //model-router:check
bazel build //model-router
```

The check closure includes Worker/UI types and tests, real workerd flows, backup/restore, deploy-wrapper checks and
original bundle limits. Tests use synthetic providers and read no production request body or provider key.
`//model-router/faults:check` runs the release bundle while a provider, the Codex gateway, Home, D1, R2 or the Router
itself fails ([service framework](../../docs/service-kit.md)).

Publish through root Actions after the branch passes CI and merges
([Merging a green branch](../../docs/ci-cd.md#merging-a-green-branch)). The publisher stages the
checked compiled archive, validates its config and hostname, applies existing migrations and uploads with
`--no-bundle`. Operational variables still go through the existing wrapper; a bare Wrangler deploy can erase them
and must not be used.

The Codex gateway releases before Router, and Router before its callers. The connection-name gate checks declared
secret names even when preflight needs no upload. It does not prove credential validity or model inference.

For a coordinated interface change, let active turns settle, use the existing explicit maintenance switch, publish
executor/Router/callers in order and restore the switch through Actions. Maintenance rejects new Generate, Embed and
Create calls; catalog, context cleanup, history and backups remain available. Business pause/archive settings do not
change with transport deployment.

Require actual provider identity, no pending migration, Access probes and the matching Personal cloud reconcile.
An upload, completed backup and successful model/business call remain separate evidence.
