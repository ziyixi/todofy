"""Synthetic daemon HTTP only: the host converge job stores the signed intent, starts attempts, follows them by the
host view and ends every run with one fixed answer and exit 0 (contracts/host-converge-v1)."""

import contextlib
import hashlib
import io
import json
import tempfile
import unittest
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path

import host_converge
import httpx
import test_deploy as support
from deploy import Deployment
from host_converge import BACKOFF, POLL_SECONDS, RETRYABLE, Host, host_report, main
from transport import Transport
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb
from ziyixi_proto.wire_json import to_wire

REPO = Path(__file__).absolute().parents[3]
CODES = REPO / "contracts/host-converge-v1/fixtures/codes.json"
INTENT = json.dumps(
    {
        "bundle_bytes": 4096,
        "bundle_sha256": "e" * 64,
        "epoch": 1,
        "repository_id": "123456",
        "schema_version": 1,
        "sequence": 7,
        "source_sha": "a" * 40,
    },
    sort_keys=True,
    separators=(",", ":"),
)
AUDIENCE = hashlib.sha256(INTENT.encode()).hexdigest()
TOKEN = "eyJhbGciOiJSUzI1NiJ9.eyJhdWQiOiJ4In0.c2lnbmF0dXJl"
NEWSLETTER = "ghcr.io/example/cloud-newsletter@sha256:" + "b" * 64
PLATFORM = "ghcr.io/example/cloud-platform@sha256:" + "c" * 64
ETAG = "intent-1"
START = datetime(2026, 12, 15, tzinfo=UTC).timestamp()
DEADLINE = START + 3300


def stamp(seconds: float) -> str:
    return datetime.fromtimestamp(seconds, UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def error(status, reason, code):
    return httpx.Response(
        status,
        json={
            "error": {
                "code": code,
                "message": "synthetic",
                "status": "X",
                "details": [
                    {
                        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                        "reason": reason,
                        "domain": "platform.ziyixi.science",
                    }
                ],
            }
        },
    )


class Clock(support.Clock):
    """Wall-clock seconds, as the CLI gives the client."""

    def __init__(self):
        self.time = START
        self.sleeps = []

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.time += seconds


class FakeDaemon:
    """The daemon's host methods. `answers` lists, per started attempt, what it ends with: a code (finished after
    `polls` views), an `error_code` prefixed `!`, a refusal prefixed `refused:`, or None (never finishes)."""

    def __init__(self, clock, answers=("CONVERGED",), *, polls=3, stored=True, armed=True):
        self.clock, self.answers, self.polls = clock, list(answers), polls
        self.stored = stored
        self.armed = armed
        self.requests = []
        self.attempts = []  # (request_id, agent_request_id, answer, views seen)
        self.failures = {}  # path suffix -> response or exception

    def intent(self):
        return pb.HostIntent(
            name="hostIntent",
            intent=INTENT,
            audience_sha256=AUDIENCE,
            newsletter_image_digest="sha256:" + "b" * 64,
            platform_image_digest="sha256:" + "c" * 64,
            etag=ETAG,
            update_time=stamp(START),
        )

    def converge(self, index, phase, **fields):
        request_id, agent_id, _, _ = self.attempts[index]
        return pb.HostConverge(
            name="hostConverge",
            request_id=request_id,
            agent_request_id=agent_id,
            phase=phase,
            audience_sha256=AUDIENCE,
            create_time=stamp(START),
            update_time=stamp(self.clock.time),
            **fields,
        )

    def view(self):
        converge = agent = None
        if self.attempts:
            index = len(self.attempts) - 1
            request_id, agent_id, answer, seen = self.attempts[index]
            self.attempts[index] = (request_id, agent_id, answer, seen + 1)
            hold = stamp(self.clock.time + 600)
            if answer is None or seen + 1 < self.polls:
                converge = self.converge(index, "running" if seen else "draining", hold_expire_time=hold)
                agent = pb.HostAgentStatus(
                    state="converging", request_id=agent_id, retry_streak=0, update_time=stamp(self.clock.time)
                )
            elif answer.startswith("!"):
                converge = self.converge(index, "finished", error_code=answer[1:])
            else:
                converge = self.converge(index, "finished", code=answer)
                agent = pb.HostAgentStatus(
                    state="converged" if answer in host_converge.SUCCESS else "refused",
                    code=answer,
                    request_id=agent_id,
                    retry_streak=0,
                    update_time=stamp(self.clock.time),
                )
        host = pb.HostStatus(
            armed=self.armed, intent=self.intent() if self.stored else None, converge=converge, agent=agent
        )
        return replace(support.node(), host=host)

    def start(self, body):
        self.assert_etag(body)
        answer = self.answers.pop(0) if self.answers else "CONVERGED"
        if answer is not None and answer.startswith("refused:"):
            code = answer.removeprefix("refused:")
            return pb.HostConverge(
                name="hostConverge",
                request_id=body["request_id"],
                phase="refused",
                code=code,
                audience_sha256=AUDIENCE,
                create_time=stamp(self.clock.time),
                update_time=stamp(self.clock.time),
            )
        agent_id = f"00000000-0000-4000-8000-{len(self.attempts):012d}"
        self.attempts.append((body["request_id"], agent_id, answer, 0))
        return self.converge(len(self.attempts) - 1, "draining", hold_expire_time=stamp(self.clock.time + 510))

    def assert_etag(self, body):
        if body["intent_etag"] != ETAG:
            raise AssertionError("another etag")

    def __call__(self, request):
        self.requests.append(request)
        for suffix, failure in self.failures.items():
            if request.url.path.endswith(suffix):
                if isinstance(failure, Exception):
                    raise failure
                return failure
        if request.url.path == "/api/v1/nodeStatus" and request.url.params.get("view") == "host":
            return httpx.Response(200, json=to_wire(self.view()))
        if request.method == "POST" and request.url.path == "/api/v1/hostIntent:set":
            body = json.loads(request.content)
            self.stored = True
            return httpx.Response(200, json=to_wire(replace(self.intent(), intent=body["intent"])))
        if request.method == "POST" and request.url.path == "/api/v1/hostConverge:start":
            return httpx.Response(200, json=to_wire(self.start(json.loads(request.content))))
        raise AssertionError("unexpected request " + request.url.path)

    def paths(self):
        return [(request.method, request.url.path) for request in self.requests]


class HostConvergeTest(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.ids = (f"11111111-1111-4111-8111-{index:012d}" for index in range(100))

    def host(self, daemon):
        transport = Transport(
            "platform-runtime.example.test", support.CREDENTIALS, transport=httpx.MockTransport(daemon)
        )
        client = Deployment(transport, monotonic=self.clock.monotonic, sleep=self.clock.sleep)
        self.lines = []
        return Host(client, new_id=lambda: next(self.ids), log=self.lines.append)

    def run_main(self, daemon, *argv):
        host = self.host(daemon)
        stdout = io.StringIO()
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "output"
            output.write_text("")
            intent = Path(directory) / "intent"
            intent.mkdir()
            (intent / "intent.json").write_bytes(INTENT.encode())
            (intent / "token").write_bytes(TOKEN.encode())
            arguments = [*argv, "--deadline", str(DEADLINE), "--github-output", str(output)]
            if argv[0] == "store":
                arguments += ["--intent-dir", str(intent)]
            with contextlib.redirect_stdout(stdout):
                status = main(arguments, host=host)
            outputs = dict(line.split("=", 1) for line in output.read_text().splitlines())
        line, annotation = stdout.getvalue().splitlines()
        self.assertEqual(status, 0)
        return json.loads(line), annotation, outputs

    def start(self, daemon, *argv):
        line, annotation, _ = self.run_main(daemon, "start", "--etag", ETAG, *argv)
        self.assertEqual(line["operation"], "start")
        return line["result"], annotation

    def test_retryable_is_the_contract_s_retryable_class(self):
        codes = json.loads(CODES.read_text())["codes"]
        # The arm's own retryable codes answer the arm, never an attempt.
        sides = {"root", "daemon", "github"}
        self.assertEqual(
            RETRYABLE, {code["code"] for code in codes if code["class"] == "retryable" and code["side"] in sides}
        )
        known = {code["code"] for code in codes}
        self.assertLessEqual(set(host_converge.SUCCESS), known)
        self.assertEqual(BACKOFF, (30, 60, 120, 240))
        # Well inside root's 120 s echo wait.
        self.assertEqual(POLL_SECONDS, 10)

    def test_store_sends_the_signed_intent_with_the_released_images_and_writes_the_etag(self):
        daemon = FakeDaemon(self.clock, stored=False)
        line, annotation, outputs = self.run_main(
            daemon, "store", "--newsletter-image", NEWSLETTER, "--platform-image", PLATFORM
        )
        self.assertEqual(outputs, {"stored": "true", "etag": ETAG})
        self.assertEqual(line["result"], "HOST_INTENT_STORED")
        self.assertEqual(annotation, "::notice title=VPS host converge::HOST_INTENT_STORED")
        (request,) = daemon.requests
        self.assertEqual(request.headers["authorization"], "Bearer " + support.CREDENTIALS["PLATFORM_DEPLOY_TOKEN"])
        self.assertEqual(
            json.loads(request.content),
            {
                "intent": INTENT,
                "token": TOKEN,
                "newsletter_image_digest": "sha256:" + "b" * 64,
                "platform_image_digest": "sha256:" + "c" * 64,
            },
        )
        # The token is public, but the job's log never needs it.
        self.assertNotIn(TOKEN, json.dumps(line))

    def test_store_answers_an_old_daemon_a_later_intent_and_bad_images_without_failing(self):
        for name, failure, argv, code, level in (
            ("old", error(404, "NOT_FOUND", 5), (), "HOST_INTENT_UNSUPPORTED", "notice"),
            ("none", error(501, "METHOD_NOT_ALLOWED", 12), (), "HOST_INTENT_UNSUPPORTED", "notice"),
            ("stale", error(400, "HOST_INTENT_STALE", 9), (), "HOST_INTENT_SUPERSEDED", "notice"),
            ("auth", error(401, "UNAUTHORIZED", 16), (), "UNAUTHORIZED", "warning"),
            (
                "image",
                None,
                ("--platform-image", "ghcr.io/example/cloud-platform:latest"),
                "HOST_IMAGES_INVALID",
                "warning",
            ),
        ):
            with self.subTest(name):
                daemon = FakeDaemon(self.clock, stored=False)
                if failure is not None:
                    daemon.failures["hostIntent:set"] = failure
                images = {"--newsletter-image": NEWSLETTER, "--platform-image": PLATFORM}
                images |= dict(zip(argv[::2], argv[1::2], strict=True))
                line, annotation, outputs = self.run_main(
                    daemon, "store", *[x for pair in images.items() for x in pair]
                )
                self.assertEqual(outputs, {"stored": "false"})
                self.assertEqual(line["result"], code)
                self.assertEqual(annotation, f"::{level} title=VPS host converge::{code}")
                if name == "image":
                    self.assertEqual(daemon.requests, [])

    def test_an_attempt_is_followed_by_the_host_view_until_root_answers(self):
        daemon = FakeDaemon(self.clock, polls=4)
        self.assertEqual(self.start(daemon), ("HOST_CONVERGED", "::notice title=VPS host converge::HOST_CONVERGED"))
        start, *views = daemon.requests
        self.assertEqual(
            json.loads(start.content), {"intent_etag": ETAG, "request_id": "11111111-1111-4111-8111-" + "0" * 12}
        )
        self.assertEqual(len(views), 4)
        for view in views:
            self.assertEqual(
                (view.method, view.url.path, dict(view.url.params)), ("GET", "/api/v1/nodeStatus", {"view": "host"})
            )
            self.assertEqual(view.headers["authorization"], "Bearer " + support.CREDENTIALS["PLATFORM_DEPLOY_TOKEN"])
        self.assertEqual(self.clock.sleeps, [POLL_SECONDS] * 3)
        # Root's states as they change, matched to the attempt by the request ID root sees.
        agents = [json.loads(line).get("agent") for line in self.lines if "agent" in json.loads(line)]
        self.assertIn("converging", agents)

    def test_already_converged_is_its_own_notice(self):
        daemon = FakeDaemon(self.clock, ["ALREADY_CONVERGED"])
        self.assertEqual(self.start(daemon)[0], "HOST_ALREADY_CONVERGED")

    def test_an_unarmed_host_is_a_notice_and_is_not_retried(self):
        daemon = FakeDaemon(self.clock, ["refused:UNARMED"])
        self.assertEqual(self.start(daemon), ("HOST_UNARMED", "::notice title=VPS host converge::HOST_UNARMED"))
        self.assertEqual(daemon.paths(), [("POST", "/api/v1/hostConverge:start")])

    def test_retryable_answers_are_retried_with_backoff_and_a_new_request_each_time(self):
        daemon = FakeDaemon(
            self.clock, ["refused:RELEASE_ACTIVE", "NEWSLETTER_ACTIVE", "!UNAVAILABLE", "HOST_BUSY", "CONVERGED"]
        )
        self.assertEqual(self.start(daemon)[0], "HOST_CONVERGED")
        starts = [json.loads(request.content) for request in daemon.requests if request.method == "POST"]
        self.assertEqual(len(starts), 5)
        self.assertEqual(len({start["request_id"] for start in starts}), 5)
        self.assertEqual([pause for pause in self.clock.sleeps if pause != POLL_SECONDS], list(BACKOFF))

    def test_spent_retries_answer_the_last_code_as_a_warning(self):
        daemon = FakeDaemon(self.clock, ["refused:RELEASE_ACTIVE"] * 6)
        result, annotation = self.start(daemon)
        self.assertEqual(result, "RELEASE_ACTIVE")
        self.assertEqual(annotation, "::warning title=VPS host converge::RELEASE_ACTIVE retries spent")
        self.assertEqual(len(daemon.requests), 5)

    def test_final_codes_are_warnings_and_never_retried(self):
        for answer, code in (
            ("refused:INTENT_NOT_CURRENT", "INTENT_NOT_CURRENT"),
            ("refused:HOST_AGENT_UNRESPONSIVE", "HOST_AGENT_UNRESPONSIVE"),
            ("TARGET_EXHAUSTED", "TARGET_EXHAUSTED"),
            ("ROLLED_BACK_HEALTH", "ROLLED_BACK_HEALTH"),
            ("HOST_REVIEW_REQUIRED", "HOST_REVIEW_REQUIRED"),
            ("HOST_CONVERGE_STALLED", "HOST_CONVERGE_STALLED"),
            ("!INTERNAL", "INTERNAL"),
        ):
            with self.subTest(answer):
                self.clock = Clock()
                daemon = FakeDaemon(self.clock, [answer, "CONVERGED"])
                self.assertEqual(self.start(daemon), (code, f"::warning title=VPS host converge::{code}"))
                self.assertEqual(len([r for r in daemon.requests if r.method == "POST"]), 1)

    def test_an_attempt_that_outlasts_the_deadline_is_pending_never_success(self):
        daemon = FakeDaemon(self.clock, [None])
        self.assertEqual(
            self.start(daemon), ("HOST_PENDING", "::notice title=VPS host converge::HOST_PENDING deadline")
        )
        self.assertLessEqual(self.clock.time, DEADLINE)
        self.assertEqual(len([r for r in daemon.requests if r.method == "POST"]), 1)

    def test_a_broken_transport_while_following_is_pending(self):
        daemon = FakeDaemon(self.clock, [None])
        original = daemon.view

        def view():
            if len(daemon.requests) > 3:
                raise httpx.ConnectError("synthetic")
            return original()

        daemon.view = view
        # Pending once the daemon's hold for it passed unseen (or at the deadline), never a success.
        self.assertEqual(self.start(daemon)[0], "HOST_PENDING")
        self.assertGreater(len(daemon.requests), 20)
        # A start whose answer never came is pending too: the daemon may have started it.
        self.clock = Clock()
        daemon = FakeDaemon(self.clock)
        daemon.failures["hostConverge:start"] = httpx.ConnectError("synthetic")
        self.assertEqual(
            self.start(daemon), ("HOST_PENDING", "::notice title=VPS host converge::HOST_PENDING start unconfirmed")
        )

    def test_a_hold_the_daemon_ended_without_an_answer_is_pending(self):
        daemon = FakeDaemon(self.clock, [None])
        original = daemon.view

        def view():
            node = original()
            converge = replace(node.host.converge, hold_expire_time=None)
            return replace(node, host=replace(node.host, converge=converge))

        daemon.view = view
        self.assertEqual(self.start(daemon)[1], "::notice title=VPS host converge::HOST_PENDING hold ended unanswered")
        self.assertLess(self.clock.time - START, 200)

    def test_an_attempt_in_progress_is_waited_out_then_a_new_one_starts(self):
        daemon = FakeDaemon(self.clock)
        # Another attempt holds releases until it finishes after three views.
        daemon.attempts.append(
            ("22222222-2222-4222-8222-000000000000", "00000000-0000-4000-8000-999999999999", "CONVERGED", 0)
        )
        daemon.answers = ["refused:HOST_CONVERGE_IN_PROGRESS", "ALREADY_CONVERGED"]
        self.assertEqual(self.start(daemon)[0], "HOST_ALREADY_CONVERGED")
        self.assertIn(BACKOFF[0], self.clock.sleeps)

    def test_the_converge_only_path_reads_the_stored_etag(self):
        daemon = FakeDaemon(self.clock)
        line, _, outputs = self.run_main(daemon, "start")
        self.assertEqual((line["result"], outputs), ("HOST_CONVERGED", {}))
        self.assertEqual(daemon.paths()[:2], [("GET", "/api/v1/nodeStatus"), ("POST", "/api/v1/hostConverge:start")])
        for name, daemon, code in (
            ("missing", FakeDaemon(self.clock, stored=False), "HOST_INTENT_MISSING"),
            ("old", FakeDaemon(self.clock), "HOST_INTENT_UNSUPPORTED"),
        ):
            with self.subTest(name):
                if name == "old":
                    daemon.failures["nodeStatus"] = error(400, "BAD_REQUEST", 3)
                line, annotation, _ = self.run_main(daemon, "start")
                self.assertEqual(annotation, f"::notice title=VPS host converge::{code}")
                self.assertEqual([method for method, _ in daemon.paths()], ["GET"])

    def test_the_daemon_s_answers_to_a_start_end_the_run_as_notices(self):
        for reason, status, code in (
            ("HOST_CONVERGE_DISABLED", 400, "HOST_CONVERGE_DISABLED"),
            ("HOST_INTENT_MISSING", 400, "HOST_INTENT_MISSING"),
            ("ETAG_MISMATCH", 409, "HOST_INTENT_SUPERSEDED"),
            ("NOT_FOUND", 404, "HOST_INTENT_UNSUPPORTED"),
        ):
            with self.subTest(reason):
                daemon = FakeDaemon(self.clock)
                daemon.failures["hostConverge:start"] = error(status, reason, 9)
                self.assertEqual(self.start(daemon), (code, f"::notice title=VPS host converge::{code}"))

    def test_no_attempt_starts_without_time_for_it(self):
        daemon = FakeDaemon(self.clock)
        self.clock.time = DEADLINE - host_converge.START_RESERVE_SECONDS + 1
        self.assertEqual(self.start(daemon)[0], "HOST_PENDING")
        self.assertEqual(daemon.requests, [])

    def test_it_only_ever_calls_the_host_methods(self):
        daemon = FakeDaemon(self.clock, ["refused:RELEASE_ACTIVE", "CONVERGED"])
        self.start(daemon)
        self.run_main(FakeDaemon(self.clock), "store", "--newsletter-image", NEWSLETTER, "--platform-image", PLATFORM)
        self.assertLessEqual(
            {path for _, path in daemon.paths()},
            {"/api/v1/nodeStatus", "/api/v1/hostConverge:start", "/api/v1/hostIntent:set"},
        )
        source = (REPO / "tools/vps-release/host_converge.py").read_text()
        for method in ("CreateRelease", "ResumeRelease", "ReconcileRelease", "GetReconcilePlan"):
            self.assertNotIn(method, source)

    def test_the_report_is_a_few_fixed_fields_and_never_raises(self):
        daemon = FakeDaemon(self.clock, polls=99)
        host = self.host(daemon)
        self.assertEqual(
            host_report(host.client, DEADLINE),
            {"armed": True, "intent": True},
        )
        daemon.attempts.append(
            ("22222222-2222-4222-8222-000000000000", "00000000-0000-4000-8000-000000000001", "CONVERGED", 0)
        )
        report = host_report(host.client, DEADLINE)
        self.assertEqual(report["converge"], "draining")
        self.assertTrue(report["holding"])
        self.assertEqual(report["agent"], "converging")
        daemon.failures["nodeStatus"] = error(400, "BAD_REQUEST", 3)
        self.assertEqual(host_report(host.client, DEADLINE), {"read": "HOST_INTENT_UNSUPPORTED"})
        daemon.failures["nodeStatus"] = httpx.ConnectError("synthetic")
        self.assertEqual(host_report(host.client, DEADLINE), {"read": "RELEASE_OBSERVATION_TIMEOUT"})


if __name__ == "__main__":
    unittest.main()
