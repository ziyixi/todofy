"""Opt-in embedding-peer-relative fundamentals and events (off in the default recipe).

For each anchor, the peers are the issuers whose latest point-in-time 10-K Item 1
embedding (same ``model_id``) has the highest cosine similarity with the issuer's own,
restricted to issuers with an anchor in the same session. A target column ``f`` becomes
``f_i - sum_j w_ij f_j / sum_j w_ij`` over peers with a finite ``f_j`` (cosine weights).
Peer values come from the peers' own anchors in the same session, read from the
already-verified parts of the source groups.
"""

from __future__ import annotations

from collections import Counter
from collections.abc import Mapping
from typing import Any

import numpy as np
import pandas as pd

from .. import clocks
from ..feature_groups import GroupBuildContext, register_feature_group
from .signals import _decode_embedding_blob

# (output column, source group, source column)
EMB_REL_TARGETS: tuple[tuple[str, str, str], ...] = (
    ("emb_rel_earn_sue_eps", "earnings_pead_sue", "earn_sue_eps"),
    ("emb_rel_ev8k_buyback_pct_mcap", "llm_filing_semantics", "ev8k_buyback_pct_mcap"),
    (
        "emb_rel_ev8k_exec_departure_sev",
        "llm_filing_semantics",
        "ev8k_exec_departure_sev",
    ),
    ("emb_rel_ev8k_mna_sentiment", "llm_filing_semantics", "ev8k_mna_sentiment"),
    ("emb_rel_gross_margin_ttm", "fundamental_quality", "gross_margin_ttm_value"),
    ("emb_rel_roa_ttm", "fundamental_quality", "roa_ttm_value"),
    ("emb_rel_val_net_payout_yield", "valuation_dynamic", "val_net_payout_yield"),
    ("emb_rel_txt_jac_full", "filing_text_change", "txt_jac_full"),
)
EMB_REL_COLUMNS: tuple[str, ...] = (
    *(out for out, _g, _c in EMB_REL_TARGETS),
    "emb_rel_n_peers",
)
EMB_REL_SOURCE_GROUPS: tuple[str, ...] = tuple(
    dict.fromkeys(g for _o, g, _c in EMB_REL_TARGETS)
)


def _embedding_index(
    ctx: GroupBuildContext, model_id: str | None
) -> tuple[dict[str, tuple[np.ndarray, list[np.ndarray]]], dict[str, Any]]:
    """PIT ``cik -> (available_ns sorted, vectors)`` for one embedding model and dimension."""
    info: dict[str, Any] = {"model_id": None, "rows": 0, "rows_other_model": 0}
    if "sec_item1_embeddings" not in ctx.families or not hasattr(ctx.version, "family"):
        return {}, info
    emb = ctx.version.family("sec_item1_embeddings")
    if emb is None or emb.empty or "cik" not in emb.columns:
        return {}, info
    vec_col = next(
        (c for c in ("vector_f16_blob", "embedding") if c in emb.columns), None
    )
    if vec_col is None:
        return {}, info
    if "model_id" in emb.columns:
        models = emb["model_id"].astype(object).where(emb["model_id"].notna(), "")
        models = models.astype(str)
        if model_id is None:
            counts = Counter(m for m in models.tolist() if m)
            # Most frequent model; ties resolve to the smallest id for determinism.
            model_id = min(counts, key=lambda m: (-counts[m], m)) if counts else None
        keep = (models == model_id).to_numpy() if model_id is not None else None
        if keep is not None:
            info["rows_other_model"] = int((~keep).sum())
            emb = emb.loc[keep]
    info["model_id"] = model_id
    if emb.empty:
        return {}, info
    acc_col = next(
        c for c in ("accepted_at", "available_at", "filing_date") if c in emb.columns
    )
    pub_ns = clocks.instants(emb[acc_col].to_numpy(dtype=object))
    if ctx.time_policy == "observed_content" and "observed_at" in emb.columns:
        obs_ns = clocks.instants(emb["observed_at"].to_numpy(dtype=object))
        avail_ns = clocks.available_at(
            pub_ns, pub_ns == clocks.NAT, "observed_content", [obs_ns]
        )
    else:
        avail_ns = pub_ns
    dims = (
        pd.to_numeric(emb["dim"], errors="coerce").fillna(0).astype(int).tolist()
        if "dim" in emb.columns
        else [0] * len(emb)
    )
    ciks = emb["cik"].astype(str).str.strip().str.zfill(10).tolist()
    decoded: list[tuple[str, int, np.ndarray]] = []
    for av_i, cik_s, dim_i, blob in zip(
        avail_ns.tolist(), ciks, dims, emb[vec_col].tolist(), strict=True
    ):
        if av_i == clocks.NAT or not cik_s.isdigit():
            continue
        vec = _decode_embedding_blob(blob, dim_i if dim_i > 0 else None)
        if vec is not None:
            decoded.append((cik_s, int(av_i), vec))
    if not decoded:
        return {}, info
    dim_counts = Counter(int(v.size) for _c, _a, v in decoded)
    target_dim = min(dim_counts, key=lambda d: (-dim_counts[d], d))
    by_cik: dict[str, list[tuple[int, np.ndarray]]] = {}
    for cik_s, av_i, vec in decoded:
        if int(vec.size) == target_dim:
            by_cik.setdefault(cik_s, []).append((av_i, vec))
            info["rows"] += 1
    out: dict[str, tuple[np.ndarray, list[np.ndarray]]] = {}
    for cik_s, items in by_cik.items():
        items.sort(key=lambda pair: pair[0])
        out[cik_s] = (
            np.array([a for a, _v in items], dtype=np.int64),
            [v for _a, v in items],
        )
    info["dim"] = int(target_dim)
    return out, info


@register_feature_group(
    "embedding_peer_relative",
    columns=EMB_REL_COLUMNS,
    default_params={"top_k": 10, "min_cosine": 0.25, "model_id": None},
    description="PIT 10-K Item 1 embedding-peer-relative earnings surprise, 8-K events, "
    "margins, payout and filing text change (one embedding model).",
    depends_on=EMB_REL_SOURCE_GROUPS,
)
def build_embedding_peer_relative(
    ctx: GroupBuildContext, params: Mapping[str, Any]
) -> pd.DataFrame:
    af = ctx.stores.anchors.frame
    n = len(af)
    data = {col: np.full(n, np.nan, dtype=np.float32) for col in EMB_REL_COLUMNS}
    top_k = max(1, int(params.get("top_k", 10)))
    min_cos = float(params.get("min_cosine", 0.25))
    raw_model = params.get("model_id")
    model_param = str(raw_model) if raw_model not in (None, "") else None

    targets = np.full((n, len(EMB_REL_TARGETS)), np.nan, dtype=np.float64)
    for group in EMB_REL_SOURCE_GROUPS:
        members = [(j, c) for j, (_o, g, c) in enumerate(EMB_REL_TARGETS) if g == group]
        frame = ctx.group_frame(group, [c for _j, c in members])
        for j, col in members:
            targets[:, j] = frame[col].to_numpy(dtype=np.float64)
        del frame

    by_cik, info = _embedding_index(ctx, model_param) if n else ({}, {})
    ctx.report["embedding_peer_relative"] = {
        **info,
        "requested_model_id": model_param,
    }
    if n == 0 or not by_cik:
        return pd.DataFrame(data, index=af.index)

    ciks_arr = ctx.ciks.astype(object).fillna("").astype(str).to_numpy()
    si = af["session_idx"].to_numpy(dtype=np.int64, copy=False)
    dec_ns = clocks.instants(af["decision_at"].to_numpy(dtype=object))
    order = np.argsort(si, kind="mergesort")
    si_sorted = si[order]
    cuts = np.flatnonzero(np.diff(si_sorted)) + 1
    starts = np.concatenate(([0], cuts))
    ends = np.concatenate((cuts, [n]))

    for s_pos, e_pos in zip(starts.tolist(), ends.tolist(), strict=True):
        rows = order[s_pos:e_pos]
        # One representative row (first in anchor order) and one vector per issuer.
        rep_row: dict[str, int] = {}
        row_cik: dict[int, str] = {}
        vecs: dict[str, np.ndarray] = {}
        for r_i in sorted(rows.tolist()):
            c_s = str(ciks_arr[r_i]).strip()
            c_pad = c_s.zfill(10) if c_s.isdigit() else ""
            d_i = int(dec_ns[r_i])
            if not c_pad or d_i == clocks.NAT or c_pad not in by_cik:
                continue
            if c_pad not in vecs:
                av_arr, vec_list = by_cik[c_pad]
                pos_v = int(np.searchsorted(av_arr, d_i, side="right")) - 1
                if pos_v < 0:
                    continue
                vecs[c_pad] = vec_list[pos_v]
                rep_row[c_pad] = r_i
            row_cik[r_i] = c_pad
        if not row_cik:
            continue
        issuers = list(vecs)
        loc = {c: k for k, c in enumerate(issuers)}
        mat = np.vstack([vecs[c] for c in issuers]).astype(np.float32, copy=False)
        sims = (mat @ mat.T).astype(np.float64)
        np.fill_diagonal(sims, -np.inf)
        peer_vals = targets[[rep_row[c] for c in issuers]]
        k_eff = min(top_k, len(issuers) - 1)
        for r_i, c_pad in row_cik.items():
            if k_eff <= 0:
                data["emb_rel_n_peers"][r_i] = 0.0
                continue
            s_row = sims[loc[c_pad]]
            cand = np.argsort(-s_row, kind="stable")[:k_eff]
            good = cand[np.isfinite(s_row[cand]) & (s_row[cand] >= min_cos)]
            data["emb_rel_n_peers"][r_i] = float(len(good))
            if not len(good):
                continue
            w = s_row[good]
            own = targets[r_i]
            for j, (out_col, _g, _c) in enumerate(EMB_REL_TARGETS):
                if not np.isfinite(own[j]):
                    continue
                pv = peer_vals[good, j]
                ok = np.isfinite(pv)
                if ok.any():
                    wk = w[ok]
                    data[out_col][r_i] = np.float32(
                        own[j] - float(np.dot(wk, pv[ok]) / np.sum(wk))
                    )

    return pd.DataFrame(data, index=af.index)
