"""Frozen research dataset constants, read contracts, family registry and metric maps."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from datetime import time, timedelta
from types import MappingProxyType

__version__ = "2.9.0"
API = "v1"

# The newest manifest layout this SDK reads; client_min_version is checked separately.
MANIFEST_SCHEMA_MAX = 3
NEW_YORK_ZONE = "America/New_York"
POLICIES: tuple[str, ...] = ("public_reconstructed", "observed_content")
TIME_POLICY_VERSION = 2
# One information cutoff for history and live use: a row (asset, signal session T) is
# decided at 06:00 New York on the entry session t and sees what was public at or
# before that instant. Its event window is (06:00 on T, 06:00 on t].
DECISION_TIME = time(6, 0)
# observed_content also needs each capture by 09:00 New York on t (06:00 + 3 h).
CAPTURE_GRACE = timedelta(hours=3)
# SEC disseminates a filing no earlier than 06:00 New York on its filing date.
SEC_DISSEMINATION_START = time(6, 0)
LABEL_OPEN_TIME = time(9, 30)
LABEL_CLOSE_TIME = time(16, 0)
# Articles of one story (same story key) within this span count once per security.
STORY_WINDOW = timedelta(hours=72)
RANK_WINDOW_SESSIONS = 21

# Candidates and labels.
SAMPLINGS: tuple[str, ...] = ("daily", "weekly", "monthly")
DEFAULT_HORIZONS: tuple[int, ...] = (5, 21, 63, 126)
MAX_HORIZON = 756
# Monthly point-in-time membership rule used when universe="pit" and the manifest
# names no universe_rule.rule_version.
DEFAULT_UNIVERSE_RULE = "pit-largecap-v2"
# Default candidate sets keep these security types when the universe records one.
CANDIDATE_SECURITY_TYPES = frozenset({"common", "common_presumed"})
# Reader assumption for an exit whose terminal value is not a stored fact: a performance
# delisting loses 30 % from the last close (Shumway 1997); None masks the label.
DEFAULT_TERMINAL_POLICY: Mapping[str, float | None] = MappingProxyType(
    {"performance": -0.30, "unknown": None}
)
# Exit types of the delistings family: the keys terminal_policy accepts.
EXIT_TYPES = frozenset(
    {
        "cash_merger",
        "stock_merger",
        "stock_and_cash_merger",
        "worthless",
        "performance",
        "merger_terms_unknown",
        "unknown",
    }
)
# Neutralized labels fall back to the session mean below this many group members.
NEUTRAL_MIN_GROUP = 5
SIZE_GROUPS = 5
# Physical sanity bound for a point-in-time market capitalization in USD (20 trillion):
# larger values are data errors and are treated as missing by size-weighted helpers.
MCAP_BOUND_USD = 2e13

FIELDS: tuple[str, ...] = (
    "asset_id",
    "symbol",
    "adjustment",
    "date",
    "open",
    "high",
    "low",
    "close",
    "volume",
    "vwap",
    "trade_count",
    "source_asof",
)


@dataclass(frozen=True)
class SourceContract:
    """How the reader understands one event source."""

    clock: str  # "sec_filing" | "provider" | "none"
    timezone: str  # date-precision zone unless the manifest names another
    counts: bool  # produces count and coverage features
    countable_partial: frozenset[str] = frozenset()  # partial codes still countable
    read_complete_codes: frozenset[str] = (
        frozenset()
    )  # countable, labelled read_complete
    count_forms: frozenset[str] | None = None  # form filter of the count feature


# The meaning of the sec count features stays the pre-2.0 form set in every version;
# newer forms feed only dedicated event specifications.
LEGACY_SEC_COUNT_FORMS = frozenset({"8-K", "10-K", "10-Q", "6-K", "20-F"})
_HISTORY_LIMIT = frozenset({"SOURCE_HISTORY_LIMIT"})

SOURCE_CONTRACTS: dict[str, SourceContract] = {
    "sec": SourceContract(
        "sec_filing",
        NEW_YORK_ZONE,
        True,
        _HISTORY_LIMIT,
        count_forms=LEGACY_SEC_COUNT_FORMS,
    ),
    # Exhibit text for later features only: the filing itself is already counted by sec.
    "sec_earnings_release": SourceContract(
        "sec_filing", NEW_YORK_ZONE, False, _HISTORY_LIMIT
    ),
    "alpaca_news": SourceContract(
        "provider",
        NEW_YORK_ZONE,
        True,
        _HISTORY_LIMIT,
        frozenset({"SOURCE_PUBLICATION_COVERAGE_UNKNOWN"}),
    ),
    "finnhub_news": SourceContract("provider", NEW_YORK_ZONE, True, _HISTORY_LIMIT),
    # Calendar rows without a publication clock: no count features.
    "alpaca_actions": SourceContract("none", NEW_YORK_ZONE, False),
    "finnhub_earnings": SourceContract("none", NEW_YORK_ZONE, False),
}
# Readable sources. Rows of any other source are skipped and counted, never fatal.
SOURCES: tuple[str, ...] = tuple(SOURCE_CONTRACTS)
SEC_SOURCES: tuple[str, ...] = ("sec", "sec_earnings_release")
COUNT_SOURCES: tuple[str, ...] = tuple(
    name for name, contract in SOURCE_CONTRACTS.items() if contract.counts
)

# Coverage classes of a source check (status + error code):
# countable (checked/empty/not_changed without a code, the contract's partial codes),
# veto (identity cannot prove the security's ticker or issuer for the window),
# na (the security had no own session in the window), soft (every other windowed
# partial or failure) and unbounded (no window). Countable, veto and na checks repaint
# days in check order; soft checks repaint only days that are not countable.
VETO_CODES = frozenset(
    {"SOURCE_SYMBOL_UNVERIFIED", "SEC_PREDECESSOR_UNMAPPED", "IDENTITY_REFETCH_PENDING"}
)
NOT_LISTED_CODES = frozenset({"IDENTITY_NOT_LISTED"})


@dataclass(frozen=True)
class FamilySpec:
    """How the reader filters one frozen data family."""

    identity: str  # "asset_id" | "cik" | "series_id" | "none"
    part_clock: str | None  # clock indexed in part_index for date pruning
    schema_versions: frozenset[int]
    evaluation_only: bool = False  # never joinable as a feature


_V1 = frozenset({1})
# Schema version 2 of a version family (3 of event_observations) drops its hash and
# surrogate columns (observation_id, content_hash, inputs_hash, version_id; fact_id
# comes back through derived_columns); event_observations 3 also moves title, summary
# and source_url to event_text.
_V12 = frozenset({1, 2})
# The text event_observations 3 stores or moves to event_text (relocated_columns).
EVENT_TEXT_COLUMNS: tuple[str, ...] = ("title", "summary", "source_url")
FAMILY_SPECS: dict[str, FamilySpec] = {
    "events": FamilySpec("asset_id", "event_date", _V12),
    "event_observations": FamilySpec(
        "asset_id", "observation_recorded_at", frozenset({1, 2, 3})
    ),
    # Text of each event version whose title, summary or source_url changed.
    "event_text": FamilySpec("none", None, _V1),
    "source_checks": FamilySpec("asset_id", "checked_at", _V1),
    "price_coverage": FamilySpec("asset_id", None, _V1),
    "security_history": FamilySpec("asset_id", "observed_at", _V12),
    "earnings_observations": FamilySpec("asset_id", "observed_at", _V12),
    "earnings_announcements": FamilySpec("asset_id", "public_at", _V1),
    "fundamentals": FamilySpec("cik", None, _V12),
    "financial_checks": FamilySpec("cik", "checked_at", _V1),
    "issuer_profiles": FamilySpec("cik", "observed_at", _V12),
    "share_classes": FamilySpec("cik", None, _V12),
    "share_class_checks": FamilySpec("cik", "checked_at", _V1),
    "symbol_history": FamilySpec("asset_id", None, _V1),
    "issuer_history": FamilySpec("asset_id", None, _V1),
    "news_versions": FamilySpec("none", "observed_at", _V12),
    # Label and corporate-action inputs: monthly membership, exits, actions and returns.
    "universe_membership": FamilySpec("asset_id", "effective_from", _V12),
    "delistings": FamilySpec("asset_id", "observed_at", _V12),
    "corporate_actions": FamilySpec("asset_id", "effect_date", _V1),
    "daily_returns": FamilySpec("asset_id", "date", _V1),
    "return_reconciliation": FamilySpec("asset_id", "date", _V1),
    "index_holdings": FamilySpec("none", "filed_date", _V1),
    # Reference, alternative, identifier, and evaluation-only data families.
    "reference_series": FamilySpec("series_id", "available_at", _V1),
    "reference_checks": FamilySpec("none", "checked_at", _V1),
    "short_interest": FamilySpec("asset_id", "available_at", _V1),
    "insider_transactions": FamilySpec("cik", "available_at", _V1),
    "borrow_availability": FamilySpec("asset_id", "available_at", _V1),
    "security_identifiers": FamilySpec("asset_id", None, _V1),
    "factor_returns": FamilySpec("none", "date", _V1, evaluation_only=True),
    "text_changes": FamilySpec("cik", "available_at", _V1),
    # Earnings release document captures and structured LLM extraction families.
    "release_documents": FamilySpec("cik", "accepted_at", _V1),
    "extraction_results": FamilySpec("cik", "recorded_at", _V1),
    "extraction_facts": FamilySpec("cik", "accepted_at", _V1),
    # Data v2 open-weight Item 1 embeddings, 10-K/10-Q paragraph diff scores & 8-K event facts.
    "sec_item1_embeddings": FamilySpec("cik", "filing_date", _V1),
    "sec_filing_diffs": FamilySpec("cik", "accepted_at", _V1),
    "sec_8k_events": FamilySpec("cik", "accepted_at", _V1),
}
DATA_FAMILIES: tuple[str, ...] = tuple(FAMILY_SPECS)

KEYS: list[str] = ["asset_id", "signal_session"]

DURATION_METRICS: dict[str, str] = {
    "revenue": "USD",
    "gross_profit": "USD",
    "operating_income": "USD",
    "net_income": "USD",
    "operating_cash_flow": "USD",
    "capex": "USD",
    "diluted_eps": "USD/shares",
    "weighted_average_shares_basic": "shares",
    "weighted_average_shares_diluted": "shares",
}

INSTANT_METRICS: dict[str, str] = {
    "cash": "USD",
    "total_assets": "USD",
    "total_liabilities": "USD",
    "equity": "USD",
    "shares_outstanding": "shares",
}

ALL_METRICS: dict[str, str] = {
    **DURATION_METRICS,
    **INSTANT_METRICS,
}

RATIO_METRICS: tuple[str, ...] = (
    "gross_margin",
    "operating_margin",
    "net_margin",
    "free_cash_flow",
    "free_cash_flow_margin",
    "revenue_yoy",
)

# 10-Q cash-flow statements are year-to-date, so a "quarter" value of these metrics is
# up to a year old. Default quarterly columns omit them until derived quarters exist;
# explicit requests still return them.
QUARTER_DEFAULT_EXCLUDED_METRICS: tuple[str, ...] = ("operating_cash_flow", "capex")
QUARTER_DEFAULT_EXCLUDED_RATIOS: tuple[str, ...] = (
    "free_cash_flow",
    "free_cash_flow_margin",
)

EARNINGS_FEATURES: tuple[str, ...] = (
    "earn_days_since",
    "earn_sessions_since",
    "earn_last_kind",
    "earn_candidates_in_period",
    "earn_volume_ratio",
    "earn_ear",
    "earn_ear_pending",
    "earn_ear_prev",
    "earn_days_until_next_est",
    "earn_next_basis",
    "earn_next_overdue",
    "earn_sue_eps",
    "earn_sue_eps_price",
    "earn_sue_revenue",
    "earn_sue_period_end",
    "earn_sue_age_days",
    "earn_sue_basis",
    "earn_sue_approximate",
    "earn_sue_stale",
)

EXTRA_GROUPS: tuple[str, ...] = (
    "reference",
    "market_etf",
    "insider",
    "short_interest",
    "text_change",
    "borrow",
)
DEFAULT_EXTRA_GROUPS: tuple[str, ...] = EXTRA_GROUPS[:-1]

REFERENCE_ETFS: tuple[str, ...] = (
    "SPY",
    "IWB",
    "IWM",
    "QQQ",
    "MDY",
    "RSP",
    "IWD",
    "IWF",
    "XLB",
    "XLC",
    "XLE",
    "XLF",
    "XLI",
    "XLK",
    "XLP",
    "XLRE",
    "XLU",
    "XLV",
    "XLY",
)


def _series_meta(group: str, units: str, transform: str) -> Mapping[str, str]:
    return MappingProxyType({"group": group, "units": units, "transform": transform})


REFERENCE_SERIES: Mapping[str, Mapping[str, str]] = MappingProxyType(
    {
        # Rates (percent -> divide by 100).
        "DGS3MO": _series_meta("rates", "percent", "divide_100"),
        "DGS1": _series_meta("rates", "percent", "divide_100"),
        "DGS2": _series_meta("rates", "percent", "divide_100"),
        "DGS5": _series_meta("rates", "percent", "divide_100"),
        "DGS10": _series_meta("rates", "percent", "divide_100"),
        "DGS30": _series_meta("rates", "percent", "divide_100"),
        "DTB3": _series_meta("rates", "percent", "divide_100"),
        "DFF": _series_meta("rates", "percent", "divide_100"),
        "DFII10": _series_meta("rates", "percent", "divide_100"),
        "T10YIE": _series_meta("rates", "percent", "divide_100"),
        # Credit spreads (percent -> divide by 100).
        "BAA10Y": _series_meta("credit", "percent", "divide_100"),
        "AAA10Y": _series_meta("credit", "percent", "divide_100"),
        # Volatility indices (index level).
        "VIXCLS": _series_meta("vol", "index", "level"),
        "VXVCLS": _series_meta("vol", "index", "level"),
        # Macro market levels (21-observation log return).
        "DTWEXBGS": _series_meta("macro_market", "index", "log_return"),
        "DCOILWTICO": _series_meta("macro_market", "usd_per_barrel", "log_return"),
        # Foreign exchange spot series (USD per unit for DEXUS**, units per USD for DEX**US).
        "DEXUSEU": _series_meta("fx", "usd_per_unit", "log_return"),
        "DEXUSUK": _series_meta("fx", "usd_per_unit", "log_return"),
        "DEXJPUS": _series_meta("fx", "units_per_usd", "log_return"),
        "DEXCAUS": _series_meta("fx", "units_per_usd", "log_return"),
        "DEXSZUS": _series_meta("fx", "units_per_usd", "log_return"),
        "DEXCHUS": _series_meta("fx", "units_per_usd", "log_return"),
        "DEXUSAL": _series_meta("fx", "usd_per_unit", "log_return"),
        "DEXHKUS": _series_meta("fx", "units_per_usd", "log_return"),
        "DEXKOUS": _series_meta("fx", "units_per_usd", "log_return"),
        "DEXINUS": _series_meta("fx", "units_per_usd", "log_return"),
        "DEXBZUS": _series_meta("fx", "units_per_usd", "log_return"),
        "DEXMXUS": _series_meta("fx", "units_per_usd", "log_return"),
        "DEXSDUS": _series_meta("fx", "units_per_usd", "log_return"),
        "DEXNOUS": _series_meta("fx", "units_per_usd", "log_return"),
        "DEXDNUS": _series_meta("fx", "units_per_usd", "log_return"),
        "DEXSIUS": _series_meta("fx", "units_per_usd", "log_return"),
        "DEXTAUS": _series_meta("fx", "units_per_usd", "log_return"),
        "DEXSFUS": _series_meta("fx", "units_per_usd", "log_return"),
        "DEXUSNZ": _series_meta("fx", "usd_per_unit", "log_return"),
        "DEXTHUS": _series_meta("fx", "units_per_usd", "log_return"),
        # 7x24 Crypto daily & causal NY clock snapshots.
        "CBBTCUSD": _series_meta("crypto", "usd", "log_return"),
        "CBETHUSD": _series_meta("crypto", "usd", "log_return"),
        "ALPACA_BTC_CLOSE16": _series_meta("crypto", "usd", "log_return"),
        "ALPACA_BTC_PRE06": _series_meta("crypto", "usd", "log_return"),
        "ALPACA_ETH_CLOSE16": _series_meta("crypto", "usd", "log_return"),
        "ALPACA_ETH_PRE06": _series_meta("crypto", "usd", "log_return"),
    }
)
