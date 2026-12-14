"""ops.catalog.v1 end to end: a dashboard stand-in calls runOp and getOpRun on the gateway's ``Ops`` entrypoint over a
service binding, in front of the real gateway, core, D1 and object storage (ops_support.py).

retry_stuck_events gives each event whose automatic retries stopped after a model failure one more summary attempt
through (fake) Model Router, accounts its estimated cost, and puts a failure back where it was; the run ledger answers
the same run for its run_id. Every answer is an OpRun the generated codec reads strictly. The rules on host CPython are
tests/unit/test_op_catalog.py. Synthetic mail only.
"""

import time
import uuid
from collections.abc import Iterator
from typing import Any

import pytest
from ziyixi_proto.ops.catalog.v1 import op_catalog_pb as pb
from ziyixi_proto.wire_json import from_wire

from tests import core_constants as op_catalog
from tests.fakes.model_router_fake import ModelRouterFake, error_reply, text_reply
from tests.runtime.conftest import pipeline_vars
from tests.runtime.harness import mail_event, wait_until
from tests.runtime.ops_support import OpsStack, start_ops_stack

SOURCE = "mail-hero-personal"
OP = op_catalog.RETRY_STUCK_EVENTS


@pytest.fixture(scope="module")
def stack(tmp_path_factory: pytest.TempPathFactory, gemini: ModelRouterFake) -> Iterator[OpsStack]:
    process = start_ops_stack(tmp_path_factory.mktemp("op-catalog"), pipeline_vars(gemini))
    yield next(process)
    process.close()


def run_input(run_id: str, **fields: Any) -> dict[str, Any]:
    return {"run_id": run_id, "op": OP, "target": None, "until": None, "reason": "synthetic_reason", "via": "agent"} | (
        fields
    )


def new_run_id() -> str:
    return "op-synthetic-" + uuid.uuid4().hex[:12]


def op_run(stack: OpsStack, method: str, *args: Any) -> dict[str, Any]:
    """The method's OpRun, which the generated code must read strictly."""
    answer = stack.ops(method, *args)
    assert "ok" in answer, answer
    read = from_wire(pb.OpRun, answer["ok"], strict=True)
    assert read.unrecognized == []
    return answer["ok"]


def seed_stuck(stack: OpsStack, *, code: str = "summary_failed", age_days: int = 3) -> str:
    """A real mail whose automatic retries stopped after ``code``."""
    event_id, body = mail_event()
    created = int(time.time()) - age_days * 86_400
    payload = body.decode().replace("'", "''")
    stack.d1(
        "INSERT INTO mail_events (source_id, event_id, payload_hash, payload, state, last_error_code, attempt_count,"
        f" created_at, updated_at) VALUES ('{SOURCE}', '{event_id}', '{'0' * 64}', '{payload}', 'failed_summary',"
        f" '{code}', 12, {created}, {created})"
    )
    return event_id


def row(stack: OpsStack, event_id: str) -> dict[str, Any]:
    [found] = stack.d1(
        "SELECT state, last_error_code, attempt_count, version, payload IS NULL AS dropped FROM mail_events"
        f" WHERE event_id = '{event_id}'"
    )
    return found


def wait_run(stack: OpsStack, run_id: str, timeout_s: float = 60) -> dict[str, Any]:
    def probe() -> dict[str, Any] | None:
        run = op_run(stack, "getOpRun", run_id)
        return run if run["state"] not in {"queued", "running"} else None

    return wait_until(probe, timeout_s, f"run {run_id} ended")


def attention(stack: OpsStack) -> int:
    answer = stack.ops("status")
    return int(answer["ok"]["counters"]["attention_events"])


def test_refusals_and_reads_of_what_the_ledger_does_not_hold(stack: OpsStack, fresh_gemini: ModelRouterFake):
    # First in the module: no mail is stuck yet.
    nothing = op_run(stack, "runOp", run_input(new_run_id()))
    assert (nothing["state"], nothing["code"], nothing["finished_at"] is not None) == ("refused", "nothing_stuck", True)
    unknown = op_run(stack, "runOp", run_input(new_run_id(), op="synthetic_unknown_op"))
    assert (unknown["state"], unknown["code"]) == ("refused", "unknown_op")
    argument = op_run(stack, "runOp", run_input(new_run_id(), target="event"))
    assert (argument["state"], argument["code"]) == ("refused", "invalid_argument")
    assert op_run(stack, "getOpRun", unknown["run_id"]) == unknown
    assert stack.ops("getOpRun", "op-synthetic-ffffffffffff") == {"error": "not_found", "name": "Error"}
    for bad in (
        run_input("Not a run"),
        run_input(new_run_id()) | {"note": "free text"},
        {key: value for key, value in run_input(new_run_id()).items() if key != "via"},
    ):
        assert stack.ops("runOp", bad) == {"error": "invalid_input", "name": "Error"}
    assert stack.ops("getOpRun", 7) == {"error": "invalid_input", "name": "Error"}
    assert stack.ops("getOpRun", "BAD") == {"error": "invalid_input", "name": "Error"}
    assert fresh_gemini.calls() == []


def test_a_run_retries_the_stuck_mail_once_and_accounts_its_cost(stack: OpsStack, fresh_gemini: ModelRouterFake):
    assert "op_catalog" in stack.ops("status")["ok"]["capabilities"]
    first, second = seed_stuck(stack, age_days=5), seed_stuck(stack, code="llm_quota", age_days=4)
    review = seed_stuck(stack, code="mail_needs_review")
    before = attention(stack)
    fresh_gemini.queue_generate(text_reply("合成摘要一", cost=120))
    fresh_gemini.queue_generate(text_reply("合成摘要二", cost=80))
    run_id = new_run_id()

    accepted = op_run(stack, "runOp", run_input(run_id))
    assert (accepted["run_id"], accepted["op"], accepted["code"]) == (run_id, OP, None)
    assert accepted["state"] in {"queued", "running"} and accepted["counters"]["events"] == 2

    done = wait_run(stack, run_id)
    assert (done["state"], done["code"]) == ("succeeded", None), done
    assert done["counters"] == {
        "events": 2,
        "completed": 2,
        "failed": 0,
        "skipped": 0,
        "spent_microusd": 200,
        "cost_unknown_attempts": 0,
    }
    assert done["finished_at"] is not None
    for event_id in (first, second):
        assert row(stack, event_id) == {
            "state": "complete",
            "last_error_code": "",
            "attempt_count": 0,
            "version": 3,
            "dropped": 1,
        }
    assert row(stack, review)["version"] == 1
    assert len(fresh_gemini.calls()) == 2
    assert attention(stack) == before - 2
    # The run ledger answers the same run for its run_id and input; another input is refused.
    assert op_run(stack, "runOp", run_input(run_id)) == done
    reused = op_run(stack, "runOp", run_input(run_id, via="owner_home"))
    assert (reused["state"], reused["code"], reused["counters"]) == ("refused", "run_id_reused", {})
    assert op_run(stack, "getOpRun", run_id) == done


def test_a_failed_attempt_returns_the_event_to_where_it_was(stack: OpsStack, fresh_gemini: ModelRouterFake):
    event_id = seed_stuck(stack)
    for _ in range(2):  # the selected model and its fallback
        fresh_gemini.queue_generate(error_reply(503))
    run_id = new_run_id()

    op_run(stack, "runOp", run_input(run_id))
    done = wait_run(stack, run_id)

    assert (done["state"], done["counters"]["failed"], done["counters"]["completed"]) == ("succeeded", 1, 0)
    # The failures reported no cost estimate.
    assert (done["counters"]["spent_microusd"], done["counters"]["cost_unknown_attempts"]) == (0, 1)
    assert row(stack, event_id) == {
        "state": "failed_summary",
        "last_error_code": "summary_failed",
        "attempt_count": 13,
        "version": 3,
        "dropped": 0,
    }
    time.sleep(2)  # no automatic retry follows
    assert row(stack, event_id)["version"] == 3 and len(fresh_gemini.calls()) == 2


def test_pause_processing_holds_and_an_until_at_or_before_now_ends_it(stack: OpsStack, fresh_gemini: ModelRouterFake):
    """pause_processing over the real binding: the hold, its signal, a retry it refuses, and the early end."""
    from datetime import UTC, datetime

    def at(offset_s: int) -> str:
        return datetime.fromtimestamp(int(time.time()) + offset_s, UTC).strftime("%Y-%m-%dT%H:%M:%SZ")

    pause = op_catalog.PAUSE_PROCESSING
    run_id = new_run_id()
    # One timestamp for the request and the check: computing it twice can straddle a second boundary.
    until = at(7200)
    held = op_run(stack, "runOp", run_input(run_id, op=pause, until=until, via="owner_mcp"))
    assert (held["state"], held["code"], held["effect_until"], held["counters"]) == ("succeeded", None, until, {})
    status = stack.ops("status")["ok"]
    [signal] = [item for item in status["signals"] if item["code"] == "op_paused"]
    assert signal["severity"] == "info" and 7100 <= signal["metrics"]["seconds_left"] <= 7200, signal
    assert status["modes"]["processing_paused"] is False
    event_id = seed_stuck(stack)
    refused = op_run(stack, "runOp", run_input(new_run_id()))
    assert (refused["state"], refused["code"]) == ("refused", "op_paused")
    too_far = op_run(stack, "runOp", run_input(new_run_id(), op=pause, until=at(25 * 3600)))
    assert (too_far["state"], too_far["code"]) == ("refused", "until_too_far")

    end = op_run(stack, "runOp", run_input(new_run_id(), op=pause, until=at(-1)))
    assert (end["state"], end["effect_until"], end["counters"]) == ("succeeded", None, {"ended": 1})
    assert all(item["code"] != "op_paused" for item in stack.ops("status")["ok"]["signals"])
    assert op_run(stack, "getOpRun", run_id) == held, "the earlier run keeps the end it set"
    # Processing goes on: the stuck mail's run is accepted and completes.
    fresh_gemini.queue_generate(text_reply("合成摘要", cost=5))
    retry = new_run_id()
    op_run(stack, "runOp", run_input(retry))
    assert wait_run(stack, retry)["state"] == "succeeded"
    assert row(stack, event_id)["state"] == "complete"
