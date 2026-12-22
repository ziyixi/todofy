"""Limits a server keeps in memory or for the day, on one server of this module's own: the daily token budget, the
hour's lock after wrong newsletter passwords, and the body caps.

A body refused before it was read can leave wrangler's local proxy unable to serve the next POST, so each such request
is followed by a GET, which the proxy resends.
"""

import time
import uuid
from datetime import UTC, datetime, timedelta

import httpx
import pytest

from tests.fakes.model_router_fake import ModelRouterFake
from tests.runtime.conftest import Launch
from tests.runtime.harness import AUTH, HOOKS_HOST, Worker, error_code, mail_event, reason

LOCKOUT_FAILURES = 20
MIB = 1 << 20
OWNER_CAP = 16 << 10  # the gateway's MAX_BODY_BYTES (gateway/worker/src/owner.ts)


@pytest.fixture(scope="module")
def limited(launch: Launch) -> Worker:
    return launch(GEMINI_DAILY_TOKEN_BUDGET="100")


def test_an_exhausted_token_budget_defers_every_event_to_the_next_day(limited: Worker, gemini: ModelRouterFake) -> None:
    events = []
    for _ in range(2):
        event_id, body = mail_event()
        assert limited.post_event(body).status_code == 204
        events.append(event_id)

    deferred = [limited.wait_event(e, lambda e: e["error_code"] == "llm_budget_exhausted") for e in events]

    tomorrow = f"{datetime.now(UTC) + timedelta(days=1):%Y-%m-%d}T00:00:00Z"
    for event in deferred:
        assert (event["state"], event["next_attempt_time"]) == ("pending", tomorrow)
    assert gemini.calls() == []
    overview = limited.overview()
    assert (overview["gemini"]["token_budget"], overview["active_counts"]["pending_count"]) == (100, 2)
    assert overview["active_counts"]["failed_summary_count"] == 0


def test_twenty_bad_passwords_lock_the_newsletter_endpoints_for_the_hour(limited: Worker) -> None:
    left = 3600 - int(time.time()) % 3600
    if left < 10:  # the count is per UTC hour
        time.sleep(left + 1)
    for _ in range(LOCKOUT_FAILURES):
        assert limited.report("/api/summary", auth=("newsletter", "guess")).status_code == 401

    wrong = limited.report("/api/recommendation", auth=("newsletter", "guess"))
    missing = limited.hooks.get("/api/recommendation")
    for response in (wrong, missing):
        assert (response.status_code, error_code(response)) == (429, "rate_limited")
        assert 0 < int(response.headers["retry-after"]) <= 3600
    # Failures cannot lock the newsletter out: the right credential still gets its report.
    assert limited.report("/api/recommendation").status_code == 200
    assert limited.d1("SELECT count FROM auth_failures") == [{"count": LOCKOUT_FAILURES}]


def test_a_webhook_body_over_the_limit_is_refused_on_its_length_or_cut_off(limited: Worker) -> None:
    declared = AUTH | {"content-length": str(MIB + 1)}
    assert limited.headers_only_status(HOOKS_HOST, "POST", "/hooks/mail", declared) == 413
    limited.overview()

    event_id, body = mail_event(size=MIB + 4096)
    chunks = iter([body[i : i + 65536] for i in range(0, len(body), 65536)])
    response = limited.hooks.post("/hooks/mail", content=chunks, headers=AUTH | {"idempotency-key": event_id})
    assert (response.status_code, error_code(response)) == (413, "payload_too_large")
    assert limited.event(event_id) is None


def chunked_recompute(worker: Worker, size: int) -> tuple[str, httpx.Response]:
    """A valid recompute request padded with JSON whitespace to ``size`` bytes, sent chunked."""
    action_id = str(uuid.uuid4())
    head = b'{"kind":"summary","request_id":"%s"' % action_id.encode()
    body = head + b" " * (size - len(head) - 1) + b"}"
    pieces = iter([body[i : i + 4096] for i in range(0, size, 4096)])
    headers = worker.csrf_headers() | {"content-type": "application/json"}
    response = worker.owner.post("/api/v1/latestReports:recompute", content=pieces, headers=headers)
    assert "content-length" not in response.request.headers
    return action_id, response


def test_chunked_owner_body_over_the_cap_is_refused(limited: Worker) -> None:
    # At the cap the padded request is served, so the refusal below is the cap alone.
    _, served = chunked_recompute(limited, OWNER_CAP)
    assert served.status_code == 200, served.text
    # The gateway answers before reading the rest, so this runs last.
    action_id, refused = chunked_recompute(limited, OWNER_CAP + 1)
    assert (refused.status_code, reason(refused)) == (400, "BAD_REQUEST")
    assert limited.d1(f"SELECT 1 FROM owner_actions WHERE action_request_id = '{action_id}'") == []
    limited.overview()  # the object still serves
