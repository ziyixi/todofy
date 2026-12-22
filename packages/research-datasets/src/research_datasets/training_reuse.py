"""Content-addressed whole-bundle and temporal-prefix shard reuse for server training bundles.

Enables consecutive dataset freezes to reuse verified historical ``x_tier1`` and ``labels``
rows whenever all causal inputs up through a historical ``signal_session`` cutoff are
cryptographically identical, streaming a bounded-memory 2-way merge that guarantees
bit-for-bit equality with a cold full rebuild.
"""

from __future__ import annotations

import gc
import hashlib
import json
import shutil
from collections import Counter
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq

from . import candidates, clocks
from .extra_features import _effective_available_ns
from .fundamentals_derived import _fact_clock_inputs
from .raw_diagnostics import _sec_available_ns
from .release_features import _avail_series, _sec_public_series
from .stores import Anchors, EventStore, FundStore, MacroStore, PriceStore, Stores

REUSE_INDEX_SCHEMA_VERSION = 3
DEFAULT_REUSE_TAIL_SESSIONS = 120
MAX_SESSION_CHECKPOINTS = 16


@dataclass(frozen=True)
class _FamilyUse:
    """Each nonempty role names its visibility rule. Store digests are always included."""

    feature: str = ""
    label: str = ""
    excluded: str = ""
    columns: str = ""


FAMILY_USES = {
    "daily_returns": _FamilyUse(
        feature="price_store", label="terminal", columns="asset_id date tr_index terminal_basis cash_amount"
    ),
    "reference_series": _FamilyUse(feature="available", label="date"),
    "universe_membership": _FamilyUse(feature="membership", label="membership"),
    "delistings": _FamilyUse(label="exit"),
    "event_observations": _FamilyUse(feature="event"),
    "source_checks": _FamilyUse(feature="coverage"),
    "earnings_observations": _FamilyUse(feature="observed"),
    "earnings_announcements": _FamilyUse(feature="announcement"),
    "news_versions": _FamilyUse(feature="story", columns="source event_id story_key provider_updated_at event_date"),
    "sec_item1_embeddings": _FamilyUse(feature="embedding"),
    "sec_8k_events": _FamilyUse(feature="filing"),
    "sec_filing_diffs": _FamilyUse(feature="filing"),
    "fundamentals": _FamilyUse(
        feature="fund",
        columns=(
            "fact_id cik metric taxonomy tag tag_priority unit currency value period_start period_end period_kind form "
            "accession filed filing_date public_at public_date public_time_precision observed_at "
            "is_retracted observation_sequence source"
        ),
    ),
    "financial_checks": _FamilyUse(
        feature="financial",
        columns=(
            "cik checked_at check_sequence status error_code parser_version checked_start checked_end "
            "requested_start requested_end"
        ),
    ),
    "issuer_profiles": _FamilyUse(
        feature="profile", columns="cik observed_at observation_sequence sic fiscal_year_end filer_category"
    ),
    "share_classes": _FamilyUse(feature="share"),
    "symbol_history": _FamilyUse(feature="interval"),
    "issuer_history": _FamilyUse(
        feature="interval", columns="asset_id cik status valid_from valid_to effective_from effective_to"
    ),
    "corporate_actions": _FamilyUse(
        feature="action",
        columns=(
            "asset_id action_uid action_id observation_sequence is_retracted role status type action_type kind "
            "effect_date ex_date date split_ratio ratio_new_per_old ratio old_rate new_rate rate normalizer_version"
        ),
    ),
    "reference_checks": _FamilyUse(feature="coverage"),
    "short_interest": _FamilyUse(feature="available"),
    "insider_transactions": _FamilyUse(feature="available"),
    "text_changes": _FamilyUse(feature="available"),
    "release_documents": _FamilyUse(feature="document"),
    "extraction_results": _FamilyUse(
        feature="result", columns="document_id extractor_version run_index status recorded_at"
    ),
    "extraction_facts": _FamilyUse(
        feature="fact",
        columns=(
            "document_id cik accession extractor_version validation_status run_index fact_index fact_type metric basis "
            "share_basis period_kind period_calendar fiscal_year quarter period_relation target_period_end "
            "action shape unit currency value_low_base value_high_base evidence_json period_check "
            "previous_value_low_base previous_value_high_base previous_low_base previous_high_base "
            "public_at recorded_at"
        ),
    ),
    "factor_returns": _FamilyUse(excluded="The evaluation_only factor panel never enters training."),
    "events": _FamilyUse(excluded="The feature builders read versioned event_observations."),
    "event_text": _FamilyUse(excluded="Separate article bodies do not enter the training matrix."),
    "price_coverage": _FamilyUse(excluded="Price coverage is an ingestion diagnostic."),
    "security_history": _FamilyUse(excluded="Training resolves instruments from the universe and dated mappings."),
    "share_class_checks": _FamilyUse(excluded="Valuation reads share facts directly."),
    "return_reconciliation": _FamilyUse(excluded="The reconciliation report is an audit output."),
    "index_holdings": _FamilyUse(excluded="Anchors use the frozen membership panel."),
    "borrow_availability": _FamilyUse(excluded="The optional borrow analysis is outside the training recipe."),
    "security_identifiers": _FamilyUse(excluded="Identifier lookups do not feed the training builders."),
}
_FEATURE_INPUTS = {
    name: rule.feature for name, rule in FAMILY_USES.items() if rule.feature and rule.feature != "price_store"
}
_LABEL_INPUTS = {name: rule.label for name, rule in FAMILY_USES.items() if rule.label}

_ANCHOR_HASH_COLUMNS: tuple[str, ...] = (
    "asset_id",
    "signal_session",
    "entry_session",
    "in_universe",
    "is_benchmark",
    "market_cap_usd",
    "adv21_usd",
)


class ReuseSchemaChanged(Exception):
    """Raised when newly computed tail rows diverge in schema or row count from a prior prefix."""


@dataclass(frozen=True)
class PrefixReusePlan:
    """Verified historical session cutoffs safe to stream-merge from a prior training bundle."""

    prior_dataset_id: str
    prior_anchor_paths: tuple[Path, ...]
    x_cutoff_session: str | None
    x_reused_rows: int
    x_prior_paths: tuple[Path, ...]
    x_prior_bytes: int
    x_carried_checkpoints: tuple[dict[str, Any], ...]
    label_cutoff_session: str | None
    label_reused_rows: int
    label_prior_paths: tuple[Path, ...]
    label_prior_bytes: int
    label_carried_checkpoints: tuple[dict[str, Any], ...]
    prior_tier1_columns: tuple[str, ...]
    prior_col_types: dict[str, list[str]]
    prior_first_finite_session: Mapping[str, str]
    prior_label_columns: tuple[str, ...]


def _sha256_file(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    total = 0
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            digest.update(chunk)
            total += len(chunk)
    return digest.hexdigest(), total


def _canonical_json(payload: Any) -> bytes:
    return json.dumps(payload, separators=(",", ":"), sort_keys=True, default=str).encode("utf-8")


def _canonical_float32_bytes(arr: np.ndarray) -> bytes:
    out = np.ascontiguousarray(arr, dtype=np.float32)
    if np.isnan(out).any():
        out = np.where(np.isnan(out), np.float32(np.nan), out)
    if (out == 0.0).any():
        out = np.where(out == 0.0, np.float32(0.0), out)
    return out.tobytes(order="C")


def _update_array(digest: Any, arr: np.ndarray) -> None:
    if arr.dtype.kind == "f":
        digest.update(_canonical_float32_bytes(arr))
    else:
        digest.update(np.ascontiguousarray(arr).tobytes(order="C"))


def verify_local_file(
    path: Path | str | None,
    expected_sha256: str,
    expected_size: int,
) -> Path | None:
    """Return verified Path if the file exists with exact byte length and SHA-256."""
    if not path or not expected_sha256 or expected_size < 0:
        return None
    candidate = Path(path)
    try:
        if not candidate.is_file() or candidate.stat().st_size != int(expected_size):
            return None
        actual_sha, actual_size = _sha256_file(candidate)
    except OSError:
        return None
    if actual_size != int(expected_size) or actual_sha != str(expected_sha256):
        return None
    return candidate


def _verify_all_parts(
    parts: Sequence[Mapping[str, Any]],
    artifact_paths: Mapping[str, str],
) -> tuple[tuple[Path, ...], int] | None:
    if not parts:
        return None
    paths: list[Path] = []
    total_bytes = 0
    for part in parts:
        fname = str(part.get("filename") or "")
        size_b = int(part.get("size_bytes") or -1)
        verified = verify_local_file(artifact_paths.get(fname), str(part.get("sha256") or ""), size_b)
        if verified is None:
            return None
        paths.append(verified)
        total_bytes += size_b
    return tuple(paths), total_bytes


def _relative_data_key(dataset_id: str, key: str) -> str:
    return key.removeprefix(f"datasets/{dataset_id}/")


def compute_config_fingerprint(
    *,
    bundle_schema_version: int,
    feature_semantics_version: int,
    recipe_sha256: str,
    sampling: str,
    time_policy: str,
    sec_clock: str,
    horizons: Sequence[int],
    benchmark: str | None,
    universe: str,
    allow_unverified_news: bool,
    x_rows_per_part: int,
    max_training_shard_bytes: int,
    group_signatures: Sequence[tuple[str, str, Sequence[str]]],
) -> str:
    """Hash every static recipe, SDK semantic, shard-layout, and operator-hash parameter."""
    payload = {
        "reuse_schema_version": REUSE_INDEX_SCHEMA_VERSION,
        "bundle_schema_version": int(bundle_schema_version),
        "feature_semantics_version": int(feature_semantics_version),
        "recipe_sha256": str(recipe_sha256),
        "sampling": str(sampling),
        "time_policy": str(time_policy),
        "sec_clock": str(sec_clock),
        "horizons": [int(h) for h in horizons],
        "benchmark": str(benchmark or ""),
        "universe": str(universe),
        "allow_unverified_news": bool(allow_unverified_news),
        "x_rows_per_part": int(x_rows_per_part),
        "max_training_shard_bytes": int(max_training_shard_bytes),
        "group_signatures": [[g, h, list(cols)] for g, h, cols in group_signatures],
    }
    return hashlib.sha256(_canonical_json(payload)).hexdigest()


def compute_whole_bundle_fingerprint(
    dataset: Any,
    *,
    config_fingerprint: str,
    price_shard_raw_bytes: int,
    prospective_next_session: str | date | None,
) -> str:
    """Hash all dataset inputs so identical re-freezes can copy every shard verbatim."""
    manifest = getattr(dataset, "manifest", None) or {}
    ds_id = str(getattr(dataset, "id", ""))
    raw_files = manifest.get("files")
    if isinstance(raw_files, Sequence) and raw_files:
        data_files: Any = sorted(
            (
                _relative_data_key(ds_id, str(item["key"])),
                str(item.get("sha256") or ""),
                int(item.get("size_bytes") or 0),
            )
            for item in raw_files
            if isinstance(item, Mapping)
            and not _relative_data_key(ds_id, str(item.get("key") or "")).startswith("training/")
            and _relative_data_key(ds_id, str(item.get("key") or "")) != "manifest.json"
        )
    else:
        data_files = str(getattr(dataset, "manifest_sha256", ""))
    next_str = clocks.day(prospective_next_session).isoformat() if prospective_next_session is not None else ""
    payload = {
        "config_fingerprint": config_fingerprint,
        "price_shard_raw_bytes": int(price_shard_raw_bytes),
        "prospective_next_session": next_str,
        **({"macro_decision_ns": clocks.decision_at(clocks.day(next_str)).value} if next_str else {}),
        "calendar": list(manifest.get("calendar") or ()),
        "universe_sha256": hashlib.sha256(_canonical_json(manifest.get("universe"))).hexdigest(),
        "price_row_masks_sha256": hashlib.sha256(_canonical_json(manifest.get("price_row_masks"))).hexdigest(),
        "source_timezones_sha256": hashlib.sha256(_canonical_json(manifest.get("source_timezones"))).hexdigest(),
        "data_files": data_files,
    }
    return hashlib.sha256(_canonical_json(payload)).hexdigest()


def _clean_artifact_entry(entry: Mapping[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in entry.items() if k not in {"key", "content_type"}}


def _collect_bundle_entries(meta: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    arts = meta.get("artifacts") or {}
    entries: list[Mapping[str, Any]] = []
    for list_key in ("anchors_parts", "x_tier1_parts", "labels_parts", "price_shards"):
        entries.extend(arts.get(list_key) or ())
    for single_key in ("anchors", "labels", "macro_store"):
        item = arts.get(single_key)
        if isinstance(item, Mapping):
            entries.append(item)
    tail = meta.get("prospective_tail")
    if isinstance(tail, Mapping) and isinstance(tail.get("artifacts"), Mapping):
        for item in tail["artifacts"].values():
            if isinstance(item, Mapping):
                entries.append(item)
    return entries


def try_reuse_whole_bundle(
    dataset: Any,
    out_dir: Path,
    *,
    prior_bundle: Mapping[str, Any] | None,
    whole_bundle_fingerprint: str,
) -> tuple[dict[str, Any], dict[str, Any]] | None:
    """Copy every shard from ``prior_bundle`` when all inputs match byte-for-byte."""
    if not isinstance(prior_bundle, Mapping):
        return None
    prior_index = prior_bundle.get("reuse_index")
    prior_meta = prior_bundle.get("bundle_meta")
    prior_paths = prior_bundle.get("artifact_paths")
    if (
        not isinstance(prior_index, Mapping)
        or not isinstance(prior_meta, Mapping)
        or not isinstance(prior_paths, Mapping)
    ):
        return None
    if int(prior_index.get("schema_version") or 0) != REUSE_INDEX_SCHEMA_VERSION:
        return None
    if str(prior_index.get("whole_bundle_fingerprint") or "") != whole_bundle_fingerprint:
        return None

    entries = _collect_bundle_entries(prior_meta)
    if not entries:
        return None
    verified_pairs: list[tuple[Path, Path, int]] = []
    for entry in entries:
        fname = str(entry.get("filename") or "")
        if not fname:
            return None
        src = verify_local_file(
            prior_paths.get(fname),
            str(entry.get("sha256") or ""),
            int(entry.get("size_bytes") or -1),
        )
        if src is None:
            return None
        verified_pairs.append((src, out_dir / fname, int(entry["size_bytes"])))

    out_dir.mkdir(parents=True, exist_ok=True)
    reused_bytes = 0
    for src, dst, size_bytes in verified_pairs:
        shutil.copyfile(src, dst)
        reused_bytes += size_bytes

    new_meta = json.loads(json.dumps(prior_meta))
    new_meta["dataset_id"] = str(dataset.id)
    new_meta.pop("bundle_json", None)
    arts = new_meta["artifacts"]
    for list_key in ("anchors_parts", "x_tier1_parts", "labels_parts", "price_shards"):
        if list_key in arts:
            arts[list_key] = [_clean_artifact_entry(item) for item in arts[list_key]]
    for single_key in ("anchors", "labels", "macro_store"):
        if single_key in arts and isinstance(arts[single_key], Mapping):
            arts[single_key] = _clean_artifact_entry(arts[single_key])
    tail = new_meta.get("prospective_tail")
    if isinstance(tail, dict) and isinstance(tail.get("artifacts"), dict):
        tail["artifacts"] = {name: _clean_artifact_entry(item) for name, item in tail["artifacts"].items()}

    bundle_json_path = out_dir / "bundle.json"
    bundle_json_path.write_text(
        json.dumps(new_meta, separators=(",", ":"), sort_keys=True) + "\n",
        encoding="utf-8",
    )
    b_sha, b_size = _sha256_file(bundle_json_path)
    new_meta["bundle_json"] = {
        "filename": "bundle.json",
        "sha256": b_sha,
        "size_bytes": b_size,
    }

    n_rows = int(new_meta.get("n_rows") or 0)
    new_index = json.loads(json.dumps(prior_index))
    new_index["dataset_id"] = str(dataset.id)
    new_index["reuse_stats"] = {
        "mode": "whole_bundle",
        "prior_dataset_id": str(prior_bundle.get("dataset_id") or prior_meta.get("dataset_id") or ""),
        "x_cutoff_session": "",
        "label_cutoff_session": "",
        "reused_x_rows": n_rows,
        "rebuilt_x_rows": 0,
        "reused_label_rows": n_rows,
        "rebuilt_label_rows": 0,
        "total_rows": n_rows,
        "reused_bytes": reused_bytes,
        "total_bytes": reused_bytes,
    }
    return new_meta, new_index


_DAY_FIELDS = {
    "interval": ("valid_from", "effective_from"),
    "membership": ("effective_month", "effective_from"),
    "action": ("effect_date", "ex_date", "date"),
    "story": ("event_date",),
    "exit": ("exit_session", "last_session"),
    "date": ("date",),
}


def _day_keys(frame: pd.DataFrame, fields: Sequence[str]) -> np.ndarray:
    """Start of a historical interval. An absent lower bound covers the entire history."""
    result = np.full(len(frame), "", dtype="U10")
    for field in fields:
        if field in frame:
            values = frame[field].astype("string").fillna("").str[:10].to_numpy(dtype="U10")
            np.copyto(result, values, where=result == "")
    return result


def _check_clock(frame: pd.DataFrame, kind: str, policy: str) -> np.ndarray | None:
    # Public reconstruction backfills checks for the period they cover. The issuer profile and
    # unsupported-filer diagnostic use the latest record, including backfills made after the decision.
    start = None
    if kind == "coverage":
        days = _day_keys(frame, ("checked_start", "period_start"))
        start = clocks.nanos(pd.to_datetime(days, utc=True, format="ISO8601", errors="coerce"))
        start[start == clocks.NAT] = 0
    if policy == "public_reconstructed":
        return start
    stamp = "observed_at" if kind == "profile" else "checked_at"
    if stamp not in frame:
        return start
    capture = clocks.instants(frame[stamp])
    observed = np.where(capture == clocks.NAT, clocks.NEVER, capture - clocks.GRACE_NS)
    return observed if start is None else np.maximum(start, observed)


def _effective_ns(frame: pd.DataFrame, kind: str, policy: str, zones: Mapping[str, str]) -> np.ndarray | None:
    """Use the reader's clock, including any SEC adjustment already applied by sec_clock_version."""
    if kind == "available":
        return _effective_available_ns(frame, policy)
    if kind == "filing":
        return _sec_available_ns(frame, policy)
    if kind == "embedding":
        # The embedding reader uses the same filing gate with observation as its capture.
        if "available_at" not in frame and "filing_date" in frame:
            frame = frame.assign(available_at=frame["filing_date"])
        if "observed_at" in frame:
            frame = frame.assign(recorded_at=frame["observed_at"])
        return _sec_available_ns(frame, policy)
    if kind in ("document", "fact"):
        captured = frame.get("observed_at" if kind == "document" else "recorded_at")
        return clocks.nanos(_avail_series(_sec_public_series(frame), captured, policy))
    if kind == "fund":
        return _fact_clock_inputs(frame, policy, zones)[-1]
    if kind == "observed":
        return clocks.instants(frame["observed_at"])
    if kind in ("profile", "financial", "coverage"):
        return _check_clock(frame, kind, policy)
    if kind == "event":
        public, invalid = clocks.public_clocks(frame, zones)
        column = "observation_recorded_at" if "observation_recorded_at" in frame else "content_first_seen_at"
        if column not in frame:
            return public
        recorded = clocks.instants(frame[column])
        available = clocks.available_at(public, invalid, policy, [recorded])
        # The earnings calendar also reads the original link at record time.
        if "source" in frame:
            earnings = (frame["source"] == "finnhub_earnings").fillna(False).to_numpy(dtype=bool)
            linked = earnings & (recorded != clocks.NAT) & ((available == clocks.NAT) | (recorded < available))
            available[linked] = recorded[linked]
        return available
    if kind in ("share", "announcement"):
        source = "sec" if kind == "announcement" else frame.get("source", "sec")
        work = frame.assign(source=source, public_time_precision=frame.get("public_time_precision", "second"))
        public, invalid = clocks.public_clocks(work, zones)
        column = "observed_available_at" if kind == "announcement" else "observed_at"
        captures = [clocks.instants(frame[column])] if column in frame else []
        available = clocks.available_at(public, invalid, policy, captures)
        if (
            kind == "announcement"
            and policy == "public_reconstructed"
            and {"kind", "period_end_basis", "report_public_at"}.issubset(frame)
        ):
            # Matched reports also supply prior revenue at their own public instant.
            known = clocks.instants(frame["report_public_at"])
            matched = ((frame["kind"] == "8k_item_2_02") & (frame["period_end_basis"] == "matched_report")).fillna(
                False
            )
            use_report = (
                matched.to_numpy(dtype=bool) & (known != clocks.NAT) & ((available == clocks.NAT) | (known < available))
            )
            available[use_report] = known[use_report]
        return available
    raise ValueError(f"Unknown feature clock {kind}")


@dataclass(frozen=True)
class _PrefixRows:
    """One sorted digest per row, reused across all checkpoints without retaining table contents."""

    hashes: np.ndarray
    decisions: np.ndarray | None
    sessions: np.ndarray | None
    embedding: tuple[str, int] | None

    def through(self, session: str, decision_ns: int | None) -> np.ndarray:
        if decision_ns is not None and self.decisions is not None:
            return self.hashes[(self.decisions != clocks.NAT) & (self.decisions <= decision_ns)]
        if self.sessions is not None:
            return self.hashes[self.sessions <= session]
        return self.hashes


def _row_hashes(frame: pd.DataFrame) -> np.ndarray:
    """Canonical row digests, binding each field to its column name."""
    cols = sorted(str(c) for c in frame.columns)
    digest = hashlib.sha256()
    digest.update(_canonical_json(cols))
    hashes = np.empty(len(frame), dtype="S32")
    for i, row_vals in enumerate(frame[cols].itertuples(index=False, name=None)):
        parts: list[Any] = []
        for val in row_vals:
            if val is None or (isinstance(val, float) and np.isnan(val)):
                parts.append(None)
            elif isinstance(val, (date, pd.Timestamp)):
                parts.append(val.isoformat())
            elif isinstance(val, np.ndarray):
                if val.dtype.kind in {"f", "i", "u"}:
                    parts.append(hashlib.sha256(_canonical_float32_bytes(val)).hexdigest()[:16])
                else:
                    parts.append(val.tolist())
            elif isinstance(val, (bytes, bytearray, memoryview)):
                parts.append(hashlib.sha256(bytes(val)).hexdigest()[:16])
            elif isinstance(val, (list, tuple)):
                parts.append(val)
            elif isinstance(val, np.generic):
                item = val.item()
                parts.append(None if isinstance(item, float) and np.isnan(item) else item)
            else:
                parts.append(val)
        row = digest.copy()
        row.update(json.dumps(parts, separators=(",", ":"), default=str).encode())
        hashes[i] = row.digest()
    return hashes


def _hash_frame_rows(frame: pd.DataFrame) -> str:
    """Order-independent SHA-256 of the rows selected for a checkpoint."""
    return hashlib.sha256(np.sort(_row_hashes(frame)).tobytes()).hexdigest()


def _embedding_global_signature(frame: pd.DataFrame) -> tuple[str, int]:
    """Capture global dominant embedding model/dim so model switches invalidate prefixes."""
    model_id = ""
    if "model_id" in frame.columns:
        models = frame["model_id"].astype(object).where(frame["model_id"].notna(), "").astype(str)
        counts = Counter(m for m in models.tolist() if m)
        if counts:
            model_id = min(counts, key=lambda m: (-counts[m], m))
    dim_val = 0
    if "dim" in frame.columns:
        dims = [int(d) for d in pd.to_numeric(frame["dim"], errors="coerce").dropna().tolist() if int(d) > 0]
        if dims:
            d_counts = Counter(dims)
            dim_val = min(d_counts, key=lambda d: (-d_counts[d], d))
    return model_id, dim_val


def _extract_asset_metadata_map(version: Any) -> dict[str, tuple[str, str]]:
    assets_df = getattr(version, "assets", None)
    if not isinstance(assets_df, pd.DataFrame) or assets_df.empty or "asset_id" not in assets_df.columns:
        return {}
    ciks = assets_df["cik"].tolist() if "cik" in assets_df.columns else [""] * len(assets_df)
    sic_col = next((c for c in ("sic_code", "sic") if c in assets_df.columns), None)
    sics = assets_df[sic_col].tolist() if sic_col is not None else [""] * len(assets_df)
    out: dict[str, tuple[str, str]] = {}
    for aid, cik, sic in zip(assets_df["asset_id"].tolist(), ciks, sics, strict=True):
        c_s = "" if pd.isna(cik) else str(cik).strip()
        s_s = "" if pd.isna(sic) else str(sic).strip()
        out[str(aid)] = (c_s, s_s)
    return out


class PrefixHasher:
    """Computes deterministic causal prefix fingerprints across stores and direct families."""

    def __init__(
        self,
        version: Any,
        stores: Stores,
        anchors: Anchors,
        *,
        config_fingerprint: str,
    ) -> None:
        self.version = version
        self.stores = stores
        self.anchors = anchors
        self.config_fingerprint = config_fingerprint
        self._sig_days: list[str] = [clocks.day(d).isoformat() for d in anchors.frame["signal_session"]]
        self._sig_ords = np.array([clocks.day(d).toordinal() for d in self._sig_days], dtype=np.int32)
        self._dec_ns = clocks.nanos(anchors.frame["decision_at"])
        self._session_idx = {d.isoformat(): idx for idx, d in enumerate(stores.prices.sessions)}
        self._macro_idx = {d.isoformat(): idx for idx, d in enumerate(stores.macro.sessions)}
        self._has_tr_full = self._compute_has_tr_full(stores.prices)
        self._close_adj_idx = stores.prices.channels.index("close_adj") if "close_adj" in stores.prices.channels else -1
        self._split_inv_idx = [i for i in range(len(stores.prices.channels)) if i != self._close_adj_idx]
        self._sorted_price_assets = sorted(
            ((aid, idx) for idx, aid in enumerate(stores.prices.assets)),
            key=lambda item: item[0],
        )
        self._asset_meta = _extract_asset_metadata_map(version)
        self._available_families = set(candidates.families(version))
        self._zones = (getattr(version, "manifest", None) or {}).get("source_timezones") or {}
        self._family_cache: dict[str, _PrefixRows | None] = {}
        self._document_clock: pd.Series | None = None
        self._terminals: pd.DataFrame | None = None
        self._anchors_cache: dict[str, tuple[int, str, int]] = {}
        self._price_cache: dict[str, str | None] = {}
        self._macro_cache: dict[str, str | None] = {}
        self._causal_cache: dict[str, str | None] = {}
        self._label_cache: dict[tuple[str, str], str | None] = {}

    @staticmethod
    def _compute_has_tr_full(pstore: PriceStore) -> np.ndarray:
        if "tr_index" not in pstore.channels or pstore.data.shape[0] == 0:
            return np.zeros(pstore.data.shape[0], dtype=bool)
        tr = pstore.channel("tr_index")
        return np.any(np.isfinite(tr) & (tr > 0.0), axis=1)

    def unique_signal_sessions(self) -> list[str]:
        return sorted(set(self._sig_days))

    def session_row_count(self, max_signal_session: str) -> int:
        cutoff_ord = date.fromisoformat(max_signal_session).toordinal()
        return int((self._sig_ords <= cutoff_ord).sum())

    def _anchors_prefix(self, max_signal_session: str) -> tuple[int, str, int]:
        cached = self._anchors_cache.get(max_signal_session)
        if cached is not None:
            return cached
        cutoff_ord = date.fromisoformat(max_signal_session).toordinal()
        mask = self._sig_ords <= cutoff_ord
        matched_rows = int(mask.sum())
        af = self.anchors.frame.loc[mask]
        digest = hashlib.sha256()
        digest.update(_canonical_json([matched_rows, self.anchors.benchmark_id or ""]))
        if matched_rows > 0:
            dec_sub = self._dec_ns[mask]
            max_dec_ns = int(dec_sub.max())
            _update_array(digest, dec_sub)
            for col in _ANCHOR_HASH_COLUMNS:
                if col not in af.columns:
                    digest.update(f"MISSING:{col}".encode())
                    continue
                ser = af[col]
                if ser.dtype.kind == "f" or ser.dtype == bool:
                    _update_array(digest, ser.to_numpy(copy=False))
                else:
                    vals = [
                        v.isoformat() if isinstance(v, (date, pd.Timestamp)) else ("" if pd.isna(v) else str(v))
                        for v in ser.tolist()
                    ]
                    digest.update(_canonical_json(vals))
            if self._asset_meta:
                seen_aids = sorted({str(v) for v in af["asset_id"].tolist()})
                digest.update(_canonical_json([[aid, *self._asset_meta.get(aid, ("", ""))] for aid in seen_aids]))
        else:
            max_dec_ns = clocks.NAT
        out = (matched_rows, digest.hexdigest(), max_dec_ns)
        self._anchors_cache[max_signal_session] = out
        return out

    def _price_prefix(self, max_session: str) -> str | None:
        if max_session in self._price_cache:
            return self._price_cache[max_session]
        t_idx = self._session_idx.get(max_session)
        if t_idx is None:
            self._price_cache[max_session] = None
            return None
        pstore = self.stores.prices
        digest = hashlib.sha256()
        bench_id = pstore.assets[pstore.benchmark_idx] if 0 <= pstore.benchmark_idx < len(pstore.assets) else ""
        digest.update(
            _canonical_json(
                [
                    [d.isoformat() for d in pstore.sessions[: t_idx + 1]],
                    list(pstore.channels),
                    bench_id,
                ]
            )
        )
        t_end = t_idx + 1
        data = pstore.data
        for aid, a_idx in self._sorted_price_assets:
            row_slice = data[a_idx, :t_end, :]
            if aid != bench_id and not np.isfinite(row_slice).any():
                continue
            has_tr = bool(self._has_tr_full[a_idx])
            digest.update(aid.encode("utf-8"))
            digest.update(b"\x01" if has_tr else b"\x00")
            _update_array(digest, row_slice[:, self._split_inv_idx])
            if not has_tr and self._close_adj_idx >= 0:
                _update_array(digest, row_slice[:, self._close_adj_idx])
        res = digest.hexdigest()
        self._price_cache[max_session] = res
        return res

    def _macro_prefix(self, max_session: str) -> str | None:
        if max_session in self._macro_cache:
            return self._macro_cache[max_session]
        t_idx = self._macro_idx.get(max_session)
        if t_idx is None:
            self._macro_cache[max_session] = None
            return None
        mstore: MacroStore = self.stores.macro
        digest = hashlib.sha256()
        digest.update(_canonical_json([list(mstore.columns), [d.isoformat() for d in mstore.sessions[: t_idx + 1]]]))
        _update_array(digest, mstore.data[: t_idx + 1, :])
        res = digest.hexdigest()
        self._macro_cache[max_session] = res
        return res

    def _fund_prefix(self, decision_cutoff_ns: int) -> str:
        fstore: FundStore = self.stores.fundamentals
        digest = hashlib.sha256()
        digest.update(fstore.time_policy.encode("utf-8"))
        if decision_cutoff_ns == clocks.NAT or len(fstore.ciks) == 0:
            return digest.hexdigest()
        for cik, c_idx in sorted(((c, i) for i, c in enumerate(fstore.ciks)), key=lambda item: item[0]):
            lo = int(fstore.cik_snap_starts[c_idx])
            hi = int(fstore.cik_snap_ends[c_idx])
            if lo >= hi:
                continue
            vis = int(np.searchsorted(fstore.snap_epoch_ns[lo:hi], decision_cutoff_ns, side="right"))
            if vis <= 0:
                continue
            end_s = lo + vis
            digest.update(cik.encode("utf-8"))
            _update_array(digest, fstore.snap_epoch_ns[lo:end_s])
            _update_array(digest, fstore.snap_pre_ret_21d[lo:end_s])
            r1 = np.where(
                fstore.snap_post_1d_ready_ns[lo:end_s] <= decision_cutoff_ns,
                fstore.snap_post_1d_ret[lo:end_s],
                np.float32(np.nan),
            )
            r3 = np.where(
                fstore.snap_post_3d_ready_ns[lo:end_s] <= decision_cutoff_ns,
                fstore.snap_post_3d_ret[lo:end_s],
                np.float32(np.nan),
            )
            _update_array(digest, r1)
            _update_array(digest, r3)
            q_lo = int(fstore.snap_offsets[lo])
            q_hi = int(fstore.snap_offsets[end_s])
            _update_array(digest, fstore.snap_offsets[lo : end_s + 1] - q_lo)
            _update_array(digest, fstore.quarter_values[q_lo:q_hi])
            _update_array(digest, fstore.quarter_period_end_ordinals[q_lo:q_hi])
            _update_array(digest, fstore.quarter_public_ns[q_lo:q_hi])
        return digest.hexdigest()

    def _event_prefix(self, decision_cutoff_ns: int) -> str:
        estore: EventStore = self.stores.events
        digest = hashlib.sha256()
        digest.update(estore.time_policy.encode("utf-8"))
        if decision_cutoff_ns == clocks.NAT or len(estore.assets) == 0:
            return digest.hexdigest()
        kinds = estore.kinds
        for aid, a_idx in sorted(((a, i) for i, a in enumerate(estore.assets)), key=lambda item: item[0]):
            lo = int(estore.asset_offsets[a_idx])
            hi = int(estore.asset_offsets[a_idx + 1])
            if lo >= hi:
                continue
            avail = estore.available_at_ns[lo:hi]
            vis = (avail != clocks.NAT) & (avail <= decision_cutoff_ns)
            if not vis.any():
                continue
            idx = np.arange(lo, hi)[vis]
            digest.update(aid.encode("utf-8"))
            _update_array(digest, estore.public_at_ns[idx])
            _update_array(digest, estore.available_at_ns[idx])
            _update_array(digest, estore.source_id[idx])
            digest.update(_canonical_json([kinds[int(k)] for k in estore.kind_code[idx]]))
            _update_array(digest, estore.event_date_ordinals[idx])
            _update_array(digest, estore.numeric_value[idx])
            _update_array(digest, estore.pre_ret_21d[idx])
            p1 = np.where(
                estore.post_1d_ready_ns[idx] <= decision_cutoff_ns,
                estore.post_1d_ret[idx],
                np.float32(np.nan),
            )
            p3 = np.where(
                estore.post_3d_ready_ns[idx] <= decision_cutoff_ns,
                estore.post_3d_ret[idx],
                np.float32(np.nan),
            )
            _update_array(digest, p1)
            _update_array(digest, p3)
        return digest.hexdigest()

    def _terminal_prefix(self, max_exit: str) -> str:
        """Ordinary sessions are in PriceStore. Only the settlement rows need a second digest."""
        if self._terminals is None:
            frame = getattr(self.stores.prices, "terminal_rows", None)
            if frame is None:
                # A caller may supply a price tensor built independently of this frozen version.
                columns = ["row_kind", *FAMILY_USES["daily_returns"].columns.split()]
                frame = self.version.family("daily_returns", columns=columns)
                if not frame.empty:
                    frame = frame.loc[frame["row_kind"] == "terminal"]
            self._terminals = frame.filter(items=FAMILY_USES["daily_returns"].columns.split())
        rows = self._terminals
        return _hash_frame_rows(rows.loc[_day_keys(rows, ("date",)) <= max_exit])

    def _load_family(self, name: str) -> _PrefixRows | None:
        if name in self._family_cache:
            return self._family_cache[name]
        use = FAMILY_USES[name]
        if use.columns and use.feature != "fact" and hasattr(self.version, "_read_family"):
            frame = self.version._read_family(name, columns=use.columns.split(), optional_columns=True)
        else:
            # The wrapped reader supplies the SEC clock for extraction facts before projection.
            frame = self.version.family(name)
        if not isinstance(frame, pd.DataFrame) or frame.empty:
            self._family_cache[name] = None
            return None
        policy = self.stores.events.time_policy
        days = _DAY_FIELDS.get(use.label or use.feature)
        sessions = _day_keys(frame, days) if days else None
        decisions = None
        if use.feature == "result":
            # The public reader ignores extraction time but cannot see a result before its document.
            decisions = np.zeros(len(frame), dtype=np.int64)
            if policy == "observed_content" and "recorded_at" in frame:
                decisions = np.maximum(decisions, clocks.instants(frame["recorded_at"]))
            if "release_documents" in self._available_families and "document_id" in frame:
                self._load_family("release_documents")
                if self._document_clock is not None:
                    linked = frame["document_id"].map(self._document_clock).fillna(clocks.NAT).to_numpy(dtype=np.int64)
                    decisions = np.maximum(decisions, linked)
        elif use.feature and use.feature not in _DAY_FIELDS:
            decisions = _effective_ns(frame, use.feature, policy, self._zones)
            if use.feature == "document" and "document_id" in frame:
                self._document_clock = (
                    pd.Series(decisions, index=frame["document_id"], dtype="Int64").groupby(level=0).min()
                )
        embedding = _embedding_global_signature(frame) if use.feature == "embedding" else None
        if use.columns:
            frame = frame.filter(items=use.columns.split())
            if use.feature == "fact":
                frame = frame.assign(available_ns=decisions)
        hashes = _row_hashes(frame)
        order = hashes.argsort()
        rows = _PrefixRows(
            hashes[order],
            decisions[order] if decisions is not None else None,
            sessions[order] if sessions is not None else None,
            embedding,
        )
        self._family_cache[name] = rows
        return rows

    def _families_prefix(self, inputs: Mapping[str, str], max_session: str, decision_ns: int | None = None) -> str:
        digest = hashlib.sha256()
        digest.update(_canonical_json(self._zones))
        for name, kind in inputs.items():
            digest.update(name.encode())
            if name not in self._available_families:
                digest.update(b":NONE;")
                continue
            if kind == "terminal":
                digest.update(self._terminal_prefix(max_session).encode())
                continue
            rows = self._load_family(name)
            if rows is None:
                digest.update(b":EMPTY;")
                continue
            if rows.embedding is not None:
                digest.update(_canonical_json(rows.embedding))
            digest.update(hashlib.sha256(rows.through(max_session, decision_ns).tobytes()).digest())
        return digest.hexdigest()

    def causal_fingerprint(self, max_signal_session: str) -> str | None:
        """Hash every causal input visible at or before ``max_signal_session``."""
        if max_signal_session in self._causal_cache:
            return self._causal_cache[max_signal_session]
        price_h = self._price_prefix(max_signal_session)
        macro_h = self._macro_prefix(max_signal_session)
        if price_h is None or macro_h is None:
            self._causal_cache[max_signal_session] = None
            return None
        matched_rows, anc_h, dec_ns = self._anchors_prefix(max_signal_session)
        payload = {
            "config_fingerprint": self.config_fingerprint,
            "max_signal_session": max_signal_session,
            "matched_rows": matched_rows,
            "anchors": anc_h,
            "prices": price_h,
            "macro": macro_h,
            "fundamentals": self._fund_prefix(dec_ns),
            "events": self._event_prefix(dec_ns),
            "direct_families": self._families_prefix(_FEATURE_INPUTS, max_signal_session, dec_ns),
        }
        res = hashlib.sha256(_canonical_json(payload)).hexdigest()
        self._causal_cache[max_signal_session] = res
        return res

    def label_fingerprint(self, max_signal_session: str, max_exit_session: str) -> str | None:
        """Hash anchors through ``max_signal_session`` and return/risk inputs through ``max_exit_session``."""
        key = (max_signal_session, max_exit_session)
        if key in self._label_cache:
            return self._label_cache[key]
        price_h = self._price_prefix(max_exit_session)
        if price_h is None:
            self._label_cache[key] = None
            return None
        matched_rows, anc_h, _ = self._anchors_prefix(max_signal_session)
        payload = {
            "config_fingerprint": self.config_fingerprint,
            "max_signal_session": max_signal_session,
            "max_exit_session": max_exit_session,
            "matched_rows": matched_rows,
            "anchors": anc_h,
            "prices": price_h,
            "label_extra_families": self._families_prefix(_LABEL_INPUTS, max_exit_session),
        }
        res = hashlib.sha256(_canonical_json(payload)).hexdigest()
        self._label_cache[key] = res
        return res


def select_candidate_sessions(
    unique_sessions: Sequence[str],
    *,
    max_points: int = MAX_SESSION_CHECKPOINTS,
) -> list[str]:
    """Select deterministic historical session cutoffs densely near the tail and coarser earlier."""
    n = len(unique_sessions)
    if n <= 1:
        return []
    eligible = list(unique_sessions[:-1])
    if len(eligible) <= max_points:
        return eligible
    tail_window = min(len(eligible), 60)
    tail_slice = eligible[-tail_window:]
    early_slice = eligible[:-tail_window]
    tail_budget = max(2, max_points // 2)
    early_budget = max(1, max_points - tail_budget)
    chosen: set[str] = set()
    if early_slice:
        idxs = np.linspace(0, len(early_slice) - 1, num=min(early_budget, len(early_slice)), dtype=int)
        chosen.update(early_slice[int(i)] for i in idxs)
    t_idxs = np.linspace(0, len(tail_slice) - 1, num=min(tail_budget, len(tail_slice)), dtype=int)
    chosen.update(tail_slice[int(i)] for i in t_idxs)
    return sorted(chosen)


def plan_prefix_reuse(
    hasher: PrefixHasher,
    *,
    prior_bundle: Mapping[str, Any] | None,
    config_fingerprint: str,
    reuse_tail_sessions: int = DEFAULT_REUSE_TAIL_SESSIONS,
) -> PrefixReusePlan | None:
    """Find the latest verified historical session cutoffs for ``x_tier1`` and ``labels``."""
    if not isinstance(prior_bundle, Mapping):
        return None
    prior_index = prior_bundle.get("reuse_index")
    prior_meta = prior_bundle.get("bundle_meta")
    prior_paths = prior_bundle.get("artifact_paths")
    if (
        not isinstance(prior_index, Mapping)
        or not isinstance(prior_meta, Mapping)
        or not isinstance(prior_paths, Mapping)
    ):
        return None
    if int(prior_index.get("schema_version") or 0) != REUSE_INDEX_SCHEMA_VERSION:
        return None
    if str(prior_index.get("config_fingerprint") or "") != config_fingerprint:
        return None

    prior_sessions = prior_meta.get("price_sessions") or ()
    tail_guard = max(0, int(reuse_tail_sessions))
    if not prior_sessions or tail_guard >= len(prior_sessions):
        return None
    safe_cutoff = str(prior_sessions[len(prior_sessions) - 1 - tail_guard])
    prior_last_session = str(prior_sessions[-1])
    total_rows = len(hasher.anchors.frame)
    prior_arts = prior_meta.get("artifacts") or {}

    verified_anchors = _verify_all_parts(prior_arts.get("anchors_parts") or (), prior_paths)
    if verified_anchors is None:
        return None
    prior_anchor_paths, _ = verified_anchors

    # 1. Latest verified X Tier-1 temporal cutoff.
    x_cutoff: str | None = None
    x_reused_rows = 0
    x_prior_paths: tuple[Path, ...] = ()
    x_prior_bytes = 0
    x_carried: tuple[dict[str, Any], ...] = ()
    prior_x_cps = [cp for cp in (prior_index.get("x_session_checkpoints") or ()) if isinstance(cp, Mapping)]
    for cp_idx in range(len(prior_x_cps) - 1, -1, -1):
        cp = prior_x_cps[cp_idx]
        max_sig = str(cp.get("max_signal_session") or "")
        expected_rows = int(cp.get("matched_rows") or 0)
        if not max_sig or max_sig > safe_cutoff or expected_rows <= 0 or expected_rows >= total_rows:
            continue
        if hasher.session_row_count(max_sig) != expected_rows:
            continue
        fp = hasher.causal_fingerprint(max_sig)
        if fp is None or fp != str(cp.get("causal_fingerprint") or ""):
            continue
        verified_x = _verify_all_parts(prior_arts.get("x_tier1_parts") or (), prior_paths)
        if verified_x is None:
            break
        x_cutoff = max_sig
        x_reused_rows = expected_rows
        x_prior_paths, x_prior_bytes = verified_x
        x_carried = tuple(dict(item) for item in prior_x_cps[: cp_idx + 1])
        break

    # 2. Latest verified labels temporal cutoff.
    lbl_cutoff: str | None = None
    lbl_reused_rows = 0
    lbl_prior_paths: tuple[Path, ...] = ()
    lbl_prior_bytes = 0
    lbl_carried: tuple[dict[str, Any], ...] = ()
    prior_lbl_cps = [cp for cp in (prior_index.get("label_session_checkpoints") or ()) if isinstance(cp, Mapping)]
    for cp_idx in range(len(prior_lbl_cps) - 1, -1, -1):
        cp = prior_lbl_cps[cp_idx]
        max_sig = str(cp.get("max_signal_session") or "")
        max_exit = str(cp.get("max_exit_session") or "")
        expected_rows = int(cp.get("matched_rows") or 0)
        if (
            not max_sig
            or not max_exit
            or max_sig > safe_cutoff
            or max_exit > prior_last_session
            or expected_rows <= 0
            or expected_rows >= total_rows
        ):
            continue
        if hasher.session_row_count(max_sig) != expected_rows:
            continue
        fp = hasher.label_fingerprint(max_sig, max_exit)
        if fp is None or fp != str(cp.get("label_fingerprint") or ""):
            continue
        verified_lbl = _verify_all_parts(prior_arts.get("labels_parts") or (), prior_paths)
        if verified_lbl is None:
            break
        lbl_cutoff = max_sig
        lbl_reused_rows = expected_rows
        lbl_prior_paths, lbl_prior_bytes = verified_lbl
        lbl_carried = tuple(dict(item) for item in prior_lbl_cps[: cp_idx + 1])
        break

    if x_cutoff is None and lbl_cutoff is None:
        return None

    raw_col_types = prior_meta.get("column_types") or {}
    raw_first_finite = prior_index.get("first_finite_session") or {}
    return PrefixReusePlan(
        prior_dataset_id=str(prior_bundle.get("dataset_id") or prior_meta.get("dataset_id") or ""),
        prior_anchor_paths=prior_anchor_paths,
        x_cutoff_session=x_cutoff,
        x_reused_rows=x_reused_rows,
        x_prior_paths=x_prior_paths,
        x_prior_bytes=x_prior_bytes,
        x_carried_checkpoints=x_carried,
        label_cutoff_session=lbl_cutoff,
        label_reused_rows=lbl_reused_rows,
        label_prior_paths=lbl_prior_paths,
        label_prior_bytes=lbl_prior_bytes,
        label_carried_checkpoints=lbl_carried,
        prior_tier1_columns=tuple(str(c) for c in (prior_meta.get("tier1_columns") or ())),
        prior_col_types={str(k): list(v) for k, v in raw_col_types.items()},
        prior_first_finite_session={str(k): str(v) for k, v in raw_first_finite.items()},
        prior_label_columns=tuple(str(c) for c in (prior_meta.get("label_columns") or ())),
    )


def load_prior_prefix_mask(prior_anchor_paths: Sequence[Path], cutoff_session: str) -> np.ndarray:
    """Read ``signal_session`` from verified prior anchor shards and return bool mask ``<= cutoff``."""
    cutoff_ord = date.fromisoformat(cutoff_session).toordinal()
    chunks: list[np.ndarray] = []
    for path in prior_anchor_paths:
        tbl = pq.read_table(path, columns=["signal_session"])
        ords = np.array([clocks.day(v).toordinal() for v in tbl.column(0).to_pylist()], dtype=np.int32)
        chunks.append(ords <= cutoff_ord)
    return np.concatenate(chunks) if chunks else np.empty(0, dtype=bool)


class _ParquetMaskedStream:
    """Row-group-streaming filtered reader over a sequence of Parquet shards."""

    def __init__(self, paths: Sequence[Path], row_mask: np.ndarray | None = None) -> None:
        self._paths = list(paths)
        self._mask = row_mask
        self._mask_offset = 0
        self._file_idx = 0
        self._cur_pf: pq.ParquetFile | None = None
        self._rg_idx = 0
        self._buf: pa.Table | None = None

    def _fill_next_group(self) -> bool:
        while self._file_idx < len(self._paths):
            if self._cur_pf is None:
                self._cur_pf = pq.ParquetFile(self._paths[self._file_idx])
                self._rg_idx = 0
            if self._rg_idx >= self._cur_pf.num_row_groups:
                self._cur_pf = None
                self._file_idx += 1
                continue
            tbl = self._cur_pf.read_row_group(self._rg_idx)
            self._rg_idx += 1
            n_rg = tbl.num_rows
            if self._mask is not None:
                rg_mask = self._mask[self._mask_offset : self._mask_offset + n_rg]
                self._mask_offset += n_rg
                if len(rg_mask) != n_rg:
                    raise ReuseSchemaChanged("Prior shard row count diverged from anchor mask")
                if not rg_mask.any():
                    continue
                if not rg_mask.all():
                    tbl = tbl.filter(pa.array(rg_mask, type=pa.bool_()))
            if tbl.num_rows > 0:
                self._buf = tbl if self._buf is None else pa.concat_tables([self._buf, tbl])
                return True
        return False

    def take(self, n: int) -> pa.Table:
        if n <= 0:
            raise ValueError("take(n) requires n > 0")
        while self._buf is None or self._buf.num_rows < n:
            if not self._fill_next_group():
                raise ReuseSchemaChanged("Unexpected EOF while streaming prior/tail shards")
        out = self._buf.slice(0, n)
        rem = self._buf.num_rows - n
        self._buf = self._buf.slice(n, rem) if rem > 0 else None
        return out

    def is_exhausted(self) -> bool:
        if self._buf is not None and self._buf.num_rows > 0:
            return False
        return not self._fill_next_group()


class _TableStream:
    """In-memory Arrow table stream supporting the same ``take`` / ``is_exhausted`` protocol."""

    def __init__(self, table: pa.Table) -> None:
        self._table = table
        self._offset = 0

    def take(self, n: int) -> pa.Table:
        if n <= 0 or self._offset + n > self._table.num_rows:
            raise ReuseSchemaChanged("Tail table row count diverged from merge mask")
        out = self._table.slice(self._offset, n)
        self._offset += n
        return out

    def is_exhausted(self) -> bool:
        return self._offset >= self._table.num_rows


def merge_parquet_parts_by_mask(
    *,
    curr_prefix_mask: np.ndarray,
    prior_paths: Sequence[Path],
    prior_prefix_mask: np.ndarray,
    tail_paths: Sequence[Path] | None = None,
    tail_table: pa.Table | None = None,
    out_dir: Path,
    prefix: str,
    rows_per_part: int,
    write_bounded_fn: Callable[..., list[dict[str, Any]]],
    on_progress: Callable[[str, str, int, int], None] | None = None,
    cancel_check: Callable[[], bool] | None = None,
) -> list[dict[str, Any]]:
    """Stream-merge verified prior prefix rows and newly computed tail rows in exact anchor order."""
    n_total = len(curr_prefix_mask)
    step = max(1, int(rows_per_part))
    prior_stream = _ParquetMaskedStream(prior_paths, prior_prefix_mask)
    tail_stream: _ParquetMaskedStream | _TableStream
    if tail_table is not None:
        tail_stream = _TableStream(tail_table)
    elif tail_paths is not None:
        tail_stream = _ParquetMaskedStream(tail_paths, None)
    else:
        raise ValueError("Provide either tail_paths or tail_table")

    out_parts: list[dict[str, Any]] = []
    n_chunks = (n_total + step - 1) // step
    for chunk_i, lo in enumerate(range(0, n_total, step)):
        if cancel_check is not None and cancel_check():
            raise RuntimeError("MATERIALIZE_CANCELLED")
        hi = min(n_total, lo + step)
        if on_progress is not None:
            on_progress("writing_training_bundle", f"merge:{prefix}-{chunk_i:05d}", chunk_i + 1, max(1, n_chunks))
        cmask = curr_prefix_mask[lo:hi]
        n_prev = int(cmask.sum())
        n_tail = int((hi - lo) - n_prev)
        if n_prev > 0 and n_tail == 0:
            merged = prior_stream.take(n_prev)
        elif n_tail > 0 and n_prev == 0:
            merged = tail_stream.take(n_tail)
        else:
            prev_tbl = prior_stream.take(n_prev)
            tail_tbl = tail_stream.take(n_tail)
            if list(prev_tbl.schema.names) != list(tail_tbl.schema.names):
                raise ReuseSchemaChanged("Prior and tail shard column order diverged during merge")
            if tail_tbl.schema != prev_tbl.schema:
                tail_tbl = tail_tbl.cast(prev_tbl.schema)
            take_idx = np.empty(hi - lo, dtype=np.int32)
            take_idx[cmask] = np.arange(n_prev, dtype=np.int32)
            take_idx[~cmask] = n_prev + np.arange(n_tail, dtype=np.int32)
            merged = pa.concat_tables([prev_tbl, tail_tbl]).take(pa.array(take_idx, type=pa.int32()))
            del prev_tbl, tail_tbl, take_idx
        written = write_bounded_fn(
            merged,
            out_dir,
            prefix,
            start_row=int(lo),
            next_part_idx=len(out_parts),
        )
        out_parts.extend(written)
        del merged
        gc.collect()
        pa.default_memory_pool().release_unused()

    if not prior_stream.is_exhausted() or not tail_stream.is_exhausted():
        raise ReuseSchemaChanged("Unconsumed rows remained after 2-way prefix merge")
    return out_parts


def compute_group_signatures(
    recipe: Mapping[str, Any],
    *,
    sec_clock: str,
    ordered_groups_fn: Any,
    feature_groups: Mapping[str, Any],
    group_columns_fn: Any,
) -> list[tuple[str, str, list[str]]]:
    """Compute deterministic ``(group_name, op_hash, kept_columns)`` tuples without building Stores."""
    exclude_set = {str(c) for c in (recipe.get("exclude_columns") or ())}
    op_hash_by_group: dict[str, str] = {}
    signatures: list[tuple[str, str, list[str]]] = []
    for gname, gcfg in ordered_groups_fn(
        [(g, c) for g, c in recipe["feature_groups"].items() if c.get("enabled", True)]
    ):
        spec = feature_groups[gname]
        merged_params = {
            **spec.default_params,
            **{k: v for k, v in gcfg.items() if k != "enabled"},
        }
        if sec_clock != "acceptance":
            merged_params["_sec_clock"] = sec_clock
        if spec.depends_on:
            merged_params["_deps"] = {dep: op_hash_by_group.get(dep, "absent") for dep in spec.depends_on}
        declared = list(group_columns_fn(gname, merged_params))
        op_hash = spec.operator_hash(merged_params)
        op_hash_by_group[gname] = op_hash
        kept = [c for c in declared if c not in exclude_set]
        signatures.append((gname, op_hash, kept))
    return signatures


def precompute_session_checkpoints(
    hasher: PrefixHasher,
    *,
    horizons: Sequence[int],
    plan: PrefixReusePlan | None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Build compact temporal checkpoints for both ``x_tier1`` and ``labels`` while Stores are live."""
    candidates_list = select_candidate_sessions(hasher.unique_signal_sessions())
    cal_sessions = [d.isoformat() for d in hasher.stores.prices.sessions]
    session_idx = hasher._session_idx
    max_horizon = max((int(h) for h in horizons), default=0)

    carried_x = {str(cp["max_signal_session"]): dict(cp) for cp in (plan.x_carried_checkpoints if plan else ())}
    carried_lbl = {str(cp["max_signal_session"]): dict(cp) for cp in (plan.label_carried_checkpoints if plan else ())}
    x_cut = plan.x_cutoff_session if plan else None
    lbl_cut = plan.label_cutoff_session if plan else None

    x_cps: list[dict[str, Any]] = []
    lbl_cps: list[dict[str, Any]] = []
    for max_sig in candidates_list:
        if x_cut is not None and max_sig <= x_cut and max_sig in carried_x:
            x_cps.append(carried_x[max_sig])
        else:
            fp_x = hasher.causal_fingerprint(max_sig)
            if fp_x is not None:
                x_cps.append(
                    {
                        "max_signal_session": max_sig,
                        "matched_rows": hasher.session_row_count(max_sig),
                        "causal_fingerprint": fp_x,
                    }
                )
        t_sig = session_idx.get(max_sig)
        if t_sig is None or t_sig + max_horizon + 2 >= len(cal_sessions):
            continue
        if lbl_cut is not None and max_sig <= lbl_cut and max_sig in carried_lbl:
            lbl_cps.append(carried_lbl[max_sig])
        else:
            max_exit = cal_sessions[t_sig + max_horizon + 2]
            fp_l = hasher.label_fingerprint(max_sig, max_exit)
            if fp_l is not None:
                lbl_cps.append(
                    {
                        "max_signal_session": max_sig,
                        "max_exit_session": max_exit,
                        "matched_rows": hasher.session_row_count(max_sig),
                        "label_fingerprint": fp_l,
                    }
                )
    return x_cps, lbl_cps


def finalize_reuse_index(
    dataset: Any,
    *,
    bundle_meta: Mapping[str, Any],
    config_fingerprint: str,
    whole_bundle_fingerprint: str,
    x_checkpoints: Sequence[Mapping[str, Any]],
    label_checkpoints: Sequence[Mapping[str, Any]],
    first_finite_session: Mapping[str, str],
    plan: PrefixReusePlan | None,
    reused_x_rows: int,
    reused_label_rows: int,
) -> dict[str, Any]:
    """Assemble ``reuse_index.json`` after all shards finish writing."""
    n_rows = int(bundle_meta["n_rows"])
    total_bytes = sum(int(e["size_bytes"]) for e in _collect_bundle_entries(bundle_meta))
    reused_bytes = 0
    if plan is not None and n_rows > 0:
        if reused_x_rows > 0:
            reused_bytes += int(plan.x_prior_bytes * min(1.0, reused_x_rows / n_rows))
        if reused_label_rows > 0:
            reused_bytes += int(plan.label_prior_bytes * min(1.0, reused_label_rows / n_rows))
    mode = "prefix" if (reused_x_rows > 0 or reused_label_rows > 0) else "cold"
    return {
        "schema_version": REUSE_INDEX_SCHEMA_VERSION,
        "dataset_id": str(dataset.id),
        "bundle_id": str(bundle_meta["bundle_id"]),
        "config_fingerprint": config_fingerprint,
        "whole_bundle_fingerprint": whole_bundle_fingerprint,
        "first_finite_session": dict(sorted(first_finite_session.items())),
        "x_session_checkpoints": [dict(cp) for cp in x_checkpoints],
        "label_session_checkpoints": [dict(cp) for cp in label_checkpoints],
        "reuse_stats": {
            "mode": mode,
            "prior_dataset_id": plan.prior_dataset_id if plan is not None else "",
            "x_cutoff_session": (plan.x_cutoff_session or "") if plan and reused_x_rows > 0 else "",
            "label_cutoff_session": (plan.label_cutoff_session or "") if plan and reused_label_rows > 0 else "",
            "reused_x_rows": int(reused_x_rows),
            "rebuilt_x_rows": max(0, n_rows - int(reused_x_rows)),
            "reused_label_rows": int(reused_label_rows),
            "rebuilt_label_rows": max(0, n_rows - int(reused_label_rows)),
            "total_rows": n_rows,
            "reused_bytes": reused_bytes,
            "total_bytes": total_bytes,
        },
    }


def write_reuse_index(path: str | Path, payload: Mapping[str, Any]) -> None:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(payload, separators=(",", ":"), sort_keys=True) + "\n", encoding="utf-8")
