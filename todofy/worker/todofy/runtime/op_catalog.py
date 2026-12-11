"""ops.catalog.v1 inside TodofyCore (core/op_catalog.py has the rules): the run ledger and the alarm's step of a run.

The ledger is the object's SQLite (``op_runs``), beside the guard: not D1, so no backup holds it and a restore into a
new database leaves it as it is (a run already accepted then reads ``failed``/``maintenance``, the restore's switch).
A run's row is written when it is accepted or refused, at each moment of an attempt and once more when it ends; its
work (the events it took and how far it got) lives in the same row, so a run and its work never disagree.

The object runs one call at a time between awaits, so each sequence below without an await is atomic: runOp checks
the ledger again after its one D1 read before it records the run. While the alarm runs, only its own step ends a run
for its age (``run_expired``): a runOp or getOpRun then reads an expired run as it is (a new one is refused ``busy``),
so no other call ends the run between an attempt's begin and its end, and every model call is charged to an open run.
The switches are deployment variables, fixed for an object's life, and pause_processing's hold (runtime/ops.py); the
alarm makes no attempt under either, so a switch or the hold may end a run at any call.

A pause_processing run (core/op_catalog.py) reads nothing outside the object: it sets or ends the hold and ends in the
same sequence, its counters kept in its row's ``work``.

D1 budget: runOp makes one indexed read (``ledger.STUCK``, at most MAX_EVENTS rows) only for a run every other rule
lets start; getOpRun none; each step of a run one primary-key read plus the summary's own statements.
"""

import json
from typing import Any

from todofy.core import op_catalog as rules
from todofy.core import ops as ops_rules
from todofy.core.sql import ledger as ledger_sql
from todofy.runtime import ledger
from todofy.runtime.config import source_id
from todofy.runtime.interop import now_ms as clock_ms
from todofy.runtime.ops import set_pause, switches

DO_SCHEMA = (
    (
        "CREATE TABLE IF NOT EXISTS op_runs (run_id TEXT PRIMARY KEY, input TEXT NOT NULL, op TEXT NOT NULL,"
        " day TEXT NOT NULL, started_ms INTEGER NOT NULL, outcome TEXT, code TEXT, finished_ms INTEGER, work TEXT)"
        " WITHOUT ROWID"
    ),
    "CREATE INDEX IF NOT EXISTS op_runs_day ON op_runs (op, day)",
    "CREATE INDEX IF NOT EXISTS op_runs_started ON op_runs (started_ms)",
    # The one unfinished run, read by every alarm that has no due mail.
    "CREATE INDEX IF NOT EXISTS op_runs_open ON op_runs (started_ms) WHERE outcome IS NULL",
)
COLUMNS = "run_id, input, op, started_ms, outcome, code, finished_ms, work"
STARTED = "(outcome IS NULL OR outcome <> 'refused')"


class LedgerFull(Exception):
    """The ledger holds as many runs of the new one's kind (started or refused) as it may: runOp answers
    ``unavailable``."""


def _held(switch: ops_rules.Switches) -> str | None:
    """The switch (or pause_processing's hold) that stops a run's work, as its code."""
    if switch.maintenance:
        return "maintenance"
    if switch.processing_paused:
        return "processing_paused"
    return "op_paused" if switch.op_paused else None


class OpRuns:
    """The run ledger in the object's SQLite. ``expire``: whether this call may end an unfinished run for its age."""

    def __init__(self, store: Any, *, expire: bool = True) -> None:
        self.store, self.expire = store, expire

    def row(self, run_id: str) -> Any | None:
        rows = self.store.exec(f"SELECT {COLUMNS} FROM op_runs WHERE run_id = ?", run_id).toArray()
        return rows[0] if rows else None

    def open_run(self) -> Any | None:
        rows = self.store.exec(
            f"SELECT {COLUMNS} FROM op_runs WHERE outcome IS NULL ORDER BY started_ms LIMIT 1"
        ).toArray()
        return rows[0] if rows else None

    def started_today(self, op: str, now_ms: int) -> int:
        cursor = self.store.exec(
            f"SELECT count(*) AS n FROM op_runs WHERE op = ? AND day = ? AND {STARTED}", op, rules.utc_day(now_ms)
        )
        return int(cursor.one().n)

    def known(self, request: Any, key: str, now_ms: int, switch: ops_rules.Switches) -> dict[str, Any] | None:
        """The recorded run of this run_id: its state for the same input, ``run_id_reused`` for another; None when
        new."""
        row = self.row(request.run_id)
        if row is None:
            return None
        if row.input == key:
            return self.view(row, now_ms, switch)
        return rules.answer(
            run_id=request.run_id,
            op=request.op,
            state=rules.REFUSED,
            code="run_id_reused",
            started_ms=now_ms,
            finished_ms=now_ms,
        )

    def record(self, request: Any, key: str, code: str | None, events: list[str], now_ms: int) -> Any:
        """Prune, check the bound of the run's kind and record it, refused with ``code`` or accepted with ``events``."""
        self.store.exec(
            "DELETE FROM op_runs WHERE outcome = 'refused' AND started_ms < ?", now_ms - rules.REFUSED_RETENTION_MS
        )
        self.store.exec(
            "DELETE FROM op_runs WHERE finished_ms IS NOT NULL AND started_ms < ?", now_ms - rules.RUN_RETENTION_MS
        )
        kind = "outcome = 'refused'" if code else STARTED
        held = int(self.store.exec(f"SELECT count(*) AS n FROM op_runs WHERE {kind}").one().n)
        if held >= (rules.MAX_REFUSED if code else rules.MAX_RUNS):
            raise LedgerFull
        self.store.exec(
            "INSERT INTO op_runs (run_id, input, op, day, started_ms, outcome, code, finished_ms, work)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            request.run_id,
            key,
            request.op,
            rules.utc_day(now_ms),
            now_ms,
            rules.REFUSED if code else None,
            code,
            now_ms if code else None,
            None if code else rules.Work(events=events).text(),
        )
        return self.row(request.run_id)

    def save(self, run_id: str, work: rules.Work) -> None:
        self.store.exec("UPDATE op_runs SET work = ? WHERE run_id = ? AND outcome IS NULL", work.text(), run_id)

    def finish(self, run_id: str, state: str, code: str | None, work: rules.Work, now_ms: int) -> None:
        self.store.exec(
            "UPDATE op_runs SET outcome = ?, code = ?, finished_ms = ?, work = ? WHERE run_id = ? AND outcome IS NULL",
            state,
            code,
            now_ms,
            work.text(),
            run_id,
        )

    def settle(self, run_id: str, op: str, work: rules.Work, now_ms: int) -> bool:
        """Store the run's progress and end it when the rules say it is over; whether it ended."""
        ended = rules.verdict(work, rules.OPERATION_TABLE[op].model_microusd)
        if ended is None:
            self.save(run_id, work)
            return False
        self.finish(run_id, ended[0], ended[1], work, now_ms)
        return True

    def stop(self, row: Any, now_ms: int, switch: ops_rules.Switches) -> bool:
        """End an unfinished run a switch or its age stops; whether it did."""
        expired = self.expire and now_ms - int(row.started_ms) >= rules.RUN_EXPIRY_MS
        code = _held(switch) or ("run_expired" if expired else None)
        if code is None:
            return False
        self.finish(row.run_id, rules.FAILED, code, rules.Work.of(row.work), now_ms)
        return True

    def view(self, row: Any, now_ms: int, switch: ops_rules.Switches) -> dict[str, Any]:
        """The run's OpRun as it is now (an unfinished one a switch or its age stops ends first)."""
        if row.outcome is None and self.stop(row, now_ms, switch):
            row = self.row(row.run_id)
        base = {"run_id": row.run_id, "op": row.op, "started_ms": int(row.started_ms)}
        if row.op == rules.PAUSE_PROCESSING:
            # Ended when recorded; its counters are its work.
            return rules.answer(
                **base,
                state=row.outcome,
                code=row.code,
                finished_ms=int(row.finished_ms),
                effect_until=rules.effect_until_ms(row.op, row.outcome, row.input, int(row.started_ms)),
                counters=json.loads(row.work or "{}"),
            )
        work = rules.Work.of(row.work)
        if row.outcome is None:
            return rules.answer(**base, state=rules.active_state(work), counters=work.counters())
        return rules.answer(
            **base,
            state=row.outcome,
            code=row.code,
            finished_ms=int(row.finished_ms),
            counters={} if row.outcome == rules.REFUSED else work.counters(),
        )


# ---- the Ops entrypoint's two methods --------------------------------------------------------------


async def run(core: Any, request: Any, now_ms: int) -> dict[str, Any]:
    """runOp: the recorded run of this run_id, or a new run that is refused or accepted (the caller wakes the alarm
    for an accepted one). Raises LedgerFull."""
    env, runs, switch = core.env, OpRuns(core.sql, expire=not core.running), switches(core.env, core.sql, now_ms)
    key = rules.input_key(request)
    if (known := runs.known(request, key, now_ms, switch)) is not None:
        return known
    if request.op == rules.PAUSE_PROCESSING:
        return _pause(core, runs, request, key, now_ms=now_ms, switch=switch)

    def facts() -> rules.Facts:
        op_known = request.op in rules.OPERATION_TABLE
        return rules.Facts(
            maintenance=switch.maintenance,
            processing_paused=switch.processing_paused,
            started_today=runs.started_today(request.op, now_ms) if op_known else 0,
            op_paused=switch.op_paused,
            active=_unfinished(runs, now_ms, switch),
            budget_fits=core.run_fits_budget(now_ms // 1000),
        )

    code = rules.refusal(request, facts(), None)
    events: list[str] = []
    if code is None:
        page = await env.DB.prepare(ledger_sql.STUCK.sql).bind(source_id(env), rules.MAX_EVENTS).all()
        events = [str(item["event_id"]) for item in page.results]
        # Another call may have recorded this run_id, or started a run, while the read yielded.
        if (known := runs.known(request, key, now_ms, switch)) is not None:
            return known
        code = rules.refusal(request, facts(), len(events))
    row = runs.record(request, key, code, [] if code else events, now_ms)
    return runs.view(row, now_ms, switch)


def _pause(
    core: Any, runs: OpRuns, request: Any, key: str, *, now_ms: int, switch: ops_rules.Switches
) -> dict[str, Any]:
    """A new pause_processing run: refused, or recorded with the hold it set or ended, in one sequence."""
    code = rules.pause_refusal(request, maintenance=switch.maintenance, now_ms=now_ms)
    row = runs.record(request, key, code, [], now_ms)
    if code is None:
        counters = set_pause(core.sql, request.run_id, rules.until_ms(request), now_ms)
        core.sql.exec(
            "UPDATE op_runs SET outcome = ?, finished_ms = ?, work = ? WHERE run_id = ? AND outcome IS NULL",
            rules.SUCCEEDED,
            now_ms,
            json.dumps(counters, separators=(",", ":")),
            request.run_id,
        )
        row = runs.row(request.run_id)
    return runs.view(row, now_ms, switch)


def read(core: Any, run_id: str, now_ms: int) -> dict[str, Any] | None:
    """getOpRun: the run's current state, or None when the ledger has none (never started, or pruned)."""
    runs = OpRuns(core.sql, expire=not core.running)
    row = runs.row(run_id)
    return None if row is None else runs.view(row, now_ms, switches(core.env, core.sql, now_ms))


def _unfinished(runs: OpRuns, now_ms: int, switch: ops_rules.Switches) -> bool:
    row = runs.open_run()
    return row is not None and not runs.stop(row, now_ms, switch)


# ---- the alarm -----------------------------------------------------------------------------------


def hold(core: Any, now_ms: int) -> None:
    """The alarm under a switch or pause_processing's hold: end the unfinished run (its code), as a read of it would."""
    runs = OpRuns(core.sql)
    if (row := runs.open_run()) is not None:
        runs.stop(row, now_ms, switches(core.env, core.sql, now_ms))


def current_event(core: Any) -> str | None:
    """The event whose attempt the unfinished run began and has not ended, for the alarm's recovery of a summary the
    object lost midway (ledger.recover_interrupted): it goes back to failed_summary, not into the automatic retries,
    and the run's next step settles the attempt."""
    row = OpRuns(core.sql).open_run()
    return None if row is None else rules.Work.of(row.work).current


class Attempt:
    """One event's attempt within a run: the coordinator's summary step reports each moment of it (coordinator.py
    ``_summarize``), and each report is stored at once, before the next await."""

    def __init__(self, runs: OpRuns, row: Any, work: rules.Work) -> None:
        self.runs, self.run_id, self.op, self.work = runs, row.run_id, row.op, work

    def begin(self, event_id: str, version: int) -> None:
        """Before the event moves to summarizing (from ``version``)."""
        self.work.begin(event_id, version)
        self.runs.save(self.run_id, self.work)

    def charge(self, cost: int | None) -> None:
        """The model call returned; its cost, or None when Model Router reported none."""
        self.work.charge(cost)
        self.runs.save(self.run_id, self.work)

    def no_budget(self) -> None:
        """The run's share of the day's token budget holds no summary of the event: the run ends there, the event
        untouched."""
        self.work.current, self.work.charged = None, False
        self.runs.finish(self.run_id, rules.FAILED, "llm_budget_exhausted", self.work, clock_ms())

    def end(self, outcome: str) -> None:
        """The event's turn is over (``completed``, ``failed`` or ``skipped``)."""
        self.work.end(outcome)
        self.runs.settle(self.run_id, self.op, self.work, clock_ms())


async def step(core: Any, now_ms: int) -> bool:
    """The alarm's step of the unfinished run, when no due mail took the invocation: settle an attempt lost midway,
    then end the run or make its next attempt (core._summarize). Whether it did anything (the alarm then comes back
    soon)."""
    env, runs = core.env, OpRuns(core.sql)
    row = runs.open_run()
    if row is None or runs.stop(row, now_ms, switches(env, core.sql, now_ms)):
        return row is not None
    work = rules.Work.of(row.work)
    if work.current is not None:
        lost_row = await ledger.get(env.DB, source_id(env), work.current)
        rules.lost(work, None if lost_row is None else lost_row.state, None if lost_row is None else lost_row.version)
    if runs.settle(row.run_id, row.op, work, now_ms):
        return True
    event = await ledger.get(env.DB, source_id(env), work.events[work.position])
    attempt = Attempt(runs, row, work)
    if event is None or not rules.retryable(event.state, event.last_error_code, canary=event.canary):
        attempt.end("skipped")
        return True
    await core._summarize(event, now_ms // 1000, attempt)
    return True
