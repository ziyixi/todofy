"""ops.catalog.v1's retry_stuck_events (core/op_catalog.py, runtime/op_catalog.py): its rules, and its runs through
TodofyCore on host CPython, where D1 and the object's SQLite are host SQLite and Model Router a stand-in
(host_support.py). The same runs in workerd, through the gateway's Ops entrypoint, are
tests/runtime/test_op_catalog.py. Synthetic mail only.
"""

import asyncio
import json
import sys
import types
from collections.abc import Iterator
from dataclasses import dataclass
from typing import Any

import pytest

from tests import mail_contract
from tests.unit.host_support import D1, HostGemini, ObjectSql, error_reply, stubbed_pyodide, text_reply
from todofy.core import op_catalog as rules
from todofy.core import ops
from todofy.core.vocab import EventState

NOW = 1_792_240_000  # 2026-10-17T12:26:40Z
NOW_MS = NOW * 1000
DAY = 86_400
CAP = rules.OPERATION_TABLE[rules.RETRY_STUCK_EVENTS].model_microusd


def _per_day() -> int:
    cap = rules.OPERATION_TABLE[rules.RETRY_STUCK_EVENTS].per_utc_day
    if cap is None:
        raise AssertionError("retry_stuck_events has a daily cap")
    return cap


PER_DAY = _per_day()
SOURCE = "mail-hero-personal"
PLAIN = json.loads(mail_contract.fixtures()["plain_text"].read_text())


def request(run_id: str = "op-2026-10-17-0000000a", **fields: Any) -> dict[str, Any]:
    return {
        "run_id": run_id,
        "op": rules.RETRY_STUCK_EVENTS,
        "target": None,
        "until": None,
        "reason": "synthetic_reason",
        "via": "agent",
    } | fields


# ---- rules ---------------------------------------------------------------------------------------


FACTS = rules.Facts(maintenance=False, processing_paused=False, started_today=0, active=False, budget_fits=True)


def parsed(**fields: Any) -> Any:
    return rules.run_input(request(**fields))


def test_the_input_is_read_strictly_and_its_identity_is_its_wire_json():
    wanted = parsed()
    assert (wanted.op, wanted.target, wanted.via) == (rules.RETRY_STUCK_EVENTS, None, "agent")
    assert rules.input_key(wanted) == json.dumps(request(), separators=(",", ":"))
    assert rules.input_key(parsed(reason="another_reason")) != rules.input_key(wanted)
    for bad in (
        request(run_id="Op_1"),
        request(op="Retry now"),
        request(via="someone"),
        request(target="a b"),
        request() | {"extra": 1},
        {key: value for key, value in request().items() if key != "until"},
        ["retry_stuck_events"],
        None,
    ):
        with pytest.raises(ops.InvalidInput):
            rules.run_input(bad)
    assert rules.run_id("op-2026-10-17-0000000a") == "op-2026-10-17-0000000a"
    for bad in ("x", 7, None, "OP-2026-10-17-0000000A"):
        with pytest.raises(ops.InvalidInput):
            rules.run_id(bad)


@pytest.mark.parametrize(
    ("change", "stuck", "code"),
    [
        ({}, None, None),
        ({}, 3, None),
        ({}, 0, "nothing_stuck"),
        ({"budget_fits": False}, 3, "llm_budget_exhausted"),
        ({"active": True, "budget_fits": False}, 3, "busy"),
        ({"started_today": PER_DAY, "active": True}, 3, "daily_cap"),
        ({"processing_paused": True, "started_today": PER_DAY}, 3, "processing_paused"),
        ({"maintenance": True, "processing_paused": True}, 3, "maintenance"),
    ],
)
def test_refusals_come_in_their_order(change: dict[str, Any], stuck: int | None, code: str | None):
    facts = rules.Facts(
        **(
            {"maintenance": False, "processing_paused": False, "started_today": 0, "active": False, "budget_fits": True}
            | change
        )
    )
    assert rules.refusal(parsed(), facts, stuck) == code


def test_an_unknown_op_and_an_argument_are_refused_first():
    paused = rules.Facts(maintenance=True, processing_paused=False, started_today=0, active=False, budget_fits=True)
    assert rules.refusal(parsed(op="synthetic_unknown_op"), paused, 0) == "unknown_op"
    assert rules.refusal(parsed(target="event"), paused, 0) == "invalid_argument"
    assert rules.refusal(parsed(until="2026-10-18T00:00:00Z"), paused, 0) == "invalid_argument"


def test_only_real_mail_that_stopped_after_a_model_failure_is_retried():
    for code in ("summary_failed", "llm_quota", "llm_request_rejected"):
        assert rules.retryable("failed_summary", code, canary=False)
        assert not rules.retryable("failed_summary", code, canary=True)
        assert not rules.retryable("pending", code, canary=False)
    for code in ("mail_needs_review", "processing_interrupted_limit", "invalid_saved_event", "dismissed_by_owner", ""):
        assert not rules.retryable("failed_summary", code, canary=False)


def test_a_runs_work_ends_succeeded_or_where_its_cap_or_an_unknown_cost_stops_it():
    work = rules.Work(events=["e1", "e2", "e3"])
    assert rules.active_state(work) == rules.QUEUED and rules.verdict(work, CAP) is None
    work.begin("e1", 7)
    assert rules.active_state(work) == rules.RUNNING
    work.charge(CAP - 1)
    work.end("completed")
    assert (work.position, work.spent, work.current) == (1, CAP - 1, None) and rules.verdict(work, CAP) is None
    work.begin("e2", 4)
    work.charge(1)
    work.end("failed")
    assert rules.verdict(work, CAP) == (rules.FAILED, "spend_cap")
    work.end("skipped")
    # The cap reached with the last event: every event had its turn.
    assert rules.verdict(work, CAP) == (rules.SUCCEEDED, None)
    assert work.counters() == {
        "events": 3,
        "completed": 1,
        "failed": 1,
        "skipped": 1,
        "spent_microusd": CAP,
        "cost_unknown_attempts": 0,
    }

    unknown = rules.Work(events=["e1", "e2"])
    unknown.begin("e1", 1)
    unknown.charge(None)
    unknown.end("completed")
    assert rules.verdict(unknown, CAP) == (rules.FAILED, "cost_unknown")
    assert (unknown.counters()["spent_microusd"], unknown.counters()["cost_unknown_attempts"]) == (0, 1)
    assert rules.Work.of(unknown.text()) == unknown
    assert rules.Work.of(None) == rules.Work()


def test_a_run_that_began_reads_running_even_once_its_first_attempt_is_cleared_to_be_made_again():
    work = rules.Work(events=["e1", "e2"])
    work.begin("e1", 5)
    rules.lost(work, "failed_summary", 5)
    assert (work.position, work.current, rules.active_state(work)) == (0, None, rules.RUNNING)
    assert rules.active_state(rules.Work.of(work.text())) == rules.RUNNING
    skipped = rules.Work(events=["e1", "e2"])
    skipped.end("skipped")
    assert rules.active_state(skipped) == rules.RUNNING


@pytest.mark.parametrize(
    ("charged", "state", "version", "after"),
    [
        # The row never moved: no call was made, and the event takes its turn again.
        (False, "failed_summary", 5, {"position": 0, "unpriced": 0, "failed": 0}),
        # It moved: the call may have run, its cost unknown; the event counts as the ledger left it.
        (False, "failed_summary", 7, {"position": 1, "unpriced": 1, "failed": 1}),
        (False, "pending", 7, {"position": 1, "unpriced": 1, "failed": 1}),
        (False, "complete", 8, {"position": 1, "unpriced": 1, "completed": 1}),
        # The call returned and was charged; only the row's last write was lost.
        (True, "summarizing", 6, {"position": 1, "unpriced": 0, "spent": 40, "failed": 1}),
        (True, "complete", 7, {"position": 1, "unpriced": 0, "spent": 40, "completed": 1}),
        (False, None, None, {"position": 1, "unpriced": 1, "skipped": 1}),
    ],
)
def test_an_attempt_lost_midway_is_settled_from_the_ledger(
    charged: bool, state: str | None, version: int | None, after: dict[str, Any]
):
    work = rules.Work(events=["e1", "e2"])
    work.begin("e1", 5)
    if charged:
        work.charge(40)
    rules.lost(work, state, version)
    assert work.current is None
    for name, value in after.items():
        assert getattr(work, name) == value, name


def test_every_answer_is_an_op_run_the_codec_writes():
    run = rules.answer(
        run_id="op-2026-10-17-0000000a",
        op=rules.RETRY_STUCK_EVENTS,
        state=rules.SUCCEEDED,
        started_ms=NOW_MS + 5,
        finished_ms=NOW_MS + 60_000,
        counters={"events": 2, "spent_microusd": 7},
    )
    assert run == {
        "run_id": "op-2026-10-17-0000000a",
        "op": rules.RETRY_STUCK_EVENTS,
        "state": "succeeded",
        "code": None,
        "started_at": "2026-10-17T12:26:40.005Z",
        "finished_at": "2026-10-17T12:27:40Z",
        "effect_until": None,
        "counters": {"events": 2.0, "spent_microusd": 7.0},
    }


# ---- runs through the coordinator (host) -------------------------------------------------------------


class Storage:
    def __init__(self) -> None:
        self.alarm: int | None = None

    async def getAlarm(self) -> int | None:  # the platform's names
        return self.alarm

    async def setAlarm(self, at: int) -> None:
        self.alarm = at


@dataclass
class Host:
    core: Any
    gemini: HostGemini
    clock: dict[str, int]

    @property
    def db(self) -> D1:
        return self.core.env.DB

    def run_op(self, **fields: Any) -> dict[str, Any]:
        return asyncio.run(self.core.ops_run_op(json.dumps(request(**fields))))

    def get(self, run_id: str = "op-2026-10-17-0000000a") -> dict[str, Any]:
        return asyncio.run(self.core.ops_get_op_run(run_id))

    def step(self) -> bool:
        from todofy.runtime import op_catalog

        return asyncio.run(op_catalog.step(self.core, self.clock["ms"]))

    def drain(self, run_id: str = "op-2026-10-17-0000000a", limit: int = 30) -> dict[str, Any]:
        for _ in range(limit):
            if not self.step():
                break
        return self.get(run_id)["ok"]

    def stuck(
        self,
        event_id: str,
        *,
        code: str = "summary_failed",
        created_at: int = NOW - 3 * DAY,
        state: str = "failed_summary",
        attempt_count: int = 12,
        text: str | None = None,
        **columns: Any,
    ) -> None:
        sized = {} if text is None else {"text": text, "original_text_bytes": len(text.encode())}
        message = PLAIN["message"] | sized
        payload = json.dumps(PLAIN | {"event_id": event_id, "message": message}, ensure_ascii=False)
        self.db.insert(
            "mail_events",
            source_id=SOURCE,
            event_id=event_id,
            payload_hash="0" * 64,
            payload=payload,
            state=state,
            last_error_code=code,
            attempt_count=attempt_count,
            created_at=created_at,
            updated_at=created_at,
            **columns,
        )

    def event(self, event_id: str) -> dict[str, Any]:
        [row] = self.db.sql("SELECT * FROM mail_events WHERE event_id = ?", event_id)
        return row


def uuid(n: int) -> str:
    return f"00000000-0000-4000-8000-{n:012d}"


@pytest.fixture
def host(monkeypatch: pytest.MonkeyPatch) -> Iterator[Host]:
    with stubbed_pyodide(monkeypatch) as platform:
        monkeypatch.setattr(sys.modules["workers"], "DurableObject", object, raising=False)
        from todofy.runtime import backup, metrics, model, op_catalog
        from todofy.runtime import ops as runtime_ops
        from todofy.runtime.coordinator import DO_SCHEMA, TodofyCore

        gemini = HostGemini()
        monkeypatch.setattr(model, "client", lambda *_args: gemini)
        platform["clock"]["ms"] = NOW_MS
        core = TodofyCore.__new__(TodofyCore)
        core.env = types.SimpleNamespace(DB=D1(), GEMINI_DAILY_TOKEN_BUDGET="3000000")
        core.sql = ObjectSql()
        core.ctx = types.SimpleNamespace(storage=Storage())
        core.running, core.woken = False, False
        for statement in (
            *DO_SCHEMA,
            *backup.DO_SCHEMA,
            *metrics.DO_SCHEMA,
            *runtime_ops.DO_SCHEMA,
            *op_catalog.DO_SCHEMA,
        ):
            core.sql.exec(statement)
        yield Host(core, gemini, platform["clock"])


def test_a_run_takes_stuck_mail_and_completes_it_with_the_usual_step(host: Host):
    host.stuck(uuid(1), created_at=NOW - 5 * DAY)
    host.stuck(uuid(2), code="llm_quota", created_at=NOW - 4 * DAY)
    host.stuck(uuid(3), code="mail_needs_review")  # not a model failure
    host.stuck(uuid(4), code="processing_interrupted_limit")
    host.stuck(uuid(5), state="pending", code="summary_failed", next_attempt_at=NOW + 600)
    host.stuck(uuid(6), canary_run_id="canary-synthetic")
    for cost in (150, 250):
        host.gemini.queue_generate(text_reply("合成摘要", cost=cost))

    accepted = host.run_op()["ok"]
    assert (accepted["state"], accepted["code"], accepted["finished_at"]) == ("queued", None, None)
    assert accepted["counters"] == {
        "events": 2,
        "completed": 0,
        "failed": 0,
        "skipped": 0,
        "spent_microusd": 0,
        "cost_unknown_attempts": 0,
    }
    assert host.core.ctx.storage.alarm == NOW_MS  # woken

    done = host.drain()
    assert (done["state"], done["code"]) == ("succeeded", None)
    assert done["counters"] == {
        "events": 2,
        "completed": 2,
        "failed": 0,
        "skipped": 0,
        "spent_microusd": 400,
        "cost_unknown_attempts": 0,
    }
    for event_id in (uuid(1), uuid(2)):
        row = host.event(event_id)
        assert (row["state"], row["attempt_count"], row["payload"]) == ("complete", 0, None)
    assert host.db.sql("SELECT count(*) AS n FROM summaries") == [{"n": 2}]
    for event_id in (uuid(3), uuid(4), uuid(5), uuid(6)):
        assert host.event(event_id)["version"] == 1
    assert [call.model for call in host.gemini.calls()] == ["gemini-3.5-flash-lite"] * 2
    # The same run_id and input answer the same run; another input is refused, and not recorded.
    assert host.run_op()["ok"] == done
    reused = host.run_op(reason="another_reason")["ok"]
    assert (reused["state"], reused["code"]) == ("refused", "run_id_reused")
    assert host.get()["ok"] == done


def test_a_failed_attempt_puts_the_event_back_without_another_round_of_retries(host: Host):
    host.stuck(uuid(1))
    host.gemini.queue_generate(error_reply(503))
    host.gemini.queue_generate(error_reply(503))  # the fallback model

    assert host.run_op()["ok"]["state"] == "queued"
    done = host.drain()

    # Model Router reported no estimate for the failures: nothing more would be attempted, and the counters say so.
    assert done["state"] == "succeeded"
    assert done["counters"] == {
        "events": 1,
        "completed": 0,
        "failed": 1,
        "skipped": 0,
        "spent_microusd": 0,
        "cost_unknown_attempts": 1,
    }
    row = host.event(uuid(1))
    assert (row["state"], row["last_error_code"], row["attempt_count"], row["next_attempt_at"]) == (
        "failed_summary",
        "summary_failed",
        13,
        0,
    )
    assert row["payload"] is not None
    states = host.db.sql("SELECT from_state, to_state FROM event_transitions WHERE event_id = ? ORDER BY id", uuid(1))
    assert [(s["from_state"], s["to_state"]) for s in states] == [
        ("failed_summary", "summarizing"),
        ("summarizing", "failed_summary"),
    ]


def test_the_spend_cap_and_an_unreported_cost_stop_a_run(host: Host):
    for n in range(1, 4):
        host.stuck(uuid(n), created_at=NOW - 10 * DAY + n)
    host.gemini.queue_generate(text_reply("合成摘要", cost=CAP - 10))
    host.gemini.queue_generate(text_reply("合成摘要", cost=20))
    host.run_op()
    capped = host.drain()
    assert (capped["state"], capped["code"]) == ("failed", "spend_cap")
    assert capped["counters"] == {
        "events": 3,
        "completed": 2,
        "failed": 0,
        "skipped": 0,
        "spent_microusd": CAP + 10,
        "cost_unknown_attempts": 0,
    }
    assert host.event(uuid(3))["state"] == "failed_summary" and len(host.gemini.calls()) == 2

    # A later run takes what is still stuck; an estimate Model Router does not report stops it after that attempt.
    host.stuck(uuid(4), created_at=NOW - 2 * DAY)
    host.gemini.queue_generate(text_reply("合成摘要", cost=None))
    host.run_op(run_id="op-2026-10-17-0000000b")
    unknown = host.get("op-2026-10-17-0000000b")
    assert unknown["ok"]["counters"]["events"] == 2
    for _ in range(5):
        host.step()
    final = host.get("op-2026-10-17-0000000b")["ok"]
    assert (final["state"], final["code"], final["counters"]["completed"]) == ("failed", "cost_unknown", 1)
    assert host.event(uuid(4))["state"] == "failed_summary"


def test_mail_that_keeps_failing_goes_behind_mail_no_run_tried_yet(host: Host):
    # More old mail than a run takes, which Model Router keeps refusing at no cost, and one newer mail it would answer.
    for n in range(1, rules.MAX_EVENTS + 2):
        host.stuck(uuid(n), code="llm_request_rejected", created_at=NOW - 6 * DAY + n)
    host.stuck(uuid(50), created_at=NOW - 2 * DAY)
    refused = error_reply(400) | {
        "usage": types.SimpleNamespace(available=False, input_tokens=0, output_tokens=0, estimated_cost_microusd=0)
    }
    for _ in range(rules.MAX_EVENTS):
        host.gemini.queue_generate(refused)
    host.run_op()
    first = host.drain()
    assert (first["state"], first["counters"]["failed"]) == ("succeeded", rules.MAX_EVENTS)
    assert host.event(uuid(50))["version"] == 1

    # The next run takes the mail no run has tried, the old one left over and the newer one, before those just tried.
    host.gemini.queue_generate(refused)
    host.gemini.queue_generate(text_reply("合成摘要", cost=1))
    for _ in range(rules.MAX_EVENTS - 2):
        host.gemini.queue_generate(refused)
    host.run_op(run_id="op-2026-10-17-0000000b")
    second = host.drain("op-2026-10-17-0000000b")
    assert (second["counters"]["completed"], second["counters"]["failed"]) == (1, rules.MAX_EVENTS - 1)
    assert host.event(uuid(50))["state"] == "complete"
    assert host.event(uuid(rules.MAX_EVENTS + 1))["attempt_count"] == 13


def test_an_event_no_longer_stuck_when_its_turn_comes_is_skipped(host: Host):
    host.stuck(uuid(1))
    host.stuck(uuid(2))
    host.run_op()
    host.db.sql("UPDATE mail_events SET state = 'ignored', payload = NULL, version = 2 WHERE event_id = ?", uuid(1))
    host.gemini.queue_generate(text_reply("合成摘要", cost=5))
    done = host.drain()
    assert done["counters"] == {
        "events": 2,
        "completed": 1,
        "failed": 0,
        "skipped": 1,
        "spent_microusd": 5,
        "cost_unknown_attempts": 0,
    }


def test_a_share_of_the_budget_that_holds_no_summary_refuses_a_run_or_ends_it_with_the_event_untouched(host: Host):
    host.stuck(uuid(1))
    host.core.env.GEMINI_DAILY_TOKEN_BUDGET = "100"
    refused = host.run_op()["ok"]
    assert (refused["state"], refused["code"], refused["counters"]) == ("refused", "llm_budget_exhausted", {})

    # A share enough for the check, not for this event's reservation: the run ends there.
    host.core.env.GEMINI_DAILY_TOKEN_BUDGET = str(4200 * 100 // rules.TOKEN_SHARE_PERCENT)
    host.run_op(run_id="op-2026-10-17-0000000b")
    for _ in range(3):
        host.step()
    ended = host.get("op-2026-10-17-0000000b")["ok"]
    assert (ended["state"], ended["code"], ended["counters"]["events"]) == ("failed", "llm_budget_exhausted", 1)
    assert host.event(uuid(1))["version"] == 1 and host.gemini.calls() == []


def test_runs_spend_only_their_share_of_the_days_tokens_and_leave_the_rest_to_new_mail(host: Host):
    # Large stuck mails whose summaries take many tokens but cost little: the spend cap never stops a run.
    body = "synthetic body line\n" * 10_000
    reply_tokens = 120_000
    for n in range(1, 3 * rules.MAX_EVENTS + 1):
        host.stuck(uuid(n), created_at=NOW - 5 * DAY + n, text=body)
    for _ in range(3 * rules.MAX_EVENTS + 1):
        host.gemini.queue_generate(text_reply("合成摘要", tokens=reply_tokens, cost=1))

    outcomes = []
    for n in range(PER_DAY):
        run_id = f"op-2026-10-17-4000000{n}"
        if host.run_op(run_id=run_id)["ok"]["state"] == "queued":
            host.drain(run_id)
        run = host.get(run_id)["ok"]
        outcomes.append((run["state"], run["code"]))
    assert outcomes[0] == ("succeeded", None)
    assert {code for _, code in outcomes[1:]} == {"llm_budget_exhausted"}
    # The runs took their share of the day's budget, overshooting it by one attempt at most, and no more.
    share = rules.run_token_limit(int(host.core.env.GEMINI_DAILY_TOKEN_BUDGET))
    usage = host.core._usage(NOW)
    assert share - reply_tokens < usage["reserved_tokens"] + usage["used_tokens"] <= share + reply_tokens

    # A new mail just as large still finds room in the day's budget.
    host.stuck(uuid(99), state="pending", code="", attempt_count=0, created_at=NOW - 60, next_attempt_at=0, text=body)
    assert asyncio.run(host.core._step(NOW))
    assert host.event(uuid(99))["state"] == "complete"


def test_an_attempt_the_object_lost_after_its_call_goes_back_and_is_settled_by_the_next_alarm(host: Host):
    from todofy.runtime import ledger

    # A young mail Model Router refused: in the automatic retries, a transient failure is retried for days.
    host.stuck(uuid(1), code="llm_request_rejected", created_at=NOW - 2 * DAY)
    host.stuck(uuid(2), created_at=NOW - DAY)
    host.core.sql.exec("UPDATE control SET next_report = ?, next_maintenance = ? WHERE id = 1", NOW + DAY, NOW + DAY)
    host.core.sql.exec("UPDATE metric_flush SET next_at = ? WHERE id = 1", NOW + DAY)
    host.run_op()
    # The first attempt began and moved the row, then the object was evicted mid-call.
    original = host.core._summarize

    async def evicted(row: Any, now: int, attempt: Any = None) -> None:
        attempt.begin(row.event_id, row.version)
        await ledger.transition(host.db, row, EventState.SUMMARIZING, actor="worker", now=now)
        raise RuntimeError("evicted")

    host.core._summarize = evicted
    with pytest.raises(RuntimeError):
        host.step()
    host.core._summarize = original
    assert host.get()["ok"]["state"] == "running"
    # The next alarms put the row back where the run found it (ledger.recover_interrupted), never into the automatic
    # retries, and settle the run: nothing is summarized again.
    for _ in range(2):
        host.gemini.queue_generate(error_reply(503))
    for _ in range(2):
        asyncio.run(host.core._run())
    assert host.gemini.calls() == []
    row = host.event(uuid(1))
    assert (row["state"], row["last_error_code"], row["attempt_count"], row["next_attempt_at"], row["crashes"]) == (
        "failed_summary",
        "summary_failed",
        12,
        0,
        1,
    )
    lost = host.get()["ok"]
    assert (lost["state"], lost["code"]) == ("failed", "cost_unknown")
    assert lost["counters"] == {
        "events": 2,
        "completed": 0,
        "failed": 1,
        "skipped": 0,
        "spent_microusd": 0,
        "cost_unknown_attempts": 1,
    }
    assert host.event(uuid(2))["version"] == 1


def test_an_attempt_that_never_moved_its_event_is_made_again(host: Host):
    host.stuck(uuid(1))
    host.run_op()
    original = host.core._summarize

    async def failing(row: Any, now: int, attempt: Any = None) -> None:
        attempt.begin(row.event_id, row.version)
        raise RuntimeError("synthetic D1 failure before the row moved")

    async def unreached(row: Any, now: int, attempt: Any = None) -> None:
        raise RuntimeError("synthetic D1 failure before the attempt began")

    host.core._summarize = failing
    with pytest.raises(RuntimeError):
        host.step()
    # The next step clears the lost attempt for the event's turn again, then fails before it begins: a run that began
    # never reads queued again.
    host.core._summarize = unreached
    with pytest.raises(RuntimeError):
        host.step()
    assert host.get()["ok"]["state"] == "running"
    host.core._summarize = original
    host.gemini.queue_generate(text_reply("合成摘要", cost=3))
    done = host.drain()
    assert (done["state"], done["counters"]["completed"], done["counters"]["spent_microusd"]) == ("succeeded", 1, 3)


def test_refusals_never_count_toward_the_day_and_failed_runs_do(host: Host):
    nothing = host.run_op()["ok"]
    assert (nothing["state"], nothing["code"]) == ("refused", "nothing_stuck")
    assert host.get()["ok"] == nothing
    for n in range(PER_DAY):
        host.stuck(uuid(n + 1))
        host.stuck(uuid(n + 11))
        host.gemini.queue_generate(text_reply("合成摘要", cost=None))
        run_id = f"op-2026-10-17-1000000{n}"
        assert host.run_op(run_id=run_id)["ok"]["state"] == "queued"
        # While it runs another is busy; the day's last one is refused daily_cap first.
        busy = host.run_op(run_id=f"op-2026-10-17-2000000{n}")["ok"]
        assert (busy["state"], busy["code"]) == ("refused", "busy" if n < PER_DAY - 1 else "daily_cap")
        for _ in range(5):
            host.step()
        assert host.get(run_id)["ok"]["code"] == "cost_unknown"
    host.stuck(uuid(9))
    capped = host.run_op(run_id="op-2026-10-17-30000000")["ok"]
    assert (capped["state"], capped["code"]) == ("refused", "daily_cap")
    # The next UTC day.
    host.clock["ms"] = NOW_MS + DAY * 1000
    assert host.run_op(run_id="op-2026-10-18-00000000")["ok"]["state"] == "queued"


def test_switches_refuse_a_run_and_end_an_unfinished_one(host: Host):
    host.stuck(uuid(1))
    assert host.run_op()["ok"]["state"] == "queued"
    host.core.env.PROCESSING_PAUSED = "true"
    held = host.get()["ok"]
    assert (held["state"], held["code"]) == ("failed", "processing_paused")
    refused = host.run_op(run_id="op-2026-10-17-0000000b")["ok"]
    assert (refused["state"], refused["code"]) == ("refused", "processing_paused")
    host.core.env.MAINTENANCE_MODE = "true"
    assert host.run_op(run_id="op-2026-10-17-0000000c")["ok"]["code"] == "maintenance"
    assert host.gemini.calls() == []


def test_maintenance_ends_an_unfinished_run_at_the_alarm_and_at_a_read(host: Host):
    host.stuck(uuid(1))
    assert host.run_op()["ok"]["state"] == "queued"
    host.core.env.MAINTENANCE_MODE = "true"
    asyncio.run(host.core._run())
    # The alarm ended it (read from the ledger, not through getOpRun, which would end it itself) and made no attempt.
    assert host.core.sql.exec("SELECT outcome, code FROM op_runs WHERE run_id = ?", "op-2026-10-17-0000000a").one() == (
        types.SimpleNamespace(outcome="failed", code="maintenance")
    )
    assert host.gemini.calls() == []
    assert (host.event(uuid(1))["state"], host.event(uuid(1))["version"]) == ("failed_summary", 1)

    # A restore's switch: a run accepted before it reads failed/maintenance at its next read.
    del host.core.env.MAINTENANCE_MODE
    assert host.run_op(run_id="op-2026-10-17-0000000b")["ok"]["state"] == "queued"
    host.core.env.MAINTENANCE_MODE = "true"
    held = host.get("op-2026-10-17-0000000b")["ok"]
    assert (held["state"], held["code"]) == ("failed", "maintenance")
    assert host.gemini.calls() == []


def test_an_unknown_op_or_an_argument_is_refused_and_recorded(host: Host):
    unknown = host.run_op(op="synthetic_unknown_op")["ok"]
    assert (unknown["op"], unknown["state"], unknown["code"]) == ("synthetic_unknown_op", "refused", "unknown_op")
    assert host.get()["ok"] == unknown
    target = host.run_op(run_id="op-2026-10-17-0000000b", target="event-1")["ok"]
    assert (target["state"], target["code"]) == ("refused", "invalid_argument")
    assert host.run_op(run_id="BAD") == {"error": "invalid_input"}
    assert asyncio.run(host.core.ops_run_op("not json")) == {"error": "invalid_input"}
    assert host.get("op-2026-10-17-ffffffff") == {"error": "not_found"}
    assert host.get("Not a run id") == {"error": "invalid_input"}


def test_the_ledger_prunes_by_age_and_bounds_each_kind(host: Host, monkeypatch: pytest.MonkeyPatch):
    host.run_op()  # refused: nothing_stuck
    host.clock["ms"] = NOW_MS + rules.REFUSED_RETENTION_MS + 1
    host.run_op(run_id="op-2026-10-18-0000000b")
    assert host.get() == {"error": "not_found"}
    monkeypatch.setattr(rules, "MAX_REFUSED", 1)
    assert host.run_op(run_id="op-2026-10-18-0000000c") == {"error": "unavailable"}
    # A run that may start still fits: the bound of started runs is its own.
    host.stuck(uuid(1))
    assert host.run_op(run_id="op-2026-10-18-0000000d")["ok"]["state"] == "queued"


def test_a_started_run_is_kept_for_its_own_window_then_pruned(host: Host):
    host.stuck(uuid(1))
    host.gemini.queue_generate(text_reply("合成摘要", cost=1))
    host.run_op()
    assert host.drain()["state"] == "succeeded"
    # Each later runOp is refused nothing_stuck, and records (and prunes) the ledger.
    host.clock["ms"] = NOW_MS + rules.REFUSED_RETENTION_MS + 1
    assert host.run_op(run_id="op-2026-10-18-0000000b")["ok"]["code"] == "nothing_stuck"
    assert host.get()["ok"]["state"] == "succeeded"
    host.clock["ms"] = NOW_MS + rules.RUN_RETENTION_MS + 1
    host.run_op(run_id="op-2026-11-16-0000000c")
    assert host.get() == {"error": "not_found"}
    assert host.get("op-2026-10-18-0000000b") == {"error": "not_found"}


def test_the_bound_of_started_runs_is_its_own(host: Host, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(rules, "MAX_RUNS", 1)
    first = host.run_op(run_id="op-2026-10-17-0000000d", target="event-1")["ok"]
    assert (first["state"], first["code"]) == ("refused", "invalid_argument")
    # A refusal held does not count toward started runs.
    host.stuck(uuid(1))
    assert host.run_op()["ok"]["state"] == "queued"
    # End it, so that the next run is not busy.
    host.core.env.PROCESSING_PAUSED = "true"
    assert host.get()["ok"]["code"] == "processing_paused"
    del host.core.env.PROCESSING_PAUSED
    # This run passes every refusal rule; the ledger holds as many started runs as it may.
    assert host.run_op(run_id="op-2026-10-17-0000000b") == {"error": "unavailable"}
    assert host.get("op-2026-10-17-0000000b") == {"error": "not_found"}
    # A refusal still fits beside the one it holds.
    refused = host.run_op(run_id="op-2026-10-17-0000000c", target="event-1")["ok"]
    assert (refused["state"], refused["code"]) == ("refused", "invalid_argument")
    assert host.gemini.calls() == []


def test_a_run_that_never_ends_expires(host: Host):
    host.stuck(uuid(1))
    host.run_op()
    host.clock["ms"] = NOW_MS + rules.RUN_EXPIRY_MS
    expired = host.get()["ok"]
    assert (expired["state"], expired["code"]) == ("failed", "run_expired")
    host.clock["ms"] = NOW_MS + DAY * 1000
    assert host.run_op(run_id="op-2026-10-18-0000000b")["ok"]["state"] == "queued"


def test_while_the_alarm_runs_only_its_step_ends_a_run_for_its_age(host: Host, monkeypatch: pytest.MonkeyPatch):
    host.stuck(uuid(1))
    host.run_op()
    host.gemini.queue_generate(text_reply("合成摘要", cost=7))
    answered = host.gemini.generate
    seen: list[dict[str, Any]] = []

    async def outlasting(call: Any) -> Any:
        # The attempt's call outlasts the run's age; the calls made meanwhile leave the run to the alarm.
        host.clock["ms"] = NOW_MS + rules.RUN_EXPIRY_MS
        seen.append(await host.core.ops_get_op_run("op-2026-10-17-0000000a"))
        seen.append(await host.core.ops_run_op(json.dumps(request(run_id="op-2026-10-17-0000000b"))))
        return await answered(call)

    monkeypatch.setattr(host.gemini, "generate", outlasting)
    host.core.running = True  # as alarm() sets it around the step
    assert host.step()
    host.core.running = False
    assert seen[0]["ok"]["state"] == "running"
    assert (seen[1]["ok"]["state"], seen[1]["ok"]["code"]) == ("refused", "busy")
    # The attempt ended on its open run, charged; once the alarm is done a read may end a run for its age again.
    done = host.get()["ok"]
    assert (done["state"], done["counters"]["completed"], done["counters"]["spent_microusd"]) == ("succeeded", 1, 7)


def test_the_alarm_summarizes_due_mail_before_a_runs_next_attempt(host: Host, monkeypatch: pytest.MonkeyPatch):
    from todofy.runtime import op_catalog

    host.stuck(uuid(1))
    host.stuck(uuid(2), state="pending", code="", created_at=NOW - 60, next_attempt_at=0)
    host.core.sql.exec("UPDATE control SET next_report = ?, next_maintenance = ? WHERE id = 1", NOW + DAY, NOW + DAY)
    host.core.sql.exec("UPDATE metric_flush SET next_at = ? WHERE id = 1", NOW + DAY)
    host.run_op()
    host.gemini.queue_generate(text_reply("合成摘要", cost=1))
    host.gemini.queue_generate(text_reply("合成摘要", cost=1))
    steps: list[str] = []
    original = op_catalog.step

    async def recorded(core: Any, now_ms: int) -> bool:
        steps.append("run")
        return await original(core, now_ms)

    monkeypatch.setattr(op_catalog, "step", recorded)
    asyncio.run(host.core._run())
    assert (host.event(uuid(2))["state"], host.event(uuid(1))["state"], steps) == ("complete", "failed_summary", [])
    asyncio.run(host.core._run())
    assert (host.event(uuid(1))["state"], steps) == ("complete", ["run"])
    assert host.get()["ok"]["state"] == "succeeded"

    # Under a switch the alarm ends the unfinished run instead.
    host.stuck(uuid(3))
    host.run_op(run_id="op-2026-10-17-0000000b")
    host.core.env.PROCESSING_PAUSED = "true"
    asyncio.run(host.core._run())
    assert host.core.sql.exec("SELECT outcome, code FROM op_runs WHERE run_id = ?", "op-2026-10-17-0000000b").one() == (
        types.SimpleNamespace(outcome="failed", code="processing_paused")
    )


# ---- pause_processing --------------------------------------------------------------------------------


def pause_at(offset_s: int) -> str:
    return ops.timestamp(NOW + offset_s)


def test_pause_processing_refusals_come_in_their_order():
    def refusal(maintenance: bool = False, **fields: Any) -> str | None:
        wanted = parsed(**({"op": rules.PAUSE_PROCESSING, "until": pause_at(3600)} | fields))
        return rules.pause_refusal(wanted, maintenance=maintenance, now_ms=NOW_MS)

    assert refusal() is None
    assert refusal(maintenance=True, target="x", until=pause_at(30 * 3600)) == "invalid_argument"
    assert refusal(maintenance=True, until=None) == "invalid_argument"
    assert refusal(maintenance=True, until=pause_at(30 * 3600)) == "until_too_far"
    assert refusal(until=pause_at(rules.PAUSE_MAX_HOURS * 3600)) is None
    assert refusal(maintenance=True) == "maintenance"
    assert refusal(maintenance=True, until=pause_at(-60)) == "maintenance"  # an end too
    assert refusal(until=pause_at(-60)) is None
    assert rules.PAUSE_MAX_HOURS == 24
    # While the hold is in force, retry_stuck_events is refused with its name (after the deployment switch).
    assert rules.refusal(parsed(), FACTS, 3) is None
    held = rules.Facts(
        maintenance=False, processing_paused=False, started_today=PER_DAY, active=True, budget_fits=True, op_paused=True
    )
    assert rules.refusal(parsed(), held, 3) == "op_paused"
    switched = rules.Facts(**{**vars_of(held), "processing_paused": True})
    assert rules.refusal(parsed(), switched, 3) == "processing_paused"


def vars_of(facts: rules.Facts) -> dict[str, Any]:
    return {name: getattr(facts, name) for name in facts.__slots__}


def pause(host: Host, offset_s: int, run_id: str = "op-2026-10-17-0000000a", **fields: Any) -> dict[str, Any]:
    return host.run_op(run_id=run_id, op=rules.PAUSE_PROCESSING, until=pause_at(offset_s), **fields)


def test_pause_processing_holds_processing_until_its_until_and_an_until_at_or_before_now_ends_it(host: Host):
    from todofy.runtime import ops as runtime_ops

    held = pause(host, 2 * 3600)["ok"]
    assert held == {
        "run_id": "op-2026-10-17-0000000a",
        "op": rules.PAUSE_PROCESSING,
        "state": "succeeded",
        "code": None,
        "started_at": ops.timestamp(NOW),
        "finished_at": ops.timestamp(NOW),
        "effect_until": pause_at(2 * 3600),
        "counters": {},
    }
    assert runtime_ops.pause(host.core.sql, NOW_MS + 1000) == (NOW_MS + 2 * 3600_000, NOW_MS)
    assert host.core.ctx.storage.alarm is not None  # woken: the alarm holds and sleeps until the end
    assert pause(host, 2 * 3600)["ok"] == held  # idempotent per run_id
    assert pause(host, 3 * 3600)["ok"]["code"] == "run_id_reused"
    assert host.get()["ok"] == held
    # The status reports the hold; the deployment switch's mode is unchanged.
    status = asyncio.run(host.core.ops_status())["ok"]
    [signal] = [item for item in status["signals"] if item["code"] == "op_paused"]
    assert signal == {
        "code": "op_paused",
        "severity": "info",
        "metrics": {"seconds_left": 7200.0},
        "since": ops.timestamp(NOW),
    }
    assert status["modes"]["processing_paused"] is False
    # retry_stuck_events waits for it: refused, and an unfinished run ends with its name.
    host.stuck(uuid(1))
    refused = host.run_op(run_id="op-2026-10-17-0000000b")["ok"]
    assert (refused["state"], refused["code"]) == ("refused", "op_paused")
    # A later run replaces the hold (sooner here), keeping its beginning; the earlier run keeps the end it set.
    host.clock["ms"] = NOW_MS + 600_000
    sooner = pause(host, 3600, run_id="op-2026-10-17-0000000c")["ok"]
    assert (sooner["state"], sooner["effect_until"]) == ("succeeded", pause_at(3600))
    assert runtime_ops.pause(host.core.sql, host.clock["ms"]) == (NOW_MS + 3600_000, NOW_MS)
    assert host.get()["ok"]["effect_until"] == pause_at(2 * 3600)
    # The end: an until at or before now; nothing in force ends nothing.
    host.clock["ms"] = NOW_MS + 1_200_000
    end = pause(host, 0, run_id="op-2026-10-17-0000000d")["ok"]
    assert (end["state"], end["effect_until"], end["counters"]) == ("succeeded", None, {"ended": 1.0})
    assert runtime_ops.pause(host.core.sql, host.clock["ms"]) is None
    again = pause(host, 0, run_id="op-2026-10-17-0000000e")["ok"]
    assert again["counters"] == {"ended": 0.0}
    assert host.run_op(run_id="op-2026-10-17-0000000f")["ok"]["state"] == "queued"


def test_pause_processing_refusals_change_no_hold_and_its_end_stops_nothing_of_the_switch(host: Host):
    from todofy.runtime import ops as runtime_ops

    pause(host, 3600)
    for run_id, fields, code in (
        ("op-2026-10-17-0000001a", {"target": "event-1"}, "invalid_argument"),
        ("op-2026-10-17-0000001b", {"until": None}, "invalid_argument"),
        ("op-2026-10-17-0000001c", {"until": pause_at(25 * 3600)}, "until_too_far"),
    ):
        refused = host.run_op(run_id=run_id, op=rules.PAUSE_PROCESSING, **({"until": pause_at(60)} | fields))["ok"]
        assert (refused["state"], refused["code"], refused["effect_until"]) == ("refused", code, None)
        assert runtime_ops.pause(host.core.sql, NOW_MS) == (NOW_MS + 3600_000, NOW_MS)
    host.core.env.MAINTENANCE_MODE = "true"
    assert pause(host, 0, run_id="op-2026-10-17-0000001d")["ok"]["code"] == "maintenance"
    host.core.env.MAINTENANCE_MODE = "false"
    # The deployment switch is the hard bound: an end of the hold leaves it holding.
    host.core.env.PROCESSING_PAUSED = "true"
    assert pause(host, 0, run_id="op-2026-10-17-0000001e")["ok"]["counters"] == {"ended": 1.0}
    status = asyncio.run(host.core.ops_status())["ok"]
    assert status["modes"]["processing_paused"] is True
    assert [item["code"] for item in status["signals"] if item["code"] in ("op_paused", "processing_paused")] == [
        "processing_paused"
    ]


def test_the_alarm_holds_under_pause_processing_and_wakes_at_its_end(host: Host, monkeypatch: pytest.MonkeyPatch):
    from todofy.runtime import op_catalog

    host.stuck(uuid(1))
    host.stuck(uuid(2), state="pending", code="", created_at=NOW - 60, next_attempt_at=0)
    host.core.sql.exec("UPDATE control SET next_report = ?, next_maintenance = ? WHERE id = 1", NOW + DAY, NOW + DAY)
    host.core.sql.exec("UPDATE metric_flush SET next_at = ? WHERE id = 1", NOW + DAY)
    host.run_op(run_id="op-2026-10-17-0000002a")  # retry_stuck_events, queued
    assert pause(host, 1800, run_id="op-2026-10-17-0000002b")["ok"]["state"] == "succeeded"
    steps: list[str] = []
    original = op_catalog.step

    async def recorded(core: Any, now_ms: int) -> bool:
        steps.append("run")
        return await original(core, now_ms)

    monkeypatch.setattr(op_catalog, "step", recorded)
    asyncio.run(host.core._run())
    assert (host.event(uuid(2))["state"], steps, host.gemini.calls()) == ("pending", [], [])
    ended = host.get("op-2026-10-17-0000002a")["ok"]
    assert (ended["state"], ended["code"]) == ("failed", "op_paused")
    assert host.core.ctx.storage.alarm == NOW_MS + 1800_000, "the alarm sleeps until the hold's end"
    # At its end the mail is summarized as usual.
    host.clock["ms"] = NOW_MS + 1800_000
    host.gemini.queue_generate(text_reply("合成摘要", cost=1))
    asyncio.run(host.core._run())
    assert host.event(uuid(2))["state"] == "complete"
