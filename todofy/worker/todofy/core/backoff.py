"""Retry timing: durable row backoff, an upstream Retry-After bound and time budgets.

Durable backoff and the summary give-up rule come from mail_inbox_worker.go:75-105
(@ 6c46ed4); the budgets from the v2 plan §5.3-§5.4. All values are seconds.
"""

from .vocab import Code

MINUTE = 60
HOUR = 60 * MINUTE
DAY = 24 * HOUR

BACKOFF_BASE = MINUTE
BACKOFF_MAX_EXPONENT = 8  # caps the delay at 256 minutes
SUMMARY_GIVE_UP_ATTEMPTS = 12
SUMMARY_RETRY_WINDOW = 7 * DAY
MAX_RETRY_AFTER = DAY
SUMMARY_CRASH_LIMIT = 3
WATCHDOG = 7 * MINUTE

GEMINI_STEP_BUDGET = 180
REPORT_ON_DEMAND_BUDGET = 180

# Outages and quota heal with time, so they get the week-long window; a
# rejected request is retried only up to the attempt floor.
_TRANSIENT_SUMMARY_CODES = frozenset({Code.SUMMARY_FAILED, Code.LLM_QUOTA})


def retry_delay(attempts: int, base: float = BACKOFF_BASE) -> float:
    """Delay after a row's ``attempts`` earlier failures: base·2^n, n capped at 8."""
    return base * 2 ** min(max(attempts, 0), BACKOFF_MAX_EXPONENT)


def postpone_delay(attempts: int, retry_after: float = 0.0, base: float = BACKOFF_BASE) -> float:
    """Durable delay that also honours an upstream Retry-After, bounded to a day."""
    return max(retry_delay(attempts, base), min(retry_after, MAX_RETRY_AFTER))


def summary_gives_up(attempts: int, code: str, age: float) -> bool:
    """Whether a failed summary step moves the row to ``failed_summary``.

    ``attempts`` counts earlier failures (before this one) and ``age`` is the
    time since the event arrived.
    """
    if code == Code.LLM_BUDGET_EXHAUSTED or attempts < SUMMARY_GIVE_UP_ATTEMPTS:
        return False
    return code not in _TRANSIENT_SUMMARY_CODES or age >= SUMMARY_RETRY_WINDOW
