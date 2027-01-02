# Research datasets

Install directly into Google Colab or any Python 3.11+ environment:

```bash
pip install -q "https://github.com/ziyixi/todofy/archive/594cda47f5f134e4bf19cbbfe6f80cd1b4d4696d.zip#subdirectory=packages/research-datasets"
```

This command pins a reviewed source commit that holds SDK 2.8.3; what the later versions below add needs a newer
commit. The archive installation needs no GitHub login.
The client reads immutable datasets and verifies downloaded parts against their frozen manifest.

Provide your complete read endpoint, dataset UUID and bearer key. The endpoint and UUID below are synthetic.

```python
import research_datasets
from getpass import getpass

ds = research_datasets.load(
    "00000000-0000-4000-8000-000000000001",
    base_url="https://dataset.example.test/read/v1",
    key=getpass("Read key: "),
)

# Inspect security coverage and point-in-time check integrity.
audit = ds.audit(symbols=["AAPL", "MSFT", "GOOG", "GOOGL"], strict=True)

# Read frozen data families as pandas DataFrames.
bars = ds.prices(["AAPL", "MSFT"], start="2025-12-01", end="2026-10-30", adjusted="both")
close_wide = ds.prices(["AAPL", "MSFT"], wide="close")
quarterly_facts = ds.fundamentals(
    ["GOOG", "GOOGL"],
    period_kind="quarter",
    active_only=True,
    by_asset=True,
)

# Build point-in-time panels with your own train/validation/test split policy.
panel = ds.panel(
    symbols=["AAPL", "MSFT", "GOOG", "GOOGL"],
    start="2025-12-01",
    end="2026-10-30",
    benchmark="SPY",
    horizons=(1, 5),
    time_policy="public_reconstructed",
)
```

### 2.8.2 model packages and assigned run context

`publish_bound_model(source, *, base_url, write_key, version_id, revision, notebook_sha256)` uploads an opaque
model package in shards of at most 24 MiB and returns the server-confirmed binding. `base_url` is the complete ML
endpoint root, such as `https://models.example.test/ml/v1`; the helper appends only its model routes.
`load_bound_model(version_id, revision, *, base_url, write_key, destination)` downloads that exact revision's
model and verifies its complete SHA-256 before replacing the destination. Both accept an optional request `timeout`.
These calls use a caller-owned model write key, separate from dataset read keys. Credentials are never sent through
redirects; the endpoint requires HTTPS or a loopback HTTP URL.

`weekly_run_context()` reads the runner's fixed `RESEARCH_RUN_ID`, `RESEARCH_VERSION_ID`, `RESEARCH_DATASET_ID`,
`RESEARCH_NOTEBOOK_SHA256` and `RESEARCH_NOTEBOOK_REVISION`, plus optional `RESEARCH_COMPANION_ROLE`. It returns
a frozen `WeeklyRunContext`, returns `None` when no run was assigned, and rejects an incomplete assigned identity.
Use its exact identifiers when publishing model artifacts and run results. Existing dataset and 2.8.1 SEC-feature
semantics are unchanged.

### 2.8.1 SEC semantics in training matrices

`llm_filing_semantics` preserves unavailable or failed extraction as `NaN` through materialization,
frozen training shards, `TrainingView.X`, and `to_jax().x_tab`. Verified zeros remain valid. This also applies
to columns whose entire history is unknown. Existing normalization of valid values is unchanged.

Only `deterministic:verified_empty` and `deterministic:verified_unchanged` establish verified deterministic
zeros. Historical `deterministic:empty`, `deterministic:unchanged`, and failure markers lack that evidence
and are treated as unknown when rebuilding from source families. A missing 8-K score makes its 90-day
decayed aggregate unknown. A new 10-K Item 1A or 10-Q MD&A observation replaces that section's previous
scores, including when extraction failed; the other section retains its last observation.

New bundles use `tb-v2-…` and `feature_semantics_version: 2`. Older precomputed bundles remain readable,
but their lost missingness cannot be recovered from `X`. Loading one with SEC features emits a warning
and sets `view.transform_state["sec_semantics"]` to `"unknown_provenance"`. Pass the recipe explicitly to
`ds.training(recipe_yaml=...)` to rebuild from the frozen source families. Historical artifacts are unchanged.
Before imputing model inputs, use `np.isfinite` to retain each feature's validity; `valid_mask` describes
sample slots and does not replace feature validity.

### Price-sequence validity

`TrainingView.to_jax().seq_window_batch(...)` retains its `[B, pad_to, window, 7]` shape: six numeric
features followed by one aggregate invalid-step indicator. That last value is 1 when the source bar is
invalid or any requested sequence feature is non-finite. It summarizes feature availability for each
step. Numeric normalization and missing-value placeholders retain their existing values.

A missing vendor-adjusted close can also leave the following session's return unavailable. The indicator
preserves that missingness even when the following bar is valid. Missing fields outside the six sequence
features do not invalidate the step; an independent canonical total-return basis remains valid when all
six requested features are available. Securities stay in scope. Prebuilt stores retaining non-finite values
receive the same reader behavior; missingness already erased into finite zeros cannot be reconstructed.
Historical archive bytes and bundle formats are unchanged.

### 2.8.3 forecast entry

`ds.training(as_of=..., fit_end=..., next_session=...)` and `ds.materialize(..., next_session=...)` accept a caller-confirmed
next trading date. This lets the last frozen signal complete its week or month and gives it a future entry clock.
The date must come from a confirmed exchange calendar; the SDK does not choose a next weekday. Source sessions,
prices and forward labels stay frozen. The last forecast row's targets remain missing and its trainable masks false.

An explicit `next_session` rebuilds locally from the pinned recipe and frozen source families, using a separate cache
and local view identity. This can read more source data and use more CPU than a prebuilt bundle. Omitting it keeps the
existing historical/prebuilt view. Checkpoints should retain the normalized recipe and next date, and pin samples by
`(asset_id, signal_session)`; `row_id` is a view-local pointer. The prebuilt bundle files and their format are unchanged.

### 2.8.4 cold-tier reads

A superseded fixed version may leave the service's hot archive and still be readable: the service then answers its
manifest and parts from a slower cold copy, through the same `artifact` route, and marks each such answer with a
cold-tier response header. Earlier clients read these versions unchanged. `usage()` adds `cold_parts`, the number of
answers that came from the cold tier, and progress lines name them. A cold read the service cannot serve at once
answers `COLD_READ_BUSY` with `retry-after`; the client retries it like other 503 answers and its error explains the
reason. A cold copy the service has lost answers `COLD_COPY_LOST`, which the error also explains. Version selection,
caching, verification and file formats are unchanged.

### 2.10.0 public SEC clock for feature groups

A recipe may set `sec_clock: public`. Feature groups and stores then read the SEC filing families
(`release_documents`, `extraction_facts`, `sec_item1_embeddings`, `sec_8k_events`, `sec_filing_diffs`) on each
filing's public instant (contract research-clock-v1): `accepted_at` holds max(acceptance, 06:00 New York on
`filing_date`), written as New York wall time; `extraction_facts`, which has no `filing_date`, takes the date EDGAR's
general rule gives the acceptance. Before, `llm_filing_semantics`, `embedding_peer_spillover`,
`embedding_peer_relative` and the event store's release facts compared the raw acceptance with the decision, so a
filing accepted after 17:30 on the weekday before an EDGAR-closed NYSE session (Columbus Day, Veterans Day) was read
one session early. `sec_clock: acceptance`, or no key, keeps that behaviour: the default recipe, its SHA-256, every
2.8.4 builder and the server bundle contract are unchanged. A `public` recipe has its own recipe SHA-256, store
cache and part keys (`_sec_clock` joins each group's operator hash), so nothing built on the other clock is reused.
`clocks.sec_public_instants(accepted, filing_dates=None)` is the vectorized public instant; any other value is
`RECIPE_INVALID_SEC_CLOCK`.

### Content-addressed training shard reuse

`build_server_training_bundle(..., prior_bundle=..., reuse_index_out=..., reuse_tail_sessions=120)` optionally accelerates
consecutive server training-bundle builds without changing `bundle.json` keys or any shard byte semantics:

- **Whole-bundle exact reuse**: when every static recipe, operator-hash, calendar, universe, mask, and non-training data-file
  fingerprint matches `prior_bundle["reuse_index"]["whole_bundle_fingerprint"]`, all verified local shards are copied verbatim.
- **Temporal prefix reuse**: when historical causal inputs (anchors, asset metadata, prices, macro, fundamentals, events, and
  direct feature families) match up through a verified historical `signal_session` checkpoint at least `reuse_tail_sessions`
  before the prior cutoff, only the unverified tail (`signal_session > cutoff`) is materialized and merged with verified prior
  rows in bounded-memory 2-way streaming chunks, producing output bit-for-bit identical to a cold rebuild. Any historical
  mutation, recipe/operator change, schema expansion, or corrupted prior shard falls back cleanly to a cold rebuild.

Reuse index v4 records the inputs classified in `training_reuse.FAMILY_USES`. Earlier indexes require a cold build.
Time-stamped feature records use the reader's time policy and the last included decision, normally 06:00 New York on
the next session, inclusive. Historical mappings and membership retain their effective dates. While loading prices
the reader saves terminal settlements separately. Label checks include those settlements through their last possible
exit, and a later settlement leaves an earlier checkpoint eligible. A changed input can still leave a shorter
verified prefix available. The index version does not change the feature or label formulas.

### How a server bundle replays filings

Most of a bundle's time goes into replaying each issuer's filing history, which depends on that issuer alone. The
SDK uses this in three ways. They and the side process below give the output of a serial cold build byte for byte:

- `fundamental_states` keeps its frames in `cache_dir/derived/…` together with the issuers each one covers. A request
  for the same views reads the issuers that any earlier request derived and replays only the others, so the prospective
  day no longer repeats the work of the historical panel. Frames of other views are not reused: the concepts they load
  decide an issuer's fiscal calendar.
- `issuer_pool` shares the replay out to processes of 32 issuers a turn. While they derive the statement states, the
  build goes on with the groups that do not read statements. One core stays with the build, and each process needs
  700 MiB of what is left in the container (`memory.max`) and on the machine once the build has grown to 3 GiB and
  900 MiB stay free. With less room, a version that cannot be pickled, or a process that dies or cannot start, the
  build does the work itself. Nothing needs to be set, but a script of your own needs the usual
  `if __name__ == "__main__":`, since each process imports it again.
- `issuer_shelf` keeps what one replay of one issuer gave, under a name made of everything it follows from: the
  issuer's frozen fact rows, its split events, the request, and the code and library versions of the replay. Set
  `issuer_results_dir` on the client to share these results between datasets: the next weekly build then replays only
  the issuers that filed, were corrected or split. Without it each dataset keeps its own in `cache_dir`.
  `issuer_shelf.prune` deletes results that no build used for 30 days, and those of all but the last two releases.

What needs nothing that the build is still working on goes to one more process, `side_process`: the groups listed in
`feature_groups.STANDALONE_GROUPS`, which open the saved stores and write their parts, then the prospective day. The
process takes the last group of the recipe first, while the build comes from the front, and whatever it has not begun
when the build gets there is done by the build. It needs more than two cores and 1.75 GiB of the same memory. Where that
is not enough for both, as in a container of 8 GiB, the issuer processes go first and this one starts before the next
group once they are done. It knows only the built-in groups, so a build with groups of the caller's own does without
it, and so does a build inside a daemon process. A group that reads another group's part or the statement states does
not belong on that list.

Feature groups work on 256 assets at a time whenever a panel is wider than that, also for a single day.

### Memory of a training bundle build

What a build holds in memory does not grow with the number of securities where that can be avoided. The price table is
a file from the start. A feature that needs only a security's own history and the benchmark's is built for 255
securities at a time (`groups/blocks.py`, `@by_asset_blocks`), and the risk labels read their daily tables the same way.
On synthetic prices of 13,681 securities and 2,767 sessions each of these steps took 0.1 to 0.25 GiB above the loaded
store, where whole tables took 1.5 to 2.6 GiB. A new group that reads whole price channels takes the decorator too, or,
when it compares securities with each other, splits off the part that does not, as `peer_spillover` does. The values do
not depend on the block size: `tests/test_asset_blocks.py` compares them bit by bit.

### 2.11.3 Share count units and market value bounds

Each statement snapshot groups split-adjusted share counts by scale. Distinct period ends, agreement with income
per share and a majority of concepts at a shared end date break ties in that order. With equal support, neither
group rescales the other. A later report can resolve the tie only for subsequent snapshots.

Anchor values outside USD 1 million to 20 trillion are missing. At USD 50 billion and above, a value over 10,000
times positive 21-day average dollar volume (floor USD 100,000) is also missing. The next build uses new parts
while previously saved bundles remain readable.

### 2.11.2 Nested source changes and delisting coverage

The SDK hashes every Python module, including nested feature helpers, in relative path order. Local feature
parts and server bundles use that digest alongside the builder fingerprint. Existing parts rebuild on first use.
The default recipe and feature definitions are unchanged.

`source_coverage_placebo_audit` uses the first valid date in each row from `delisting_date`, `last_date`,
`exit_session` and `last_session`, then falls back to `listed_to` for an inactive asset. Each feature has a
`gate_status` of `passed`, `failed` or `unevaluable`. If either outcome class or all finite feature values are
missing, the AUC is undefined and the boolean `gate_passed` is false.

### 2.11.1 Server-cached prospective tail & strict bundle reuse

`build_server_training_bundle(..., prospective_next_session=...)` optionally pre-materializes the single final
prospective anchor on the server (reusing the in-memory price, fundamental and event stores)
into four compact Zstd shards (`prospective_tail_anchors.parquet`, `prospective_tail_x_tier1.parquet`,
`prospective_tail_labels.parquet`, `prospective_tail_raw_missing.parquet`) under `bundle.json["prospective_tail"]`
without changing any historical shard bytes. `build_tier1_features(..., preserve_columns=...)` aligns single-session
tails to the server bundle's exact column schema even when a sparse column is all-NaN on that day. Setting
`RESEARCH_DATASETS_REQUIRE_SERVER_BUNDLE=1` (or `require_server_bundle=True` on `Dataset.training` /
`load_training_bundle`) forbids any fallback to cold or tail local `materialize()` (raising
`DatasetError("TRAINING_BUNDLE_REQUIRED", ...)` immediately), and mismatched tails always raise
`DatasetError("TRAINING_BUNDLE_TAIL_MISMATCH", ...)` instead of silently discarding a verified server bundle.

A preloaded `MacroStore` must cover the same final decision as the requested calendar. Appending a final
anchor aligns the macro values to 06:00 New York on the supplied next session using only the frozen inputs.
The prospective tail carries that one `macro_row` in the order of `macro_columns`, so both fresh and cached
reads use it for the interactions and causal normalization. Historical shards and the cached base remain
unchanged. Older tails without this row require local recomputation or, in server-only mode, a fresh server
bundle. The SDK never fetches an extra session of prices or labels to supply this clock.

### 2.11.0 pandas 3

The SDK requires pandas 3.1 or later. pandas 3 stores text in a `str` column whose missing value is NaN, where pandas 2
kept objects holding None: family reads and feature frames now return text columns as `str`, and a fundamental
feature's text columns (status, raw value, provenance) are `str` even when every row is missing, so their dtype no
longer depends on the data. Datetime columns stay in nanoseconds (pandas 3 would infer seconds or microseconds from
the values). Cached anchors keep `asset_id` as objects, as materialization builds them. Values, recipes and operator
hashes are unchanged. Code that walks cells (`value is None`, `isinstance(value, str)`) should test
`pd.isna(value)`; `research_datasets.cells.object_cells(column)` gives a missing text cell back as None.

### 2.9.0 return panels, residual labels and causal splits

Everything below is opt-in. The default recipe, its SHA-256, prebuilt bundle files, the server bundle's column sets,
metadata and values, the builder source of every 2.8.4 feature group, and the columns of a view built without the new
arguments are unchanged from 2.8.4; a golden test pins them, with per-column value fingerprints on two synthetic
fixtures.

`view.daily_returns_panel(as_of=None, lookback_sessions=504, asset_ids=None, include_benchmark=True,
min_obs_ratio=0.70, yang_zhang_window=None)` and `daily_returns_panel(price_store, *, as_of, ...)` return a frozen
`DailyReturnsPanel`. `returns` is float64 `[T, M + 1]` from the store's `ret_1d`, with the benchmark in column 0 and
`sessions` ending on or before `as_of`; compounding it reproduces the total-return levels used by the labels. A
missing day or an invalid bar (including zero volume) is NaN with `valid_mask` false, never a zero. `coverage_ratio`
is the valid share per column; assets below `min_obs_ratio` move to `dropped_asset_ids`, but the benchmark is always
kept. `return_basis` names the basis of each column's values up to `as_of`: `total_return`, `vendor_adjusted`, or
`unavailable` when the column has no finite return in the window. The store picks one basis per asset over its whole
build horizon, so an asset whose total-return levels start after `as_of` has NaN (not vendor-adjusted) returns before
then and may be dropped for coverage. On a view, `as_of` cannot pass the view's own (`LEAKAGE_GUARD`) and the default
assets are the in-universe, non-benchmark names at the latest anchor session.

`yang_zhang_volatility(price_store, *, window=21, min_periods=None)` is a causal float64 `[N, T]` Yang-Zhang
volatility in daily units. The overnight term uses the adjusted `overnight_ret`; open-to-close, high and low terms use
same-day raw ratios, so splits do not move it. Windows with fewer than `min_periods` valid days (default
`max(10, ceil(0.8 * window))`) are NaN. `view.yang_zhang_at_anchors(window=21)` reads it at each row's signal session.

`ds.training(..., residual_horizons=(21, 63, 126))` (also `slice_training_view`) appends float32 columns for each
horizon `H` the bundle carries (`RESIDUAL_HORIZON_UNAVAILABLE` otherwise), computed on the client from the frozen
bundle:

- `h{H}_sector_beta_adj_return` and `h{H}_sector_beta_gauss_rank`: the beta-adjusted forward return minus the robust
  mean of its FF12 sector on the same signal session; sectors with fewer than five names use the whole cross-section.
- `h{H}_barra_resid_return` and `h{H}_barra_resid_gauss_rank`: the residual of one weighted least-squares fit per
  signal session on same-day exposures (Welch beta, size and volatility scores, FF12 dummies, no intercept) with
  `sqrt(market cap)` weights. Market caps outside `[1e6, MCAP_BOUND_USD]` (2e13 USD) count as missing.
- `h{H}_fwd_capm_resid_vol` and `h{H}_fwd_sector_resid_vol`: realized CAPM and sector-factor residual volatility over
  the label's own sessions.
- `capm_resid_vol_{H}d` and `sector_resid_vol_{H}d`: the same volatilities over the trailing `max(H, 63)` sessions
  ending at the signal session.

Volatilities are daily standard deviations multiplied by `sqrt(H)`. Forward columns follow the maturity masking of the
other forward labels, so rows whose label ends after the view's `as_of` are NaN; trailing columns stay populated.
`view.transform_state["residual_labels"]` records the version, horizons, weight basis, skipped sessions, fallback
rows and limitations: sectors come from SIC codes that may not be point in time, the risk-free rate is ignored, inputs
are float32 price channels, and assets without total-return levels use vendor-adjusted closes.

`causal_train_mask(anchors, labels, *, horizon, train_end, embargo_sessions=5)` keeps trainable rows whose
`h{H}_exit_session` plus the embargo ends by `train_end`, so each horizon gets its own purge.
`staggered_non_overlapping_folds(sessions, *, horizon_weeks)` splits sampled sessions into folds whose members are
`horizon_weeks` apart; with `horizon_sessions` and a `calendar` it also drops members closer than that many sessions.
`label_uniqueness_weights(anchors, labels, *, horizon, rows=None)` gives each row the average uniqueness of its label
among the same asset's overlapping labels; `rows` (a boolean mask or row indices) limits the rows that count, and the
others get 0. Views offer `causal_train_mask(horizon=..., train_end=...)`, `staggered_folds(horizon=...)` and
`label_uniqueness_weights(horizon=..., train_end=None, embargo_sessions=5, rows=None)`; with `train_end` only the
causal training rows count, so a walk-forward fit never reads label validity known after `train_end`. The functions are
also exported from `research_datasets.training`.

Two feature groups are new and off in the default recipe; enable them in a custom recipe:

- `insider_opportunistic` (`INSIDER_OPP_COLUMNS`, also
  `insider_opportunistic_features(version, candidates, *, time_policy, ...)`): each reporting owner is routine (a
  trade in the same calendar month in each of the three years before the decision year), opportunistic (a trade in
  each year, no common month) or unclassified, from open-market Form 4 trades public by the decision. Columns count
  opportunistic and routine buyers, C-suite buys, the buy value over market cap and the net ratio.
  `ins_opp_classifiable` is 1 only when insider source checks cover those three years, otherwise 0 with the other
  columns NaN; with insider history from 2015 Q3 the first classifiable decision year is 2019. Only reporting-owner
  CIKs and the officer flag are read; titles are matched by a pattern and never stored or returned.
- `embedding_peer_relative` (`emb_rel_*` and `emb_rel_n_peers`): an issuer's earnings surprise, selected 8-K events,
  margins, payout yield and filing text change minus the cosine-weighted mean of its peers, the issuers with an anchor
  in the same session whose latest point-in-time 10-K Item 1 embedding from the same `model_id` is closest
  (`top_k=10`, `min_cosine=0.25`). Peer values come from the already-verified parts of the source groups.

A group can declare `depends_on` (`FeatureGroupSpec.depends_on`) and read those groups' verified parts through
`GroupBuildContext.group_frame(name, columns)`; materialization orders enabled groups after their dependencies, a
dependent group's cache key includes theirs, and per-group build notes appear under the report's `group_reports` key.
`MCAP_BOUND_USD` (2e13) is exported as the shared market-cap bound.

Raw diagnostics are computed on request and never enter `X`, labels, anchors or a server bundle.
`raw_diagnostics(version, anchors, *, time_policy, columns=None, ...)` returns `RAW_DIAGNOSTIC_COLUMNS` for any
anchors; `time_policy` is required and must match the anchors'. The columns are the point-in-time issuer CIK, market
cap (NaN outside the plausible bounds), 21-session dollar volume, FF12 code (NaN when unknown), days to the next
estimated earnings date and its basis, NT-filing and non-reliance vetoes, `raw_fq_restated` and the 8-K semantic
`model_id` values of the last 90 days. A NaN veto is unknown, never a pass. `raw_fq_restated` is 1 when the latest
fiscal quarter visible at the decision has a value in force at the decision that differs from its first report; a
revision or revert published after the decision does not change it.

On a view, `raw_missing_mask(packed=False)` is the `[rows, columns]` missingness of `X` before ranking, scaling and
zero fill, and `raw_missing_summary()` gives each column's raw missing rate and basis: `exact`, `zero_heuristic`
(ranked columns of a server bundle, whose missing values were filled with exactly 0), `partial` (exact for some rows)
or `unavailable`. Binary columns never count a 0 as missing, and a forecast-only final anchor uses the same basis as
the historical rows. `pack_missing_mask` and `unpack_missing_mask` convert the packed form.
`view.raw_diagnostics(dataset=None, *, columns=None)` fills `BUNDLE_RAW_DIAGNOSTIC_COLUMNS` from the bundle alone; with
the dataset it computes the rest under the time policy the bundle was built with, and a dataset with another id raises
`RAW_DIAGNOSTICS_DATASET_MISMATCH`. Its report basis is `native` when every requested column was filled, otherwise
`legacy_partial`.

`diagnostics.ev8k_model_mix(version)` counts 8-K structured-event rows by filing year, extractor version and model
(`EV8K_MODEL_MIX_COLUMNS`, no filing content) and warns `EV8K_MULTI_EXTRACTOR` when an accession carries rows from more
than one extractor version.

### SEC clock contract (research-clock-v1)

The SEC filing date, public instant and decision rules are the Lean contract
[research-clock-v1](../../contracts/research-clock-v1/README.md), and `tests/test_clock_contract.py` runs every case it
exports (2014–2030) against `sec_filing_date_from_acceptance`, `sec_public`, `sec_public_fallback`, `public_clocks` and
`asof_join` on a frozen calendar. `us_federal_holidays` lists every weekday EDGAR closed in that range, including
days of mourning (2018-12-05, 2025-01-09) and closures by executive order (2014-12-26, 2018-12-24, 2019-12-24,
2020-12-24, 2024-12-24, 2025-12-24, 2025-12-26, 2026-12-24), and `nyse_holidays` adds NYSE's unscheduled closures
(2012-10-29/30, 2018-12-05, 2025-01-09). Both only matter where a row has no `filing_date` or a date lies outside the dataset's frozen
calendar; frozen data are unchanged. A new closure goes into the contract's `calendar.txt` first, and the test fails
until these helpers agree.

`clock_reads_test` holds the package to the same rule: `clock_reads.json` registers the functions that turn
`accepted_at` into the public instant and run the contract's cases (`release_features._sec_public_series` and
`materialize.PublicSecFilings._public`),
and its baseline lists the older reads that still compare raw acceptance (frozen feature-group builders among them;
`sec_clock: public` reads them on the public instant). A new read anywhere else fails; after removing one, lower the
baseline with `python3 ../../tools/clock-reads/check_clock_reads.py clock_reads.json --write-baseline`.

### 2.0 reading rules

- `time_policy` is required: `public_reconstructed` (training and live) or `observed_content` (audit).
- A row `(asset, signal session T)` is decided at 06:00 America/New_York on the entry session t. Information
  public at or before that instant is available; the event window is (06:00 on T, 06:00 on t]. SEC filings are
  public at max(acceptance, 06:00 America/New_York on the SEC filing date). `observed_content` also requires each
  capture by 09:00 America/New_York on t.
- Under `public_reconstructed`, event links come from each event's latest saved version (a later removal applies
  to the whole history) and coverage comes from saved check windows regardless of when they ran. Coverage labels:
  `checked`, `empty`, `read_complete` (countable), `mapping_missing` (identity could not prove the ticker or
  issuer), `not_listed`, `partial`, `unknown`; `{source}_coverage_basis` says `observed` or `reconstructed`.
  Counts are missing, never 0, unless every day of the window is countable.
- Count sources: `sec` (forms 8-K, 10-K, 10-Q, 6-K, 20-F and amendments; the latest named form decides),
  `alpaca_news` (articles of one story within 72 h count once per security, among the articles still linked to it),
  `finnhub_news`. Rows of unknown sources are skipped and counted in `run["skipped_sources"]`.
  `{source}_events_21d` sums 21 one-session windows (missing unless all are countable). `{source}_events_rank_21d`
  is the percentile of that sum among the universe's non-benchmark securities on the same signal session, for any
  selection (`run["rank_population"]` records the population). Pass `benchmark=` to `daily_features` to keep that
  security out of the ranking; `panel` and `prepare` exclude their benchmark automatically.
- Default quarterly columns omit operating cash flow, capex and free cash flow (10-Q cash flows are
  year-to-date); request them explicitly if needed.
- `ds.family(name, symbols, start, end, columns=...)` reads any registered family; `ds.family("events", ...)`
  filters events by security and date like `ds.events()`. A dataset that needs a newer SDK raises
  `CLIENT_TOO_OLD`; reinstall the SDK at the commit the console shows.
- `ds.prices()` (`bars`) carries each security's current catalogue `symbol` rather than its historical ticker on
  that session; join panels by `asset_id` and read `symbol_history` for historical ticker intervals.

### 2.0 modules and columns

- `research_datasets.clocks.Calendar(sessions, closes=None, next_session=None)` gives each session's decision
  instant (06:00 America/New_York); `clocks.public_clocks(frame, zones)` computes public instants in bulk;
  `Calendar(...).capture_deadline(i)` is 09:00 New York on session `i`.
- Event features per source `s`: `s_events_1d` (missing unless the window is countable and every event has a
  clock; old name `s_new_event_count`), `s_observed_events_1d` (old name `s_observed_new_event_count`),
  `s_events_5d`, `s_events_21d`, `s_events_63d`, `s_events_rank_21d`, `s_coverage`, `s_coverage_basis`,
  `s_clock_missing`, `s_public_clock_missing`, and per row `info_regime` (`observed`, `reconstructed`, `mixed`).
  Coverage columns are categorical.
- `daily_features(..., specs=[EventSpec(name, source, where={column: {...}}, items_any={...})])` (also
  `ds.daily_features`) replaces the default one-per-source counts. `where` filters a version attribute (a version
  without a value keeps its event's latest earlier value; `form` ignores "/A"), `items_any` keeps SEC filings listing
  any of the items. Versions without a filtered column are refused (`CAPABILITY_MISSING`). Coverage of a spec is the
  coverage of its source; the run record lists the specs under `parameters.event_specs`.
- `undatable_events` counts events without clock or date that link a selected security.
- `research_datasets.asof_join(samples, table, by=..., columns=[...])` joins the latest row available at or before
  each decision; evaluation-only families are refused. Clocks without a UTC offset are treated as missing, and
  categorical keys match.
- `run["code_sha256"]` = `research_datasets.code_digest()`, a digest over every SDK module; `daily_features` and
  `panel` provenance carry the same run record (package version, code digest, environment, limitations).
- `ds.event_observations(columns=[...])` reads only the listed columns the version has.

### Candidates and labels

- `ds.candidates(symbols=None, start=..., end=..., sampling="daily"|"weekly"|"monthly", universe="pit")` gives
  `(asset_id, signal_session)` rows with `decision_at` (06:00 New York on the entry session), `entry_session`,
  `label_start`, `in_universe` and `is_benchmark`. Weekly/monthly keep the last session of each completed week or
  month. Without symbols, benchmarks and non-common securities are left out. `next_session=` gives the last frozen
  session a live decision.
- Membership is monthly: a row is in the universe when the latest membership of its entry session's month says so
  (`universe="pit"` uses the manifest's `universe_rule.rule_version`, else `DEFAULT_UNIVERSE_RULE`
  (`"pit-largecap-v2"`); a rule version such as `"pit-liquid-v1"` picks another, which must exist in the version).
  Candidates, labels and panels record the applied rule in `attrs["parameters"]["universe_rule"]`.
  A month whose latest observation is a warm-up row is unknown (NA). Non-members are dropped unless
  `keep_non_members=True`.
- Live panels: when `next_session` falls in the month right after the last frozen membership month, its rows use
  that month and set `membership_carried` (the run record names the month). A later month is not carried: live
  rows have unknown membership (dropped unless `keep_non_members`) and the run record says so.
- `ds.forward_returns(...)`, `ds.panel(...)` and `prepare(...)` refuse a version without membership
  (`UNIVERSE_NOT_PIT`); `allow_static_universe=True` accepts the frozen securities and records
  `universe_basis="static"` (survivorship-biased). `forward_returns(candidates)` labels under the candidates'
  universe rule; passing another `universe` raises.
- Labels run from the entry session's open to the close H sessions after the signal, for any H (default horizons
  5, 21, 63, 126). With `daily_returns` they are total returns (`return_basis="total_return"`), else vendor-adjusted.
  Interior sessions without a close are counted (`interior_missing_sessions`); a missing entry or exit price masks the
  label. An exit inside the window ends the security's leg at its terminal value: cash is held flat, stock follows
  the successor when it is frozen (else flat, `post_exit_basis="cash_proxy"`); a cash-and-stock exit without a usable
  cash amount is held flat and unreliable. The benchmark leg spans the whole window. Exits without a stored value use
  `terminal_policy`, keyed by exit type (`cash_merger`, `stock_merger`, `stock_and_cash_merger`, `worthless`,
  `performance`, `merger_terms_unknown`, `unknown`): performance delistings -30 % from the last close by default,
  unknown exits masked as `terminal_unknown`. Assumed values set `return_reliable=False`.
- `trainable_{H}d` = both legs valid, a universe member, a known exit value and no disputed session in the window;
  `disputed_sessions` counts disputed sessions of the asset, of the successor it follows after an exit and of the
  benchmark. Run records count each mask (`masks`; `masks.not_in_universe` includes rows dropped before labelling)
  and record `label_overlap` (H over the sampling step).
- `prepare(..., train_end=..., validation_end=..., embargo_sessions=E)` purges rows whose label ends at or after the
  next split's first decision and embargoes the E sessions before it. `split_membership` purges every split against
  all later splits (an empty validation split still protects the test period) and accepts ISO date strings;
  `prepare` refuses splits the point-in-time filter leaves empty.
- `neutralize=["size"]` (or a samples column / universe field) adds `excess_return_{H}d_{group}`, demeaned within
  signal session and group over trainable non-benchmark rows (session mean below five members). Neutralizing by a
  universe field adds a limitation: the field is current, not point-in-time.

### 2.0.0

- Fundamental joins (`fundamental_features`, `fundamental_ratios`, `prepare_fundamental_features`,
  `prepare_fundamental_ratios`) evaluate each decision against an index of the facts' availability intervals; the
  values, statuses and provenance are those of the per-row join. SEC facts are public at max(acceptance, 06:00
  America/New_York on the SEC filing date). `provenance=False` returns only `{metric}_value` and a categorical
  `{metric}_status` (ratios: values and categorical statuses).
- `panel(...)` fundamental and ratio columns are value and categorical status by default;
  `provenance_columns=True` adds the selected facts' provenance and the ratio inputs.
- `tests/bench_panel.py` times event features, fundamentals and weekly/daily panels on synthetic data
  (`python -m tests.bench_panel [securities] [sessions]`).

### 2.1.0

- Derived point-in-time fundamentals (`ds.fundamental_states`, `ds.derived_fundamentals`, `ds.fiscal_quarters`,
  `ds.fundamental_factors`): single fiscal quarters (`_q`, derived from 3-month, YTD differences, or annual minus 9-month
  filings), trailing twelve months (`_ttm`), fiscal-year (`_fy`), point-in-time instant (`_inst`), and 52/53-week YoY
  growth (`_yoy`), with concept-specific staleness flags and quality/leverage/cash-flow factors. `ds.panel(...)` defaults
  to `fundamentals="derived"` (`"legacy"` retains the 2.0 per-period selector; `"none"` omits fundamental and ratio
  blocks).
- Valuation and industry (`ds.valuation`, `ds.industry`): issuer-level and security-level market value (resolving
  multi-class issuers via `share_classes` when available), enterprise value, and book/earnings/FCF/sales/EBITDA yields;
  SIC division, major group, and Fama-French 12 classification (`sic_pit=False` flags non-PIT SIC metadata; supported in
  `neutralize=["ff12"]`).
- Valuation intervals crossing a stock dividend with an unknown share ratio use a factor of 1 for that action and
  flag market value as `split_unverified`. In `actions-v1` freezes, positive fractional rates below 1 keep their
  stored ratios, and rates of 1 or more or missing rates are unverified. An unverified issuer market value leaves
  `buyback_authorized_365d_to_mcap` missing when the market-cap status is supplied.
- Corporate actions and total-return families (`ds.corporate_actions`, `ds.total_returns`, `ds.return_reconciliation`)
  plus issuer metadata (`ds.issuer_profiles`, `ds.share_classes`, `ds.share_class_checks`).
- Typed SEC filing events and earnings features (`ds.sec_event_specs`, `typed_event_features`,
  `ds.earnings_announcements`, `earnings_features`, `sue_features`, `ds.earnings_calendar(asof=...)`,
  `label_announcement_flags`): manifest-driven SEC event kind counts and bulk-filer guards (`sec_kind_*`), point-in-time
  earnings timing and volume-confirmed abnormal returns (`earn_*`), split-invariant seasonal-random-walk SUE
  (`earn_sue_*`), and ex-post label window diagnostics (`label_has_earnings_{H}d`, `label_primary_earnings_{H}d`).
- Calendar holiday and half-day helpers (`us_federal_holidays`, `nyse_holidays`, `nyse_early_closes`,
  `is_sec_business_day`, `next_sec_business_day`, `sec_public_fallback`) provide deterministic SEC business-day and NYSE
  13:00 early-close rules when a manifest omits explicit close times.

### 2.2.0

- Reference and alternative feature builders (`extra_features`, `ds.extra_features`, and per-group functions
  `reference_features`, `market_etf_features`, `insider_features`, `short_interest_features`, `text_change_features`,
  and opt-in `borrow_features`) align to candidate decisions at 06:00 America/New_York under `time_policy`:
  - `reference`: `ref_rf_3m`, `ref_term_10y_3m`, `ref_term_10y_2y`, `ref_real_10y`, `ref_breakeven_10y`,
    `ref_credit_baa`, `ref_vix`, `ref_vix_term`, `ref_d10y_21d`, `ref_dvix_21d`, `ref_usd_ret_21d`, `ref_oil_ret_21d`,
    `ref_age_days` (one-session publication lag; inputs older than 10 calendar days become `NaN`).
  - `market_etf`: `etf_mkt_ret_21d`, `etf_mkt_ret_63d`, `etf_size_ret_63d`, `etf_breadth_ret_63d`, `etf_value_ret_63d`
    from frozen total-return or adjusted closes through signal session T across `REFERENCE_ETFS`.
  - `insider`: Form 4 open-market purchase/sale counts, dollar totals, net ratios, market-cap-scaled net value, officer
    purchase flags (`ins_*_{90d,180d}`), and `ins_coverage` (`covered` requires at least 95 % weekday check coverage).
  - `short_interest`: `si_shares`, `si_days_to_cover`, `si_pct_shares`, `si_change`, `si_age_sessions`,
    `si_split_flag`, and `si_coverage` (`covered`, `stale`, `unlinked`, `before_archive`; unverified symbol links are
    excluded unless `allow_unverified_links=True`).
  - `text_change`: year-over-year 10-K/10-Q similarity and length-change features (`txt_sim_full`, `txt_jac_full`,
    `txt_sim_rf`, `txt_sim_mdna`, `txt_len_change_full`, `txt_age_days`, `txt_form`, `txt_status`, `txt_sim_full_10k`).
  - `borrow` (opt-in, excluded from `DEFAULT_EXTRA_GROUPS`): `brw_shortable`, `brw_easy_to_borrow`, `brw_observed`
    within a 3-day observation window.
  - `ranks=True` adds cross-sectional session percentiles (`_rank`) over in-universe non-benchmark rows for
    `si_pct_shares`, `si_days_to_cover`, `ins_net_ratio_180d`, and `txt_sim_full`. Missing families produce no columns
    and are listed in `df.attrs["extra_missing"]`.
- `panel(..., include_extra=True)` (and `ds.panel`) accepts `bool` or a sequence from `EXTRA_GROUPS`, wires derived
  share counts and issuer market value into `extra_features`, records `provenance["extra"]`, and adds zero columns on
  dataset versions without extra families.
- Evaluation helpers: `factor_matrix` (`ds.factor_matrix`) pivots `factor_returns` into a `date x factor` table while
  `asof_join` refuses `evaluation_only` families; `risk_free_daily` (`ds.risk_free_daily`) compounds
  `(1 + y/100)^(1/252) - 1` at each session's 06:00 America/New_York decision instant.
- Universe readers and reused-symbol resolution: `ds.universe_membership(rule_version=None)`, `ds.delistings()`, and
  `ds.index_holdings()` read frozen universe and exit tables; when a reused ticker matches multiple securities and
  exactly one is `active`, `ds.resolve()` emits a `UserWarning` and selects the active holder (zero or multiple active
  matches still raise `SYMBOL_AMBIGUOUS`).

### 2.3.0

- Earnings-release document and structured extraction families (`release_documents`, `extraction_results`,
  `extraction_facts`) join `FAMILY_SPECS` and `Dataset` (`ds.release_documents`, `ds.extraction_results`,
  `ds.extraction_facts`), keyed by CIK with `accepted_at` / `recorded_at` partition clocks.
- `release_features` (`ds.release_features`) builds point-in-time release headline, guidance, buyback, and dividend
  features (`RELEASE_COLUMNS`) from `validation_status == "valid"` facts of one explicit `extractor_version`
  (defaulting to `manifest["extraction"]["default_extractor_version"]`). When no `extractor_version` is active or the
  release families are absent, zero columns are emitted.
- `release_revenue_yoy` uses GAAP revenue and a validated reported quarter end. Under `public_reconstructed`, the
  quarter end can also come from a frozen periodic report matched to the same release accession and public by the
  decision. The comparison uses the first-known, same-currency revenue of the unique quarter ending within seven
  days of the prior-year anniversary.
  `observed_content` requires the validated quarter end in the extraction fact. `release_eps_sue_rw` is reserved
  and stays missing until the reader can verify comparable per-share bases.
- `panel(..., include_release=False)` keeps release extraction features off by default, and accepts `True` (the
  manifest's default extractor version) or an explicit `extractor_version` string.

### 2.3.1

- `DEFAULT_UNIVERSE_RULE` is `"pit-largecap-v2"`. `universe="pit"` still prefers the manifest's
  `universe_rule.rule_version`, so a version that exports v2 and v1 rows uses v2 for candidates, labels and the
  `not_in_universe` masks. `panel(...)` also sets `attrs["parameters"]` (the run record's parameters), so
  `attrs["parameters"]["universe_rule"]` names the applied rule on candidates, labels and panels alike. Only the
  rule `universe="pit"` resolves to may lack membership rows; any other rule version (now including the default when
  the manifest names a different rule) must have rows or be listed in `export_rules`.
- Derived fundamentals no longer label a decision without a state as `not_yet_available` because the frozen history
  holds a later state for that issuer: that label revealed a later filing to an earlier decision (and, through
  valuation, could switch `net_payout_yield` between a value and missing). Such rows are `metric_missing` (or
  `not_captured`); derived values were not affected. The legacy engine (`fundamental_features`,
  `fundamental_ratios`, `panel(fundamentals="legacy")`) had the same status leak and now also reports
  `metric_missing` before the first available version; its values were not affected.
- `tests/test_fundamentals_truncation.py` reads random fact histories (restated comparatives, amendments, corrected
  and retracted observations, YTD-only cash flows, twelve-week interims, annual-only and late first filers) in full
  and without the facts available after a cutoff; derived fundamentals, factors and valuation decided at or before the
  cutoff must be identical under both time policies. Besides random cutoffs it cuts one nanosecond before facts that
  become available later on a decision day than its 06:00 decision, where a look-ahead window shorter than a day
  would show.

### 2.4.0

- Reads release format v4 (`client_min_version` `"2.4.0"`; older SDKs refuse it with `CLIENT_TOO_OLD`). Releases
  written before v4 read exactly as with 2.3.1.
- New family schema versions drop hash and surrogate columns: `fundamentals` 2 (`observation_id`, `content_hash`,
  `fact_id`), `event_observations` 3 (`observation_id`, `content_hash`; `title`, `summary`, `source_url` move to the
  new family `event_text`), `news_versions` 2 (`version_id`), `universe_membership` 2 (`observation_id`,
  `inputs_hash`), `delistings`, `earnings_observations`, `issuer_profiles`, `share_classes` 2 (`observation_id`,
  `content_hash`) and `security_history` 2 (`observation_id`).
- The manifest's `derived_columns` names a column the reader rebuilds from its own row:
  `{"fundamentals": {"fact_id": "sha256-json-v1"}}` is the SHA-256 of `json.dumps([cik, taxonomy, tag, unit,
  period_start, period_end, accession], separators=(",", ":"))`, and `{"news_versions": {"version_id":
  "sha256-pipe-v1"}}` the SHA-256 of `event_id|provider_updated_at|headline_sha256|summary_sha256`.
  `fundamentals()`, `iter_fundamentals()` and `family()` add the column first, where older releases store it. A
  stored column always wins; an unknown formula raises `INTEGRITY`, and so does a `fundamentals` family that neither
  stores `fact_id` nor names its formula.
- `ds.event_observations(..., with_text=True)` (or `columns` naming `title`, `summary` or `source_url`) adds the
  text of each version from `event_text`: the row of the same `event_uid` with the largest `observation_sequence`
  at or before the version's. Text columns come last; the panel's projected read never loads text. From schema 3
  each text column is stored or moved to `event_text`; text that is neither, or any other `relocated_columns`
  entry, raises `INTEGRITY`.
- A release written with a `profile` (`training`, `full`, `scratch`) lists every family it wrote. Reading any other
  family through `family()`, a family reader or `ds.events()` raises `CAPABILITY_MISSING` ("not in profile
  training"); releases without a profile keep the old behaviour (`ds.events()` returns an empty frame when there are
  no events). Feature builders that use a family only when present (extra feature groups, release features) still
  leave its columns out: they name it in `attrs["extra_missing"]` / `attrs["release_missing"]`, and the panel lists
  the extra families it found in `provenance.extra.families_present`.
- `audit()` checks `(fact_id, observation_sequence)` and reads `observation_id` only when present; without it
  `summary["observation_id_unique"]` reports the natural key.
- A warm derived-state cache (`cache_dir/derived/…`) now returns exactly the frame a cold run computes. Before, its
  text and date columns came back with Parquet dtypes and `pd.NA` for missing dates, so `fundamental_states()` and
  `derived_fundamentals(..., provenance=True)` differed between a first and a repeated run; values were not
  affected.

### 2.5.0

- Untruncated multi-clock `Stores` (`Anchors`, `PriceStore`, restatement-proof CSR `FundStore`, CSR `EventStore` with
  `reaction_1d_ready` and `reaction_3d_ready` masks, and `MacroStore`) align each sample `(asset_id, signal_session)`
  without truncating sequence length or overwriting restated fiscal periods.
- Pluggable feature registry (`@register_feature_group`, `FEATURE_GROUPS`, `FeatureGroupSpec`, `GroupBuildContext`,
  `group_columns`) organizes the feature groups across price dynamics, point-in-time fundamentals, valuation,
  earnings PEAD/SUE, typed SEC events, decaying news intensity, macro regimes, insider flow, short interest, filing text
  change, and release guidance extractions.
- Declarative YAML training recipes (`default_training_recipe.yaml`, `validate_recipe`, `audit_features`,
  `materialize`) compile projected feature matrices (`X`, optional `y`, `Anchors`, `Stores`, `bridge_columns`, and
  provenance report with `anchor_order_sha256` verification) with incremental per-group Parquet caching (`Dataset.materialize(...)`
  / `Dataset.recipe_yaml(...)`) and offline archive loading (`load_local`, `LocalClient`).

### 2.6.0

- `FundStore` now drives `IssuerStateMachine` directly across all duration and balance-sheet channels, fixing concept
  mappings (`eps_diluted`, `equity_parent`, `shares_outstanding_cover`), deriving Q2–Q4 quarters (including `FY - Q1..Q3`
  Q4 derivation), and applying causal point-in-time split adjustments to per-share and share-count channels.
- `EventStore` switches SEC events to the manifest's fine-grained `event_kinds`, records `event_date_ordinals`, excludes news
  sources (`alpaca_news`, `finnhub_news`) by default (`include_news=False`), fixes the 1-session post-event reaction
  offset with market-adjusted benchmark residuals, and scopes `extraction_facts` by `default_extractor_version` and
  verified date-bounded `issuer_history` intervals.
- `PriceStore` adds dual quality masks (`bar_invalid`, `bar_extreme`) plus split-safe `log_dollar_volume`,
  `hl_range_ratio`, and `open_close_ratio` channels; `MacroStore` appends raw causal FRED level columns and daily
  reference ETF/gold return channels.
- `labels.py` adds Welch 252-day slope-winsorized beta (`welch_beta_252d`), 63-day cross-sectionally floored residual
  volatility (`residual_vol_63d`), `gauss_rank_cross_section`, and `attach_risk_adjusted_labels` (real `DTB3`/`DGS3MO`
  risk-free rate plus cutoff-clamped dense forward risk targets).
- Registers three new feature groups (`peer_spillover`, `sec_shock_interaction`, `macro_sensitivity_crisis`), disables
  `news_intensity` in `default_training_recipe.yaml`, extends momentum windows to `504` sessions and horizons to
  `[5, 10, 21, 63, 126]`, and adds optional `max_date` physical cutoff enforcement (`Stores.assert_cutoff`) and
  dual-class same-CIK deduplication (`deduplicate_issuers=True`) to `materialize(...)`.
