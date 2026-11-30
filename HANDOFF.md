# Handoff

Updated 2026-11-30 UTC. Read [AGENTS](AGENTS.md), then the target application's README/rules.
Documentation entrypoints are in [docs/README](docs/README.md).

## Current work

Branch `codex/private-input-evidence` keeps the existing sequence shape and marks missing modeled
channels in its aggregate indicator. The three affected SDK Bazel targets passed locally.

The private application candidate and pending release checks are tracked in `private/HANDOFF.md`.

Research-datasets 2.8.3 adds an explicit next-session forecast anchor. The reviewed SDK source merged on
main after its exact branch gate passed. All 25 SDK Bazel targets passed, including frozen artifact
readability and default history. Release verification continues with the updated private source.

Branch `codex/model-workspace-sdk` prepares research-datasets 2.8.2. It adds model upload, verified model
retrieval and immutable run context helpers. All 25 SDK Bazel targets passed locally. Check the exact branch
SHA before publishing and pin that source for its consumers.

Branch `codex/workbench-platform` prepares research-datasets 2.8.1 and a wire type generation fix.
The SDK distinguishes missing source inputs from verified zeros through materialization, frozen bundles
and training tensors. Existing frozen artifacts stay readable under their documented provenance.
Publish the SDK source before pointing any consumer at the new minimum client. The SDK suite and
generator regression passed locally. The branch gate found a wall-clock dependency in the Tasks review
fixture and a private fixture issue. Both corrections passed the four affected Bazel targets locally.
Recheck the branch gate on the new SHA before merging or releasing dependent changes.

`packages/research-datasets` memory, indexing, coverage-slice, period-anchor, panel-benchmark, earnings-projection,
and vectorized fundamental-factor updates landed on `main` (`75e518c4`) after branch CI passed.

Branch `claude-schema-diagnostic` reports `claude_schema_complexity` for Anthropic's documented structured-output
compilation limit response. Other HTTP refusals keep their existing mapping. The diagnostic is a fixed value, and
the upstream error body stays private. The 42 adapter tests, worker typecheck and lint targets passed. The
synthetic streaming tests cover the exact refusal and a similar unrecognized message. After branch CI, verify
the Router trace if this refusal recurs on a synthetic request.

Branch `codex/research-fiscal-periods` fixes SDK quarter derivation for 12-week interim periods and a
16- or 17-week fourth quarter. The fallback requires matching filing periods at the same fiscal start
and annual evidence for the fourth quarter. It fills gaps after evaluating the existing quarter choices.
Derived caches use a new version. All 61 targeted SDK tests passed locally. The archived comparison
recovered fresh quarterly values for five issuers with this calendar, with unchanged comparison issuers
and same-period TTM/FY revenue. Land after branch CI and confirm the refreshed archive with the published SDK.

Branch `codex/checked-source-rollout` adds Standard OpenAI reservation rates to the Router catalog and restricts
a new private service caller to approved models and bounded text generation. Router type checks, pricing and native
binding tests passed locally. Publish the Router before enabling its consumer binding. After publication, verify the
restricted catalog and one bounded synthetic generation.

The test suite consolidation landed on main. Its CI gate stopped at the Links backup export CPU check, which
measured a 5.20 ms warm median against a 5 ms assertion. The backup implementation, fixture and CPU meter match
the previous green revision. Branch `codex/links-backup-cpu` uses the existing 7 ms first-run ceiling for warm
exports too. A local warm-only slowdown reached 8.17 ms and failed the updated guard.

The same main run's comparison also treated every app as affected when a new test label was missing from the old
graph. The repair branch compares shared labels and selects new compatible targets individually. Merge after the
branch gate passes, then verify the cumulative main selection, its publications and same-SHA reconciliation.

Main `71f87df7` carries the Storage console work and pins the private application's improvement waves. Normal main
publication ships them; record its verification here once observed, then move this to the dated archive.

- Storage owner console: overview, keys and activity tabs; per-key request counters by UTC day with recent
  failures; the Dropbox account's space, cached in the Durable Object; and an owner-started, read-only object scan
  that counts each namespace's objects and bytes. Space reads and scan pages give up on a stalled body.
- Owner: while applications are idle, disconnect and reconnect Dropbox in the Storage console so the space tile
  fills in (no Dropbox App Console change is needed), then start 扫描对象 to count each namespace's objects.
- Private application work, operating limits and owner follow-ups, including a committed follow-up that waits for
  its own pin, are recorded only in `private/HANDOFF.md`.
- Newsletter retrieval (headline consensus leads, the added feeds, event threads, frozen excerpts, and the run page's
  检索漏斗 and 必知追踪 with the Wikipedia reference) is live; natural runs show headline groups, consensus leads, the
  reference and funnel counts. Branch `claude/newsletter-followups` (local, based on `07dbfab7`) carries follow-ups:
  the timeline and the overview hold a mapped node's items, not its whole span, to the per-attempt budget; 必知追踪
  adds 搜集标为必知 (additive `newsletter.ui.v1` field `Run.must_know_candidates`) and says the reference page is read
  before Wikipedia finishes it; the reference also keeps Law and crime and International relations; Nature and Nature
  Machine Intelligence are read through Crossref by ISSN, papers with an abstract only
  ([sources](newsletter/docs/content-config.md#研究员订阅源)). Main publication ships the Newsletter image under the drain
  contract, the console Worker and the unchanged todofy Worker; the content config then publishes the two registry
  entries, which the running engine already accepts. Until the image is live 搜集标为必知 reads as if nothing was marked.
  Verify on the first natural run after it: discovery and briefs are marked over budget only when one item ran past
  it, 搜集标为必知 lists the world direction's marked candidates and how far each got, the reference can list law and
  international events, and both Nature sources answer ok (they yield few leads).

Every Storage, shared release-tool, CI/build and private-entry-point change from the November 2 review landed with
`c5c1b7e0`; the automatic publication replaced that review's removal of the never-enabled private path. A
documentation-only follow-up describes Home's generated private registration in its setup guide, extends the generic
naming rule to the private repository's own commit subjects and branch names, and names the private check's error
codes generically. It changes no source, so it publishes no service and no private application.

- Private source in public CI: `Private Bazel` streams build/test logs directly, shares single-pass planned target lists across shards via artifact, and caches non-secret Bazel repository/action state on `main` while keeping release/infra credentials isolated in protected workflows. The scheduled reconcile compares the private application's live sources with the pinned gitlink (or its newest settled release).

## Latest verified release

Main `01528c74` shipped `packages/research-datasets` `2.8.0` (`dbee3952`..`01528c74`: physical source gating on unverified news columns, exact point-in-time `market_cap_usd` and `adv21_usd` anchors, separated `macro_X` / `x_macro` with `stock_macro_interactions`, causal `embedding_peer_spillover` and `llm_filing_semantics` groups, `continuous_feature_scorecard` and `source_coverage_placebo_audit` diagnostics, one-shot `publish_ml_run` archive upload, and Linux heap trimming) alongside pinned private application updates, verified with passing `CI gate`, production deployment, and same-SHA `Personal cloud reconcile` (`Require resolved infrastructure drift` green); private application details are tracked in `private/HANDOFF.md`. Earlier releases are recorded in the [November 29 archive](docs/history/handoff-2026-11-29.md), [November 27 archive](docs/history/handoff-2026-11-27.md), [November 25 archive](docs/history/handoff-2026-11-25.md), [November 24 archive](docs/history/handoff-2026-11-24.md), and [November 15 archive](docs/history/handoff-2026-11-15.md).

Shared Worker receipt recovery (`7ef001fe`) adds fixed failure stages, exact committed-result readback and a
guarded receipt-only path without application redeployment. The old statusless Tasks receipt remains historical
and unconfirmed; the current main has its own successful Tasks receipt.
Historical failure triggers without original evidence remain unknown.

The [November 2 archive](docs/history/handoff-2026-11-02.md) records the November 2 publications and corrections.
Shared Storage's protocol/persistence checks remain in [November 1](docs/history/handoff-2026-11-01.md#shared-storage).
Earlier integration and build configuration are in [October 31](docs/history/handoff-2026-10-31.md) and
[October 30](docs/history/handoff-2026-10-30.md). Documentation closeout follows normal main CI and reconciliation.

## Separate acceptance and follow-ups

- Not yet observed after the November 2 review's Storage release (`c5c1b7e0`): Storage's owner console showing its
  connection and no `INSUFFICIENT_SPACE`, `CONNECTION_INVALID` or `BAD_REQUEST` timed after that release (the console
  keeps the newest provider error until a reconnect; `UNAVAILABLE` alone is a transient rate limit), and Home showing
  every Worker, Storage and the private probes healthy. Only Storage's synthetic unknown-key 401 is recorded.
- Natural Newsletter/send/researcher runs, daily/weekly backup observations, Recall cold archive reads and a complete
  clean-account/clean-VPS historical restore remain distinct from the build migration. Follow each app's verification
  page and [rebuild verification](docs/rebuild-verification.md); do not infer them from uploads or replay real work.
- Durable Object errors on November 2 are all `clientDisconnected`, none a failed invocation: a read-only
  `durableObjectsInvocationsAdaptiveGroups` query by `scriptName` and `status` gave Fleet 144, Watch 48, Recall 48,
  Mailsort 49, Mail Hero 4, with every other invocation `success`. That is one per Home status tick (48 a day) for
  each Durable Object behind an Ops status entrypoint, three for Fleet: Home closes the call after reading the answer
  and the object records the disconnect. Home received valid statuses all day, so nothing failed and no application
  change is needed; the counts only inflate the error column of Home's usage view.
- Recall phone acceptance is paused by the owner's choice. Stopped scheduler observations remain stopped.
  Do not request device reinstallation or restart retired Compose services for this task.
- Model Router's Ops currently reports maintenance in `modes` while deriving health from request/backup signals;
  this differs from the general ops-v1 maintenance/down rule. The docs record its actual behavior. A correction is
  separate from this build/documentation migration.

## Operating boundaries

The repository introduction is available in [Chinese](README.md) and [English](README.en.md), with matching application
and documentation links. Its editorial update is recorded in the [October 30 archive](docs/history/handoff-2026-10-30.md#repository-introduction).

The [architecture](docs/architecture.md), [CI/CD](docs/ci-cd.md), [Bazel](docs/bazel.md), [resource catalog](docs/service-catalog.md)
and [rebuild](docs/rebuild.md) guides are current entrypoints. Application runbooks own recovery and runtime semantics.

Keep the dated [old-client compatibility windows](docs/history.md#owner-api-compatibility), frozen webhook/schema bytes,
resource identities and database migrations. Dates do not authorize automatic data deletion or early route removal.
The migration changed no business history, model choice, budget, credential or installed owner extension.
