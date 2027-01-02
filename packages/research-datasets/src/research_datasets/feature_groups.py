"""Plugin feature-group registry and shared build context."""

from __future__ import annotations

import functools
import gc
import hashlib
import inspect
import json
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

import numpy as np
import pandas as pd
import pyarrow as pa

from . import candidates as _candidates
from . import fundamentals_derived as _fund
from . import sec_events as _sec_events
from .constants import KEYS
from .price_reader import projected_prices as _project_prices
from .provenance import code_digest
from .release_features import default_extractor_version as _default_extractor_version
from .stores import Stores
from .valuation import valuation as _valuation_fn


@dataclass(frozen=True)
class FeatureGroupSpec:
    """Registered declarative feature group."""

    name: str
    builder: Callable[[GroupBuildContext, Mapping[str, Any]], pd.DataFrame]
    columns: tuple[str, ...] = ()
    dynamic_columns_fn: Callable[[Mapping[str, Any]], tuple[str, ...]] | None = None
    default_params: Mapping[str, Any] = field(default_factory=dict)
    description: str = ""
    # Groups whose verified parts this group reads through ``GroupBuildContext.group_frame``.
    depends_on: tuple[str, ...] = ()

    def resolve_columns(self, params: Mapping[str, Any]) -> tuple[str, ...]:
        merged = {**self.default_params, **params}
        if self.dynamic_columns_fn is not None:
            return tuple(self.dynamic_columns_fn(merged))
        return self.columns

    def operator_hash(self, params: Mapping[str, Any]) -> str:
        """Both local parts and server bundles depend on helpers outside the registered builder."""
        return hashlib.sha256(f"{self.builder_hash(params)}:{code_digest()}".encode()).hexdigest()

    def builder_hash(self, params: Mapping[str, Any]) -> str:
        """The original builder and parameter fingerprint used by the frozen feature contract."""
        try:
            src = inspect.getsource(self.builder)
        except OSError:
            src = self.builder.__name__
        payload = json.dumps(
            {
                "name": self.name,
                "params": dict(sorted(params.items())),
                "cols": list(self.resolve_columns(params)),
                "src": hashlib.sha256(src.encode("utf-8")).hexdigest()[:16],
            },
            sort_keys=True,
            default=str,
        )
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()


FEATURE_GROUPS: dict[str, FeatureGroupSpec] = {}
_BUILT_IN: dict[str, FeatureGroupSpec] = {}


# Groups that another one computes too, to blend them in.
_BLENDED_IN = frozenset({"embedding_peer_spillover"})


def _once_in_context(
    name: str, builder: Callable[[GroupBuildContext, Mapping[str, Any]], pd.DataFrame], defaults: Mapping[str, Any]
) -> Callable[[GroupBuildContext, Mapping[str, Any]], pd.DataFrame]:
    @functools.wraps(builder)
    def built(ctx: GroupBuildContext, params: Mapping[str, Any]) -> pd.DataFrame:
        # A parameter that starts with an underscore only tells parts apart; no builder reads it.
        read = {key: value for key, value in {**defaults, **params}.items() if not key.startswith("_")}
        key = f"{name} {json.dumps(read, sort_keys=True, default=str)}"
        if key not in ctx.built_once:
            ctx.built_once[key] = builder(ctx, params)
        return ctx.built_once[key]

    return built


def register_feature_group(
    name: str,
    *,
    columns: Sequence[str] = (),
    dynamic_columns_fn: Callable[[Mapping[str, Any]], tuple[str, ...]] | None = None,
    default_params: Mapping[str, Any] | None = None,
    description: str = "",
    depends_on: Sequence[str] = (),
) -> Callable[
    [Callable[[GroupBuildContext, Mapping[str, Any]], pd.DataFrame]],
    Callable[[GroupBuildContext, Mapping[str, Any]], pd.DataFrame],
]:
    """Register a standalone feature group builder into ``FEATURE_GROUPS``."""

    def _decorator(
        fn: Callable[[GroupBuildContext, Mapping[str, Any]], pd.DataFrame],
    ) -> Callable[[GroupBuildContext, Mapping[str, Any]], pd.DataFrame]:
        if name in _BLENDED_IN:
            fn = _once_in_context(name, fn, dict(default_params or {}))
        FEATURE_GROUPS[name] = FeatureGroupSpec(
            name=name,
            builder=fn,
            columns=tuple(columns),
            dynamic_columns_fn=dynamic_columns_fn,
            default_params=dict(default_params or {}),
            description=description,
            depends_on=tuple(depends_on),
        )
        return fn

    return _decorator


def ensure_builtin_groups_loaded() -> None:
    """Import built-in group modules so ``FEATURE_GROUPS`` is fully populated."""
    from . import groups as _groups  # noqa: F401

    if not _BUILT_IN:
        _BUILT_IN.update(FEATURE_GROUPS)


def all_built_in(names: Iterable[str]) -> bool:
    """Whether a process that only imports the package has the same groups under these names.

    A caller may have registered groups of its own, also in the place of a built-in one.
    """
    return all(name in _BUILT_IN and FEATURE_GROUPS.get(name) is _BUILT_IN[name] for name in names)


def group_columns(name: str, params: Mapping[str, Any] | None = None) -> tuple[str, ...]:
    """Return declared output columns for registered group ``name``."""
    ensure_builtin_groups_loaded()
    spec = FEATURE_GROUPS[name]
    return spec.resolve_columns(params or {})


# Groups that read the joined statement views, and those that only need shares and market value from them.
DERIVED_GROUPS = frozenset({"fundamentals_pit", "fundamental_quality", "valuation_dynamic"})
MCAP_GROUPS = frozenset(
    {
        "insider_flow",
        "insider_opportunistic",
        "short_interest",
        "llm_release_guidance",
        "extraction_signals",
    }
)


# Long ones that read neither of these nor another group's part, in the order in which a second process takes them:
# the last in the recipe first, so that it meets the caller coming from the front as late as possible.
STANDALONE_GROUPS = (
    "llm_filing_semantics",
    "embedding_peer_spillover",
    "stock_macro_interactions",
    "macro_sensitivity_crisis",
    "sec_shock_interaction",
    "peer_spillover",
)


class GroupBuildContext:
    """Lazily cached shared inputs across feature groups for one materialize run."""

    def __init__(
        self,
        *,
        version: Any,
        stores: Stores,
        time_policy: str,
        benchmark_id: str | None = None,
        horizons: tuple[int, ...] = (5, 21, 63, 126),
    ) -> None:
        self.version = version
        self.stores = stores
        self.time_policy = time_policy
        self.benchmark_id = benchmark_id
        self.horizons = tuple(horizons)
        self.families = _candidates.families(version)
        self.calendar = (
            _candidates.calendar(version, stores.prices.sessions)
            if stores.prices.sessions
            else _candidates.calendar(version, version.calendar)
        )
        self._samples_cache: pd.DataFrame | None = None
        self._cik_cache: pd.Series | None = None
        self._shares_cache: pd.Series | None = None
        self._mcap_cache: pd.Series | None = None
        self._derived_cache: dict[tuple[Any, ...], pd.DataFrame] = {}
        self._batches_cache: dict[int, list[tuple[list[str], np.ndarray]]] = {}
        # The parts of _BLENDED_IN, for the second time they are asked for.
        self.built_once: dict[str, pd.DataFrame] = {}
        # Group diagnostics surfaced in the materialize report (only when a group writes one).
        self.report: dict[str, Any] = {}
        # Set by materialize: reads an already-verified part of a built group, or None.
        self.part_reader: Callable[[str, Sequence[str]], pd.DataFrame | None] | None = None

    def group_frame(self, name: str, columns: Sequence[str]) -> pd.DataFrame:
        """Columns of an already-built group's verified part, aligned to ``samples``.

        A dependency that is not enabled in the recipe (or not built yet) yields all-NaN
        columns and is recorded in ``report["missing_dependencies"]``.
        """
        cols = list(dict.fromkeys(map(str, columns)))
        frame = self.part_reader(name, cols) if self.part_reader is not None else None
        index = self.samples.index
        if frame is None:
            missing = self.report.setdefault("missing_dependencies", [])
            if name not in missing:
                missing.append(name)
            return pd.DataFrame(
                {c: np.full(len(index), np.nan, dtype=np.float32) for c in cols},
                index=index,
            )
        out: dict[str, np.ndarray] = {}
        for c in cols:
            out[c] = (
                pd.to_numeric(frame[c], errors="coerce").to_numpy(dtype=np.float32)
                if c in frame.columns
                else np.full(len(index), np.nan, dtype=np.float32)
            )
        return pd.DataFrame(out, index=index)

    @property
    def samples(self) -> pd.DataFrame:
        if self._samples_cache is None:
            af = self.stores.anchors.frame
            self._samples_cache = af[[*KEYS, "decision_at"]].copy()
        return self._samples_cache

    def asset_batches(self, *, batch_size: int = 256) -> list[tuple[list[str], np.ndarray]]:
        """Group sample row positions into CIK-coherent asset batches on wide panels."""
        key = int(batch_size)
        if key not in self._batches_cache:
            samples = self.samples
            aids = samples["asset_id"].astype(str).tolist()
            by_asset: dict[str, list[int]] = {}
            for idx, aid in enumerate(aids):
                by_asset.setdefault(aid, []).append(idx)
            unique_assets = list(by_asset)
            if len(unique_assets) <= batch_size:
                self._batches_cache[key] = [(unique_assets, np.arange(len(samples), dtype=np.int64))]
            else:
                cik_map: dict[str, str] = {}
                for rec in _candidates.records(self.version.universe):
                    aid_u = str(rec.get("asset_id") or "")
                    cik_u = str(rec.get("cik") or "").strip()
                    if aid_u and cik_u:
                        cik_map[aid_u] = cik_u.zfill(10)
                # Group share-class siblings of the same CIK so valuation issuer mcap is exact.
                cik_groups: dict[str, list[str]] = {}
                for aid in sorted(unique_assets, key=lambda a: (cik_map.get(a, "9999999999"), a)):
                    gkey = cik_map.get(aid) or f"asset:{aid}"
                    cik_groups.setdefault(gkey, []).append(aid)

                batches: list[tuple[list[str], np.ndarray]] = []
                cur_assets: list[str] = []
                for members in cik_groups.values():
                    if cur_assets and len(cur_assets) + len(members) > batch_size:
                        pos = np.concatenate([np.asarray(by_asset[a], dtype=np.int64) for a in cur_assets])
                        pos.sort()
                        batches.append((cur_assets, pos))
                        cur_assets = []
                    cur_assets.extend(members)
                if cur_assets:
                    pos = np.concatenate([np.asarray(by_asset[a], dtype=np.int64) for a in cur_assets])
                    pos.sort()
                    batches.append((cur_assets, pos))
                self._batches_cache[key] = batches
        return self._batches_cache[key]

    @property
    def ciks(self) -> pd.Series:
        if self._cik_cache is None:
            af = self.stores.anchors.frame
            self._cik_cache = _fund.cik_at(
                self.version,
                af["asset_id"].astype(str).tolist(),
                af["signal_session"].tolist(),
            )
        return self._cik_cache

    def derived_fundamentals(self, *, stale_days: int = 180) -> pd.DataFrame:
        key = (int(stale_days),)
        if key not in self._derived_cache:
            stale_map = {
                "q": int(stale_days),
                "i": int(stale_days),
                "ttm": int(stale_days),
                "fy": max(460, int(stale_days)),
            }
            samples = self.samples
            # Group into CIK-ordered ~256-asset batches on large panels so raw SEC
            # FactVersion/StateRow working sets stay bounded (< 300 MB) and each batch
            # reads a nearly disjoint slice of CIK-indexed fundamentals Parquet parts.
            # One day of a wide universe has few rows but the filings of every issuer, so the
            # number of assets counts too; only large panels keep ages in 32 bit.
            wide = len(samples) > 100_000 or samples["asset_id"].nunique() > 256
            if wide and "fundamentals" in self.families:
                aids = samples["asset_id"].astype(str).tolist()
                by_asset: dict[str, list[int]] = {}
                for idx_r, aid in enumerate(aids):
                    by_asset.setdefault(aid, []).append(idx_r)
                cik_map: dict[str, str] = {}
                for rec in _candidates.records(self.version.universe):
                    aid_u = str(rec.get("asset_id") or "")
                    cik_u = str(rec.get("cik") or "").strip().zfill(10)
                    if aid_u:
                        cik_map[aid_u] = cik_u
                ordered_assets = sorted(by_asset, key=lambda a: (cik_map.get(a, "9999999999"), a))
                batch_sz = 256
                chunks: list[pd.DataFrame] = []
                for i in range(0, len(ordered_assets), batch_sz):
                    sub_assets = ordered_assets[i : i + batch_sz]
                    pos = np.concatenate([np.asarray(by_asset[a], dtype=np.int64) for a in sub_assets])
                    pos.sort()
                    sub_d = _fund.derived_fundamentals(
                        self.version,
                        samples.iloc[pos],
                        time_policy=self.time_policy,
                        stale_after_days=stale_map,
                        provenance=False,
                    )
                    for col_n in sub_d.columns:
                        if len(samples) > 100_000 and col_n.endswith("_age_days"):
                            sub_d[col_n] = sub_d[col_n].astype(np.float32)
                    chunks.append(sub_d)
                    if hasattr(self.version, "clear_cache"):
                        self.version.clear_cache()
                    gc.collect()
                    pa.default_memory_pool().release_unused()
                df = pd.concat(chunks, axis=0).reindex(samples.index)
                del chunks
                gc.collect()
            else:
                df = _fund.derived_fundamentals(
                    self.version,
                    samples,
                    time_policy=self.time_policy,
                    stale_after_days=stale_map,
                    provenance=False,
                )
            self._derived_cache[key] = df
            if "shares_outstanding_i_value" in df.columns:
                self._shares_cache = pd.to_numeric(df["shares_outstanding_i_value"], errors="coerce").astype(np.float32)
        return self._derived_cache[key]

    def set_mcap_cache(self, values: np.ndarray) -> None:
        if self._mcap_cache is None:
            self._mcap_cache = pd.Series(
                np.asarray(values, dtype=np.float32),
                index=self.samples.index,
            )

    def release_derived_if_unused(self, remaining_groups: set[str]) -> None:
        """Drop large derived DataFrame once no remaining group reads it directly."""
        if not self._derived_cache:
            return
        if remaining_groups & DERIVED_GROUPS:
            return
        if remaining_groups & MCAP_GROUPS:
            self.shares_and_mcap()
        self._derived_cache.clear()
        gc.collect()

    def shares_and_mcap(self) -> pd.DataFrame | None:
        if self._mcap_cache is None and "fundamentals" in self.families:
            derived = self.derived_fundamentals()
            if "shares_outstanding_i_value" in derived.columns and self._shares_cache is None:
                self._shares_cache = pd.to_numeric(derived["shares_outstanding_i_value"], errors="coerce").astype(
                    np.float32
                )
            samples = self.samples
            mcap_arr = np.full(len(samples), np.nan, dtype=np.float32)
            for _sub_assets, pos in self.asset_batches():
                val = _valuation_fn(
                    self.version,
                    samples.iloc[pos],
                    derived.iloc[pos],
                    time_policy=self.time_policy,
                    provenance=False,
                )
                if "market_cap_issuer_value" in val.columns:
                    mcap_arr[pos] = pd.to_numeric(val["market_cap_issuer_value"], errors="coerce").to_numpy(
                        dtype=np.float32
                    )
                del val
            self._mcap_cache = pd.Series(mcap_arr, index=samples.index)
        cols: dict[str, Any] = {}
        if self._shares_cache is not None:
            cols["shares_outstanding_value"] = self._shares_cache.to_numpy(dtype=np.float32, copy=False)
        if self._mcap_cache is not None:
            cols["market_cap_issuer_value"] = self._mcap_cache.to_numpy(dtype=np.float32, copy=False)
        return pd.DataFrame(cols, index=self.samples.index) if cols else None

    def release_extractor_version(self) -> str | None:
        return _default_extractor_version(self.version)

    def sec_vocab(self) -> tuple[_sec_events.EventSpec, ...]:
        if (
            "event_observations" in self.families
            and isinstance(self.version.manifest.get("sec_event_kinds"), Mapping)
            and self.version.manifest.get("sec_event_kinds")
        ):
            return _sec_events.sec_event_specs(self.version)
        return ()

    def price_frame_close(self, asset_ids: Sequence[str], *, adjusted: bool) -> pd.DataFrame:
        return _project_prices(
            self.version,
            list(dict.fromkeys(asset_ids)),
            adjusted=adjusted,
            fields=("close",),
        )
