"""Everything recorded, in one read: every run on a line, every day's models.

The console draws all runs and all model use over time, so these reads grow
with the history and are summed in SQL from JSON scalars: no frozen input, no
artifact and no model call is loaded. ``console_views`` states the same rules
in Python for one run's records; the tests hold the two together.
"""

from collections.abc import Iterable, Mapping
import dataclasses
from typing import Any, Protocol

import ziyixi_proto.newsletter.ui.v1.edition_pb as edition_pb
import ziyixi_proto.newsletter.ui.v1.model_call_pb as model_call_pb
import ziyixi_proto.newsletter.ui.v1.run_pb as run_pb

import newsletter.console_views as views

ENDED = frozenset({"ready", "blocked", "failed"})
STOPPED = frozenset({"blocked", "failed"})


def _whole(path: str) -> str:
    """A count in a call's record: anything but a number from 0 adds none."""
    return (
        f"CASE WHEN json_type(u.body,'{path}')='integer' "
        f"THEN MAX(0,json_extract(u.body,'{path}')) END"
    )


# One row per model call, then summed: views.usage_totals's own rules.
_CALLS = (
    "SELECT u.scope_id AS run, "
    "json_extract(u.body,'$.status')='failed' AS failed, "
    "COALESCE(json_extract(u.body,'$.partial'),0) AS partial, "
    "COALESCE(json_extract(u.body,'$.usage'),'{}')='{}' AS unseen, "
    + _whole("$.usage.input_tokens")
    + " AS input, "
    + _whole("$.usage.cached_input_tokens")
    + " AS cached, "
    + _whole("$.usage.output_tokens")
    + " AS output, "
    + _whole("$.estimated_cost_microusd")
    + " AS cost, "
    # views.reported_models: the first the Router reported, else the asked.
    "COALESCE((SELECT json_extract(r.value,'$.model') "
    "FROM json_each(u.body,'$.requests') r "
    "WHERE COALESCE(json_extract(r.value,'$.model'),'')!='' LIMIT 1), "
    "(SELECT m.value FROM json_each(u.body,'$.contributing_models') m "
    "WHERE COALESCE(m.value,'')!='' LIMIT 1), "
    "json_extract(u.body,'$.model'), '') AS model "
    "FROM model_usage u WHERE json_type(u.body,'$.id')='text'"
)
_SUMS = (
    "COUNT(*) AS calls, SUM(failed) AS failed, SUM(partial) AS partial, "
    "SUM(input) AS input, SUM(cached) AS cached, SUM(output) AS output, "
    "SUM(cost) AS cost, SUM(partial OR unseen) AS open"
)


class Reads(Protocol):
    """The console's snapshot, as far as the history reads it."""

    def has(self, *tables: str) -> bool:
        """Whether every table exists."""

    def rows(self, sql: str, args: Any = ()) -> list[Any]:
        """Every row of a fixed query."""


def _totals(row: Mapping[str, Any]) -> model_call_pb.UsageTotals:
    cost = row["cost"]
    return model_call_pb.UsageTotals(
        call_count=row["calls"],
        failed_count=row["failed"] or 0,
        partial_count=row["partial"] or 0,
        input_tokens=float(row["input"] or 0),
        cached_input_tokens=float(row["cached"] or 0),
        output_tokens=float(row["output"] or 0),
        estimated_cost_microusd=None if cost is None else float(cost),
        complete=not row["open"],
    )


def usage_days(snap: Reads) -> list[model_call_pb.ModelUsageDay]:
    """Every issue date's calls by model, the oldest date first."""
    if not snap.has("collection_runs", "model_usage"):
        return []
    return [
        model_call_pb.ModelUsageDay(
            issue_date=views.text(row["day"]),
            model=views.text(row["model"]),
            usage=_totals(row),
        )
        for row in snap.rows(
            f"SELECT json_extract(c.body,'$.issue_date') AS day, model, {_SUMS}"
            f" FROM ({_CALLS}) JOIN collection_runs c ON c.id=run "
            "GROUP BY day, model ORDER BY day, model"
        )
    ]


@dataclasses.dataclass(frozen=True)
class _Beside:
    """What other tables say of each run, by its ID."""

    usage: Mapping[str, model_call_pb.UsageTotals]
    started: Mapping[str, Any]
    parents: Mapping[str, str]
    deliveries: Mapping[str, Any]
    degraded: frozenset[str]


def _beside(snap: Reads) -> _Beside:
    usage: dict[str, model_call_pb.UsageTotals] = {}
    started: dict[str, Any] = {}
    parents: dict[str, str] = {}
    deliveries: dict[str, Any] = {}
    degraded: set[str] = set()
    if snap.has("model_usage"):
        usage = {
            str(row["run"]): _totals(row)
            for row in snap.rows(
                f"SELECT run, {_SUMS} FROM ({_CALLS}) GROUP BY run"
            )
        }
    if snap.has("workflow_runs"):
        for row in snap.rows(
            "SELECT id, json_extract(body,'$.created_at') AS started, "
            "EXISTS(SELECT 1 FROM json_each(r.body,'$.nodes') n "
            "WHERE json_extract(n.value,'$.degraded')) AS degraded "
            "FROM workflow_runs r"
        ):
            started[str(row["id"])] = row["started"]
            if row["degraded"]:
                degraded.add(str(row["id"]))
    if snap.has("workflow_story_replays"):
        parents = {
            str(row[0]): str(row[1])
            for row in snap.rows(
                "SELECT child_run_id, parent_run_id FROM workflow_story_replays"
            )
        }
    if snap.has("editions"):
        deliveries = {
            str(row[0]): row[1]
            for row in snap.rows(
                "SELECT id, json_extract(body,'$.delivery_state') FROM editions"
            )
        }
    return _Beside(usage, started, parents, deliveries, frozenset(degraded))


def runs(snap: Reads, limit: int) -> Iterable[tuple[run_pb.Run, bool]]:
    """Every run's list view, the newest first, and whether it had trouble.

    What stopped or degraded a run is the caller's to add: that needs the
    run's graph, attempts and calls, which few runs do.
    """
    if not snap.has("collection_runs"):
        return
    beside = _beside(snap)
    for row in snap.rows(
        "SELECT id, request_key, state, "
        "json_extract(body,'$.issue_date') AS issue_date, "
        "json_extract(body,'$.edition_id') AS edition_id, "
        "json_extract(body,'$.error_code') AS error_code, "
        "json_extract(body,'$.created_at') AS created_at, "
        "json_extract(body,'$.updated_at') AS updated_at "
        "FROM collection_runs ORDER BY issue_date DESC, rowid DESC LIMIT ?",
        [limit],
    ):
        run_id, state = str(row["id"]), str(row["state"])
        issue_date = views.text(row["issue_date"])
        edition_id = str(row["edition_id"] or "")
        yield (
            run_pb.Run(
                name="runs/" + run_id,
                issue_date=issue_date,
                trigger=views.run_trigger(
                    request_key=str(row["request_key"]),
                    issue_date=issue_date,
                    parent_run=beside.parents.get(run_id, ""),
                ),
                state=views.run_state(state),
                stop_reason=views.text(row["error_code"])
                if state in STOPPED
                else "",
                create_time=views.timestamp(row["created_at"]),
                start_time=views.timestamp(beside.started.get(run_id)),
                end_time=views.timestamp(row["updated_at"])
                if state in ENDED
                else None,
                edition="editions/" + edition_id if edition_id else "",
                delivery_state=views.DELIVERY_STATES.get(
                    str(beside.deliveries.get(edition_id)),
                    edition_pb.Delivery_State.UNSPECIFIED,
                ),
                usage=beside.usage.get(run_id) or views.usage_totals([]),
            ),
            state in STOPPED or run_id in beside.degraded,
        )
