"""Eviction mid-call: workerd is killed while a Gemini call hangs, then restarted on the same storage.

The cron tick after each restart stands in for the persisted watchdog alarm, so no test depends on how
quickly local workerd replays an overdue alarm.
"""

import time

import pytest

from tests.core_constants import SUMMARY_CRASH_LIMIT
from tests.fakes.model_router_fake import ModelRouterFake
from tests.fakes.server import Reply
from tests.runtime.conftest import Launch
from tests.runtime.harness import Worker, mail_event, sha256_hex, transitions
from tests.runtime.owner_support import event_row, seed


@pytest.fixture(scope="module")
def worker(launch: Launch) -> Worker:
    # A long upstream deadline keeps every call in flight until the process dies.
    return launch(MODEL_TIMEOUT_MS="60000")


def test_the_third_interrupted_summary_stops_automatic_retries(worker: Worker, gemini: ModelRouterFake) -> None:
    gemini.queue_generate(Reply(hang=True))
    event_id, body = mail_event()
    # Interrupted before; the test below counts a first interruption.
    columns = {"payload": body.decode(), "payload_hash": sha256_hex(body), "crashes": SUMMARY_CRASH_LIMIT - 1}
    seed(worker, "mail_events", [event_row(event_id, "pending", int(time.time()), **columns)])
    worker.trigger_cron()
    gemini.wait_for(lambda: gemini.calls_mentioning(event_id), timeout_s=30)

    worker.crash_and_restart()
    worker.trigger_cron()

    event = worker.wait_event(event_id, {"failed_summary"})
    assert (event["error_code"], event["crash_count"]) == ("processing_interrupted_limit", SUMMARY_CRASH_LIMIT)
    assert event["allowed_actions"] == ["retry_summary", "dismiss"]
    time.sleep(3)
    assert len(gemini.calls_mentioning(event_id)) == 1
    # The interrupted call's reservation is settled as spent, not left reserved all day.
    usage = worker.overview()["gemini"]
    assert (usage["reserved_tokens"], usage["call_count"]) == (0, 1)
    assert usage["used_tokens"] > 0


def test_cron_heals_an_alarm_lost_with_the_object_storage(worker: Worker, gemini: ModelRouterFake) -> None:
    gemini.queue_generate(Reply(hang=True))
    event_id, body = mail_event()
    assert worker.post_event(body).status_code == 204
    gemini.wait_for(lambda: gemini.calls_mentioning(event_id))

    worker.crash_and_restart(lose_object_storage=True)
    # No alarm survived and nothing else wakes the object (WATCHDOG_MS is 2 s).
    time.sleep(3)
    assert worker.event(event_id)["state"] == "summarizing"

    worker.trigger_cron()
    event = worker.wait_event(event_id, {"complete"})
    assert event["crash_count"] == 1
    assert any(step[:2] == ("summarizing", "pending") for step in transitions(event))
    assert len(gemini.calls_mentioning(event_id)) == 2
