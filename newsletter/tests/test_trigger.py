"""Offline scheduler client tests using synthetic config and no HTTP sockets."""

import argparse
import ast
import datetime
import io
import json
import pathlib
import signal
import subprocess
import sys
import urllib.error as urllib_error
import urllib.request as urllib_request

import pytest

import newsletter.trigger as newsletter_trigger


@pytest.fixture
def trigger(monkeypatch):
    monkeypatch.setattr(sys, "argv", ["newsletter-trigger"])
    monkeypatch.setattr(
        newsletter_trigger.os,
        "environ",
        {
            "NEWSLETTER_SERVICE_URL": "https://newsletter.example.org/",
            "NEWSLETTER_EDITOR_TOKEN": "synthetic-editor-token-32-characters",
            "NEWSLETTER_ISSUE_DATE": "2026-09-05",
        },
    )
    return newsletter_trigger


@pytest.fixture
def transport(trigger, monkeypatch):
    class FakeClient:
        def __init__(self):
            self.requests = []
            self.handlers = ()
            self.failure = None
            self.raw = json.dumps(
                {
                    "id": "synthetic-run",
                    "state": "queued",
                    "issue_date": "2026-09-05",
                    "instructions_hash": "a" * 64,
                    "ignored_private_field": "do-not-echo-response-extras",
                }
            ).encode()

        def open(self, request, *, timeout):
            assert timeout == 30
            self.requests.append(request)
            if self.failure is not None:
                if len(self.requests) > 1:
                    pytest.fail("unexpected repeat of a failed request")
                raise self.failure
            return io.BytesIO(self.raw)

    client = FakeClient()

    def build(*handlers):
        client.handlers = handlers
        return client

    monkeypatch.setattr(trigger.urllib_request, "build_opener", build)
    return client


def test_default_issue_date_uses_the_configured_day_at_utc_midnight(
    trigger, monkeypatch
):
    class Clock(datetime.datetime):
        @classmethod
        def now(cls, tz=None):
            return cls(2026, 9, 6, 0, 15, tzinfo=datetime.UTC).astimezone(tz)

    monkeypatch.delitem(trigger.os.environ, "NEWSLETTER_ISSUE_DATE")
    monkeypatch.setitem(
        trigger.os.environ, "NEWSLETTER_TIME_ZONE", "America/Los_Angeles"
    )
    monkeypatch.setattr(trigger.datetime, "datetime", Clock)
    options = argparse.Namespace(
        send=False, wait=False, timeout=3600, poll_interval=10
    )
    assert trigger.Config.from_args(options).issue_date == "2026-09-05"


def test_only_authenticated_https_run_endpoint_is_called(
    trigger, transport, capsys
):
    trigger.main()
    assert len(transport.requests) == 1
    request = transport.requests[0]
    assert request.full_url == "https://newsletter.example.org/v1/runs"
    assert request.get_method() == "POST"
    assert (
        request.get_header("Authorization")
        == "Bearer " + trigger.os.environ["NEWSLETTER_EDITOR_TOKEN"]
    )
    assert request.get_header("Content-type") == "application/json"
    assert json.loads(request.data) == {
        "request_key": "daily-2026-09-05",
        "issue_date": "2026-09-05",
    }
    assert all("send" not in item.full_url for item in transport.requests)
    printed = json.loads(capsys.readouterr().out)
    assert set(printed) == {"id", "state", "issue_date", "instructions_hash"}
    assert "do-not-echo" not in json.dumps(printed)


def test_redirect_and_ambient_proxy_handlers_are_explicitly_disabled(
    trigger, transport
):
    trigger.main()
    redirects = [
        handler
        for handler in transport.handlers
        if isinstance(handler, trigger.NoRedirect)
    ]
    proxies = [
        handler
        for handler in transport.handlers
        if isinstance(handler, urllib_request.ProxyHandler)
    ]
    assert len(redirects) == 1
    assert (
        redirects[0].redirect_request(
            None, None, 302, "redirect", {}, "https://elsewhere.example.org"
        )
        is None
    )
    assert len(proxies) == 1 and proxies[0].proxies == {}


@pytest.mark.parametrize(
    "origin",
    [
        "",
        "http://newsletter.example.org",
        "ftp://newsletter.example.org",
        "/relative",
        "https://user:password@newsletter.example.org",
        "https://user@newsletter.example.org",
        "https://newsletter.example.org/path",
        "https://newsletter.example.org?target=other",
        "https://newsletter.example.org#section",
    ],
)
def test_invalid_origin_fails_before_constructing_any_network_client(
    trigger, transport, origin
):
    trigger.os.environ["NEWSLETTER_SERVICE_URL"] = origin
    with pytest.raises(SystemExit, match="fixed HTTPS origin"):
        trigger.main()
    assert not transport.requests and not transport.handlers


@pytest.mark.parametrize(
    "token", ["", "short", "a" * 23, "a" * 24 + " ", "a" * 24 + "\n"]
)
def test_missing_short_or_whitespace_auth_fails_without_request(
    trigger, transport, token
):
    trigger.os.environ["NEWSLETTER_EDITOR_TOKEN"] = token
    with pytest.raises(SystemExit, match="valid NEWSLETTER_EDITOR_TOKEN"):
        trigger.main()
    assert not transport.requests and not transport.handlers


@pytest.mark.parametrize("explicit_key", [None, "routine-A-20260905-revision1"])
def test_repeated_invocations_preserve_idempotent_request_bytes(
    trigger, transport, explicit_key
):
    if explicit_key is not None:
        trigger.os.environ["NEWSLETTER_REQUEST_KEY"] = explicit_key
    trigger.main()
    trigger.main()
    first, second = transport.requests
    assert first.data == second.data
    assert json.loads(first.data)["request_key"] == (
        explicit_key or "daily-2026-09-05"
    )


@pytest.mark.parametrize(
    "status", [301, 302, 307, 308, 401, 403, 409, 429, 500, 503]
)
def test_http_failure_is_not_retried_and_never_echoes_vendor_response(
    trigger, transport, capsys, status
):
    transport.failure = urllib_error.HTTPError(
        "https://newsletter.example.org/v1/runs",
        status,
        "private-provider-error",
        {},
        io.BytesIO(b"private-provider-response"),
    )
    with pytest.raises(SystemExit) as error:
        trigger.main()
    assert (
        str(error.value)
        == f"Trigger rejected (HTTP {status}); no automatic retry"
    )
    assert len(transport.requests) == 1
    assert capsys.readouterr().out == ""


@pytest.mark.parametrize(
    "failure",
    [
        TimeoutError("private-timeout"),
        urllib_error.URLError("private-network-error"),
        urllib_error.URLError(ConnectionResetError("lost reply")),
        RuntimeError("private-unexpected-transport-error"),
    ],
)
def test_ambiguous_transport_outcome_is_safe_and_requires_same_key(
    trigger, transport, capsys, failure
):
    transport.failure = failure
    with pytest.raises(SystemExit) as error:
        trigger.main()
    assert (
        str(error.value)
        == "Trigger outcome unknown; retry only with the same request key"
    )
    assert len(transport.requests) == 1
    assert capsys.readouterr().out == ""


@pytest.mark.parametrize("raw", [b"not-json-private-content", b"{}", b"[]"])
def test_unusable_success_response_is_unknown_not_a_success_or_automatic_retry(
    trigger, transport, capsys, raw
):
    transport.raw = raw
    with pytest.raises(
        SystemExit,
        match="outcome unknown; retry only with the same request key",
    ):
        trigger.main()
    assert len(transport.requests) == 1
    assert capsys.readouterr().out == ""


def run(state="ready", **fields):
    return {
        "id": "run-123",
        "issue_date": "2026-09-05",
        "state": state,
        "instructions_hash": "a" * 64,
        "edition_id": "edition-123",
        "is_fixture": False,
        **fields,
    }


def edition(delivery="not_requested", **fields):
    return {
        "id": "edition-123",
        "issue_date": "2026-09-05",
        "state": "ready",
        "is_fixture": False,
        "review": {"passed": True},
        "rendered": {"render_hash": "b" * 64, "html": "private-body-never-log"},
        "personal_digest": {"items": ["private-event-never-log"]},
        "delivery_state": delivery,
        **fields,
    }


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(
        newsletter_trigger.os,
        "environ",
        {
            "NEWSLETTER_SERVICE_URL": "https://newsletter.example.org",
            "NEWSLETTER_EDITOR_TOKEN": "synthetic-editor-token-32-characters",
            "NEWSLETTER_SEND_TOKEN": "synthetic-sender-token-32-characters",
            "NEWSLETTER_ISSUE_DATE": "2026-09-05",
        },
    )
    monkeypatch.setattr(newsletter_trigger.time, "sleep", lambda _: None)

    class Client:
        def __init__(self):
            self.responses = []
            self.requests = []
            self.built = 0

        def open(self, request, *, timeout):
            assert (
                0
                < timeout
                <= (45 if request.full_url.endswith("/send") else 30)
            )
            self.requests.append(request)
            response = self.responses.pop(0)
            if isinstance(response, Exception):
                raise response
            return io.BytesIO(
                response
                if isinstance(response, bytes)
                else json.dumps(response).encode()
            )

        def build(self, *handlers):
            self.built += 1
            return self

    value = Client()
    monkeypatch.setattr(
        newsletter_trigger.urllib_request, "build_opener", value.build
    )
    return value


def test_wait_only_observes_complete_run_and_returns_safe_receipt(
    client, capsys
):
    client.responses = [
        run("queued"),
        run("collecting"),
        run("editing"),
        run(),
        edition(),
    ]
    newsletter_trigger.main(["--wait"])
    assert [request.get_method() for request in client.requests] == [
        "POST",
        "GET",
        "GET",
        "GET",
        "GET",
    ]
    assert all(
        not request.full_url.endswith("/send") for request in client.requests
    )
    output = capsys.readouterr().out
    assert "private" not in output
    assert json.loads(output)["render_hash"] == "b" * 64


def test_explicit_send_uses_distinct_role_and_frozen_approval(client, capsys):
    client.responses = [run(), edition(), edition("provider_accepted")]
    newsletter_trigger.main(["--send"])
    assert len(client.requests) == 3
    first, read, send = client.requests
    assert first.get_header("Authorization") == read.get_header("Authorization")
    assert (
        send.get_header("Authorization")
        == "Bearer " + newsletter_trigger.os.environ["NEWSLETTER_SEND_TOKEN"]
    )
    assert (
        send.full_url
        == "https://newsletter.example.org/v1/editions/edition-123/send"
    )
    payload = json.loads(send.data)
    assert payload["id"] == "edition-123"
    assert payload["expected_render_hash"] == "b" * 64
    assert (
        payload["request_key"].startswith("trigger-send-")
        and len(payload["request_key"]) <= 128
    )
    output = capsys.readouterr().out
    assert "private" not in output and "token" not in output
    assert json.loads(output)["delivery_state"] == "provider_accepted"


def started(client):
    """The daily keys this invocation posted, in order."""
    return [
        json.loads(req.data)["request_key"]
        for req in client.requests
        if req.full_url.endswith("/v1/runs")
    ]


def test_a_run_that_ended_without_an_edition_is_replaced_once(client, capsys):
    # 2026-12-21: the gateway was being replaced, the date's run was blocked
    # within 75 s and every later invocation got that same run back.
    client.responses = [run("queued"), run("blocked", edition_id=None)]
    with pytest.raises(SystemExit, match="blocked; not sending"):
        newsletter_trigger.main(["--send"])
    # The invocation that saw it end starts nothing else.
    assert started(client) == ["daily-2026-09-05"]
    client.requests.clear()
    client.responses = [
        run("blocked", edition_id=None),
        run("queued", id="run-2", edition_id=None),
        run(id="run-2"),
        edition(),
        edition("provider_accepted"),
    ]
    newsletter_trigger.main(["--send"])
    assert started(client) == ["daily-2026-09-05", "daily-2026-09-05-2"]
    assert client.requests[2].full_url.endswith("/v1/runs/run-2")
    assert sum(req.full_url.endswith("/send") for req in client.requests) == 1
    # Later invocations find the delivered replacement and send nothing.
    client.requests.clear()
    client.responses = [
        run("blocked", edition_id=None),
        run(id="run-2"),
        edition("provider_accepted"),
    ]
    newsletter_trigger.main(["--send"])
    assert not any(req.full_url.endswith("/send") for req in client.requests)
    assert "private" not in capsys.readouterr().out


@pytest.mark.parametrize("state", ["blocked", "failed"])
def test_a_date_takes_a_bounded_number_of_runs(client, state):
    client.responses = [
        run(state, id=f"run-{n}", edition_id=None)
        for n in range(newsletter_trigger.RUNS_PER_DATE)
    ]
    with pytest.raises(SystemExit, match=f"{state}; not sending"):
        newsletter_trigger.main(["--send"])
    assert started(client) == list(newsletter_trigger.daily_keys("2026-09-05"))
    assert len(set(started(client))) == 5


@pytest.mark.parametrize("state", ["blocked", "failed"])
def test_a_run_with_an_edition_or_an_explicit_key_is_never_replaced(
    client, state
):
    # An ended run with an edition may already have been sent by hand.
    client.responses = [run(state)]
    with pytest.raises(SystemExit, match="not sending"):
        newsletter_trigger.main(["--send"])
    newsletter_trigger.os.environ["NEWSLETTER_REQUEST_KEY"] = "manual-1"
    client.responses = [run(state, edition_id=None)]
    with pytest.raises(SystemExit, match="not sending"):
        newsletter_trigger.main(["--send"])
    assert started(client) == ["daily-2026-09-05", "manual-1"]


def test_each_run_of_a_date_has_its_own_send_key(client):
    keys = []
    for ended in ([], [run("blocked", edition_id=None)]):
        client.requests.clear()
        client.responses = [
            *ended,
            run(),
            edition(),
            edition("provider_accepted"),
        ]
        newsletter_trigger.main(["--send"])
        keys.append(json.loads(client.requests[-1].data)["request_key"])
    assert len(set(keys)) == 2


def test_repeat_accepted_run_observes_without_another_send(client):
    client.responses = [
        run(),
        edition(),
        edition("provider_accepted"),
        run(),
        edition("provider_accepted"),
    ]
    newsletter_trigger.main(["--send"])
    newsletter_trigger.main(["--send"])
    starts = [
        req for req in client.requests if req.full_url.endswith("/v1/runs")
    ]
    assert starts[0].data == starts[1].data
    assert sum(req.full_url.endswith("/send") for req in client.requests) == 1


@pytest.mark.parametrize(
    "state", ["unknown", "submitting", "rejected", "simulated"]
)
def test_prior_delivery_is_never_resent(client, capsys, state):
    client.responses = [run(), edition(state)]
    with pytest.raises(SystemExit, match="no further send attempted"):
        newsletter_trigger.main(["--send"])
    assert len(client.requests) == 2
    assert capsys.readouterr().out == ""


@pytest.mark.parametrize(
    "state", ["unknown", "submitting", "rejected", "simulated", "not_requested"]
)
def test_unsuccessful_send_response_is_not_success_or_retried(client, state):
    client.responses = [run(), edition(), edition(state)]
    with pytest.raises(SystemExit, match="no further send attempted"):
        newsletter_trigger.main(["--send"])
    assert len(client.requests) == 3


@pytest.mark.parametrize(
    "failure",
    [
        TimeoutError("private timeout"),
        urllib_error.URLError("private transport"),
        b"private-invalid-json",
        urllib_error.HTTPError(
            "https://newsletter.example.org",
            503,
            "private",
            {},
            io.BytesIO(b"private"),
        ),
    ],
)
def test_ambiguous_send_never_retries_and_next_invocation_observes_unknown(
    client, capsys, failure
):
    client.responses = [run(), edition(), failure, run(), edition("unknown")]
    with pytest.raises(SystemExit) as error:
        newsletter_trigger.main(["--send"])
    assert "private" not in str(error.value)
    with pytest.raises(SystemExit, match="no further send attempted"):
        newsletter_trigger.main(["--send"])
    assert sum(req.full_url.endswith("/send") for req in client.requests) == 1
    assert capsys.readouterr().out == ""


def test_same_key_is_retained_when_prior_post_never_reached_server(client):
    client.responses = [
        run(),
        edition(),
        TimeoutError(),
        run(),
        edition(),
        edition("provider_accepted"),
    ]
    with pytest.raises(SystemExit):
        newsletter_trigger.main(["--send"])
    newsletter_trigger.main(["--send"])
    sends = [req for req in client.requests if req.full_url.endswith("/send")]
    assert sends[0].data == sends[1].data


def http_error(status, body, headers=None):
    return urllib_error.HTTPError(
        "https://newsletter.example.org",
        status,
        "private",
        headers or {},
        io.BytesIO(body),
    )


def gate_closed():
    return http_error(
        503, b'{"error":"deployment_draining"}', {"Retry-After": "30"}
    )


def refused():
    return urllib_error.URLError(ConnectionRefusedError("private refused"))


def sleeps(monkeypatch):
    pauses = []
    monkeypatch.setattr(newsletter_trigger.time, "sleep", pauses.append)
    return pauses


def test_reads_wait_out_a_release_restart_and_then_send_once(
    client, monkeypatch, capsys
):
    # 2026-12-11: a VPS release restarted the service while the trigger polled.
    pauses = sleeps(monkeypatch)
    client.responses = [
        run("editing"),
        refused(),
        TimeoutError("private timeout"),
        urllib_error.URLError("private reset"),
        http_error(502, b"private"),
        gate_closed(),
        run(),
        http_error(503, b"private"),
        edition(),
        edition("provider_accepted"),
    ]
    newsletter_trigger.main(["--send"])
    assert sum(req.full_url.endswith("/send") for req in client.requests) == 1
    assert pauses == [10, 10, 10, 10, 10, 30, 10]
    assert json.loads(capsys.readouterr().out)["delivery_state"] == (
        "provider_accepted"
    )


@pytest.mark.parametrize("failure", [gate_closed, refused])
def test_send_the_service_certainly_did_not_take_is_sent_again(
    client, monkeypatch, failure
):
    pauses = sleeps(monkeypatch)
    client.responses = [
        run(),
        edition(),
        failure(),
        failure(),
        edition("provider_accepted"),
    ]
    newsletter_trigger.main(["--send"])
    sends = [req for req in client.requests if req.full_url.endswith("/send")]
    assert len(sends) == 3
    assert sends[0].data == sends[1].data == sends[2].data
    assert pauses == ([30, 30] if failure is gate_closed else [10, 10])


@pytest.mark.parametrize("failure", [gate_closed, refused])
def test_start_the_service_certainly_did_not_take_is_sent_again(
    client, monkeypatch, failure
):
    sleeps(monkeypatch)
    client.responses = [
        failure(),
        run(),
        edition(),
        edition("provider_accepted"),
    ]
    newsletter_trigger.main(["--send"])
    starts = [r for r in client.requests if r.full_url.endswith("/v1/runs")]
    assert len(starts) == 2 and starts[0].data == starts[1].data


@pytest.mark.parametrize(
    "body",
    [
        b'{"error":"deployment_invalid_key"}',
        b'{"error":"deployment_draining","extra":1}',
        b'{"detail":"Collection worker is unavailable"}',
        b"x" * 2048,
    ],
)
def test_other_503_on_a_post_is_still_never_retried(client, body):
    client.responses = [run(), edition(), http_error(503, body)]
    with pytest.raises(SystemExit, match=r"Send not confirmed \(HTTP 503\)"):
        newsletter_trigger.main(["--send"])
    assert len(client.requests) == 3


@pytest.mark.parametrize("status", [400, 401, 403, 404, 409])
def test_read_refusal_is_not_retried(client, status):
    client.responses = [run("queued"), http_error(status, b"private")]
    with pytest.raises(SystemExit, match=f"Read rejected \\(HTTP {status}\\)"):
        newsletter_trigger.main(["--send"])
    assert len(client.requests) == 2


def test_a_closed_gate_is_waited_out_only_until_the_deadline(
    client, monkeypatch
):
    clock = [0.0]
    monkeypatch.setattr(newsletter_trigger.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(
        newsletter_trigger.time,
        "sleep",
        lambda seconds: clock.__setitem__(0, clock[0] + seconds),
    )
    client.responses = [run(), edition(), *(gate_closed() for _ in range(4))]
    with pytest.raises(SystemExit, match="deadline exceeded"):
        newsletter_trigger.main(["--send", "--timeout", "100"])
    assert sum(r.full_url.endswith("/send") for r in client.requests) == 4


@pytest.mark.parametrize(
    "value",
    [run("failed"), run("blocked"), run(is_fixture=True), run(is_fixture=None)],
)
def test_bad_run_cannot_fetch_or_send_edition(client, value):
    client.responses = [value]
    with pytest.raises(SystemExit, match="not sending"):
        newsletter_trigger.main(["--send"])
    assert len(client.requests) == 1


@pytest.mark.parametrize(
    "value",
    [
        edition(state="running"),
        edition(state="blocked"),
        edition(state="failed"),
        edition(is_fixture=True),
        edition(is_fixture=None),
        edition(id="other"),
        edition(issue_date="2026-09-04"),
        edition(review={"passed": False}),
        edition(review={}),
        edition(rendered={"render_hash": "not-a-hash"}),
        edition(delivery="bogus"),
    ],
)
def test_bad_edition_is_not_sent(client, value):
    client.responses = [run(), value]
    with pytest.raises(SystemExit):
        newsletter_trigger.main(["--send"])
    assert len(client.requests) == 2


@pytest.mark.parametrize(
    "fields",
    [
        {"id": "../other"},
        {"issue_date": "2026-09-04"},
        {"instructions_hash": "bad"},
        {"state": "bogus"},
        {"edition_id": "../send"},
    ],
)
def test_invalid_run_or_path_fields_never_become_urls(client, fields):
    client.responses = [run(**fields)]
    with pytest.raises(SystemExit):
        newsletter_trigger.main(["--send"])
    assert len(client.requests) == 1


@pytest.mark.parametrize(
    "fields", [{"id": "other"}, {"instructions_hash": "c" * 64}]
)
def test_poll_must_refer_to_same_instruction_snapshot(client, fields):
    client.responses = [run("queued"), run(**fields)]
    with pytest.raises(SystemExit, match="Invalid run observation"):
        newsletter_trigger.main(["--send"])
    assert len(client.requests) == 2


def test_send_reply_cannot_change_approved_hash(client):
    client.responses = [
        run(),
        edition(),
        edition("provider_accepted", rendered={"render_hash": "c" * 64}),
    ]
    with pytest.raises(SystemExit, match="changed the frozen hash"):
        newsletter_trigger.main(["--send"])
    assert len(client.requests) == 3


@pytest.mark.parametrize(
    "origin",
    [
        "http://newsletter:8080.evil.org",
        "http://newsletter:8081",
        "http://localhost:8080",
        "http://127.0.0.1:8080",
        "http://other:8080",
        "http://newsletter:8080/path",
        "http://newsletter:8080?",
        "http://newsletter:8080#",
        "http://newsletter:8080@evil.org",
        "http://NEWSLETTER:8080",
        "https://newsletter.example.org\\@evil.org",
        "https://newsletter.example.org:99999",
        "https://newsletter.example.org/%2e%2e",
    ],
)
def test_internal_http_opt_in_is_not_an_arbitrary_http_bypass(client, origin):
    newsletter_trigger.os.environ.update(
        NEWSLETTER_SERVICE_URL=origin, NEWSLETTER_ALLOW_INTERNAL_HTTP="1"
    )
    with pytest.raises(SystemExit, match="fixed HTTPS origin"):
        newsletter_trigger.main(["--check-config", "--send"])
    assert client.built == 0


def test_internal_origin_requires_opt_in_and_then_passes_offline(
    client, capsys
):
    newsletter_trigger.os.environ["NEWSLETTER_SERVICE_URL"] = (
        "http://newsletter:8080"
    )
    with pytest.raises(SystemExit, match="fixed HTTPS origin"):
        newsletter_trigger.main(["--check-config", "--send"])
    newsletter_trigger.os.environ["NEWSLETTER_ALLOW_INTERNAL_HTTP"] = "1"
    newsletter_trigger.main(["--check-config", "--send"])
    assert json.loads(capsys.readouterr().out) == {
        "configuration": "valid",
        "send_enabled": True,
    }
    assert client.built == 0


@pytest.mark.parametrize(
    "key,value",
    [
        ("NEWSLETTER_SEND_TOKEN", ""),
        ("NEWSLETTER_SEND_TOKEN", "a" * 24 + "\n"),
        ("NEWSLETTER_SEND_TOKEN", "synthetic-editor-token-32-characters"),
        ("NEWSLETTER_EDITOR_TOKEN", "汉" * 24),
        ("NEWSLETTER_TIME_ZONE", "not-a-zone"),
        ("NEWSLETTER_ISSUE_DATE", "2026-02-30"),
        ("NEWSLETTER_ISSUE_DATE", "20260905"),
        ("NEWSLETTER_REQUEST_KEY", "a" * 129),
        ("NEWSLETTER_REQUEST_KEY", " leading"),
        ("NEWSLETTER_REQUEST_KEY", "a\nb"),
        ("NEWSLETTER_ALLOW_INTERNAL_HTTP", "yes"),
    ],
)
def test_check_config_validates_every_send_setting_before_io(
    client, key, value
):
    newsletter_trigger.os.environ[key] = value
    with pytest.raises(SystemExit):
        newsletter_trigger.main(["--check-config", "--send"])
    assert client.built == 0


@pytest.mark.parametrize(
    "args",
    [["--timeout", "0"], ["--timeout", "86401"], ["--poll-interval", "0"]],
)
def test_invalid_time_bounds_rejected(client, args):
    with pytest.raises(SystemExit):
        newsletter_trigger.main(["--check-config", *args])
    assert client.built == 0


def test_timeout_stops_polling_without_send(client, monkeypatch):
    clock = [0.0]
    monkeypatch.setattr(newsletter_trigger.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(
        newsletter_trigger.time,
        "sleep",
        lambda seconds: clock.__setitem__(0, clock[0] + seconds),
    )
    client.responses = [run("queued")]
    with pytest.raises(SystemExit, match="deadline exceeded"):
        newsletter_trigger.main(["--send", "--timeout", "1"])
    assert len(client.requests) == 1


def test_posix_deadline_interrupts_network_and_restores_handler(
    client, monkeypatch
):
    previous = signal.getsignal(signal.SIGALRM)

    def blocked(request, *, timeout):
        signal.raise_signal(signal.SIGALRM)

    monkeypatch.setattr(client, "open", blocked)
    with pytest.raises(SystemExit, match="deadline exceeded"):
        newsletter_trigger.main(["--send"])
    assert signal.getsignal(signal.SIGALRM) == previous
    assert signal.getitimer(signal.ITIMER_REAL) == (0.0, 0.0)


def test_standalone_module_is_stdlib_only_and_help_needs_no_dependencies():
    path = pathlib.Path(newsletter_trigger.__file__)
    tree = ast.parse(path.read_text())
    imported = {
        (node.module or "").split(".")[0]
        for node in ast.walk(tree)
        if isinstance(node, ast.ImportFrom)
    } | {
        alias.name.split(".")[0]
        for node in ast.walk(tree)
        if isinstance(node, ast.Import)
        for alias in node.names
    }
    assert imported <= sys.stdlib_module_names | {"__future__"}
    result = subprocess.run(
        [sys.executable, "-I", "-S", str(path), "--help"],
        env={},
        capture_output=True,
        text=True,
        timeout=10,
    )
    assert result.returncode == 0 and "--send" in result.stdout


def test_only_declared_configuration_is_read_and_never_mutated(client):
    class Restricted(dict):
        def get(self, name, default=None):
            assert name in {
                "NEWSLETTER_SERVICE_URL",
                "NEWSLETTER_ALLOW_INTERNAL_HTTP",
                "NEWSLETTER_EDITOR_TOKEN",
                "NEWSLETTER_SEND_TOKEN",
                "NEWSLETTER_TIME_ZONE",
                "NEWSLETTER_ISSUE_DATE",
                "NEWSLETTER_REQUEST_KEY",
            }
            return super().get(name, default)

    values = Restricted(newsletter_trigger.os.environ)
    newsletter_trigger.os.environ = values
    before = dict(values)
    config = newsletter_trigger.Config.from_args(
        argparse.Namespace(
            send=True,
            wait=False,
            timeout=3600,
            poll_interval=10,
        )
    )
    assert config.send and "token" not in repr(config)
    assert values == before
