"""Every D1 statement the Worker runs, grouped by the runtime module that owns it.

Each statement is a module-level ``Query`` naming the index it must use;
tests/unit/test_schema_sql.py finds them all and checks their query plans
against migrations/. SQLite uses a partial index only when the query repeats
its WHERE terms, so "active" is always spelled as the ``ACTIVE`` IN list.
"""

from collections.abc import Iterable
from typing import NamedTuple

from ..vocab import ALWAYS_ATTENTION_STATES, TERMINAL_STATES, EventState


class Query(NamedTuple):
    sql: str
    # The index the statement's query plan must use (named so as not to hide tuple.index).
    index_name: str
    sort_allowed: bool = False  # only when the sort sees rows already bounded by the index


def sql_list(values: Iterable[str]) -> str:
    return ", ".join(f"'{value}'" for value in values)


ACTIVE_STATES = tuple(state for state in EventState if state not in TERMINAL_STATES)
ACTIVE = f"state IN ({sql_list(ACTIVE_STATES)})"
# The rows the alarm summarises. Rows a release before 2026-10-21 left in summarized or todo_created to create a
# task are gone (migrations/0014_retire_task_writes.sql refused to run while any was left).
DUE = f"state IN ({sql_list([EventState.PENDING])})"
# Canary events (contracts/ops-v1) are processed but never counted, listed or reminded of.
REAL_MAIL = "canary_run_id IS NULL"
# Bind the attention cutoff (now - ATTENTION_AGE_SECONDS) to the placeholder.
ATTENTION = f"(state IN ({sql_list(sorted(ALWAYS_ATTENTION_STATES))}) OR created_at <= ?)"
