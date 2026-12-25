"""Home and the resource reconciliation read the newest released private source on the selected parent's history."""

import contextlib
import http.server
import io
import json
import os
import threading
import unittest
import urllib.request
from unittest.mock import patch

import private_source
from private_source import Refused

REPOSITORY = "synthetic-owner/synthetic-repository"
BASE = "/repos/" + REPOSITORY
SOURCE = "d" * 40
# Parent commits, oldest first, all on SOURCE's history unless a test says otherwise.
P1, P2, P3 = "1" * 40, "2" * 40, "3" * 40
# Private commits the parents pin.
A1, A2, A3 = "a" * 40, "b" * 40, "c" * 40
PINS = {P1: A1, P2: A2, P3: A3}
ORDER = [P1, P2, P3, SOURCE]


def record(identifier, parent, private=None, creator="github-actions[bot]", **changes):
    value = {
        "id": identifier,
        "sha": parent,
        "creator": {"login": creator, "type": "Bot"},
        "payload": {"private_sha": PINS.get(parent) if private is None else private, "parent_sha": parent},
    }
    value.update(changes)
    return value


class FakeApi:
    """GitHub's answers for one listing; histories are linear (ORDER) unless `comparisons` says otherwise."""

    def __init__(self, records, statuses=None, comparisons=None, gitlinks=None, failures=None, *, head=SOURCE):
        self.records, self.requests, self.head = records, [], head
        self.statuses = statuses or {}
        self.comparisons = comparisons or {}
        self.gitlinks = {**PINS, **(gitlinks or {})}
        self.failures = failures or {}

    def __call__(self, path):
        self.requests.append(path)
        for prefix, failure in self.failures.items():
            if path.startswith(prefix):
                raise failure
        if path == BASE + "/deployments?environment=private&per_page=100":
            return self.records
        if path == BASE + "/git/ref/heads/main":
            return self.head if isinstance(self.head, dict) else {"object": {"type": "commit", "sha": self.head}}
        if path.startswith(BASE + "/deployments/") and path.endswith("/statuses?per_page=10"):
            identifier = int(path.split("/deployments/", 1)[1].split("/", 1)[0])
            return self.statuses.get(identifier, [{"state": "success"}])
        if path.startswith(BASE + "/compare/") and path.endswith("?per_page=1&page=2"):
            older, newer = path.removeprefix(BASE + "/compare/").removesuffix("?per_page=1&page=2").split("...")
            if (older, newer) in self.comparisons:
                return {"status": self.comparisons[(older, newer)]}
            if older == newer:
                return {"status": "identical"}
            if older in ORDER and newer in ORDER:
                return {"status": "ahead" if ORDER.index(older) < ORDER.index(newer) else "behind"}
            return {"status": "diverged"}
        if path.startswith(BASE + "/contents/private?ref="):
            ref = path.split("?ref=", 1)[1]
            return {"type": "submodule", "sha": self.gitlinks[ref]}
        raise AssertionError("unexpected request")


class Released(unittest.TestCase):
    def released(self, api):
        return private_source.released(api, REPOSITORY, SOURCE)

    def assert_refused(self, api, code):
        with self.assertRaises(Refused) as caught:
            self.released(api)
        self.assertEqual(str(caught.exception), code)

    def test_the_newest_successful_record_wins_and_the_one_before_it_is_checked(self):
        api = FakeApi([record(3, P3), record(2, P2), record(1, P1)])
        self.assertEqual(self.released(api), (A3, P3))
        self.assertEqual(api.requests[0], BASE + "/deployments?environment=private&per_page=100")
        # The second verified record is read too, then the scan stops.
        self.assertIn(BASE + "/deployments/2/statuses?per_page=10", api.requests)
        self.assertIn(BASE + "/compare/" + P3 + "..." + P2 + "?per_page=1&page=2", api.requests)
        self.assertNotIn(BASE + "/deployments/1/statuses?per_page=10", api.requests)
        # A single record is enough.
        self.assertEqual(self.released(FakeApi([record(1, P1)])), (A1, P1))
        # The source itself may be the released parent.
        self.assertEqual(
            self.released(FakeApi([record(4, SOURCE, A3), record(3, P3)], gitlinks={SOURCE: A3})), (A3, SOURCE)
        )

    def test_released_state_reports_deferred_flag_only_when_true(self):
        deferred_record = record(3, P3)
        deferred_record["payload"]["deferred"] = True
        self.assertEqual(
            private_source.released_state(FakeApi([deferred_record, record(2, P2)]), REPOSITORY, SOURCE),
            (A3, P3, True),
        )
        for value in (False, "true", 1, None):
            with self.subTest(value=value):
                item = record(3, P3)
                item["payload"]["deferred"] = value
                self.assertEqual(
                    private_source.released_state(FakeApi([item, record(2, P2)]), REPOSITORY, SOURCE),
                    (A3, P3, False),
                )
        self.assertEqual(
            private_source.released_state(FakeApi([record(3, P3)]), REPOSITORY, SOURCE),
            (A3, P3, False),
        )

    def test_an_inactive_record_counts_only_after_its_own_success(self):
        api = FakeApi([record(3, P3), record(2, P2)], statuses={3: [{"state": "inactive"}, {"state": "success"}]})
        self.assertEqual(self.released(api), (A3, P3))
        for states in (["inactive"], ["inactive"] * 10 + ["success"], ["inactive", "failure"]):
            with self.subTest(states=states):
                api = FakeApi([record(3, P3), record(2, P2)], statuses={3: [{"state": state} for state in states]})
                self.assertEqual(self.released(api), (A2, P2))

    def test_unfinished_or_failed_releases_are_skipped(self):
        for states in ([], ["in_progress"], ["queued"], ["pending"], ["failure", "success"], ["error"]):
            with self.subTest(states=states):
                api = FakeApi([record(3, P3), record(2, P2)], statuses={3: [{"state": state} for state in states]})
                self.assertEqual(self.released(api), (A2, P2))

    def test_twenty_five_failed_records_are_read_past(self):
        records = [record(100 - index, P3) for index in range(25)] + [record(50, P2), record(49, P1)]
        api = FakeApi(records, statuses={100 - index: [{"state": "failure"}] for index in range(25)})
        self.assertEqual(self.released(api), (A2, P2))

    def test_a_hundred_failed_records_or_none_are_unreleased(self):
        records = [record(200 - index, P3) for index in range(100)] + [record(50, P2)]
        api = FakeApi(records, statuses={200 - index: [{"state": "failure"}] for index in range(100)})
        self.assert_refused(api, "PRIVATE_SOURCE_UNRELEASED")
        # Only the first page's hundred records are read.
        self.assertNotIn(BASE + "/deployments/50/statuses?per_page=10", api.requests)
        self.assert_refused(FakeApi([]), "PRIVATE_SOURCE_UNRELEASED")

    def test_another_creators_record_is_skipped(self):
        for creator in ("synthetic-user", "dependabot[bot]", None):
            with self.subTest(creator=creator):
                foreign = record(3, P3, A1, creator=creator)
                api = FakeApi([foreign, record(2, P2), record(1, P1)])
                self.assertEqual(self.released(api), (A2, P2))
                self.assertNotIn(BASE + "/deployments/3/statuses?per_page=10", api.requests)
        no_creator = record(3, P3)
        del no_creator["creator"]
        self.assertEqual(self.released(FakeApi([no_creator, record(2, P2)])), (A2, P2))

    def test_a_malformed_workflow_record_fails_closed(self):
        malformed = [
            record(3, P3, "A" * 40),
            record(3, P3, A3[:39]),
            record(3, P3, payload={"private_sha": A3}),
            record(3, P3, payload={"private_sha": A3, "parent_sha": 7}),
            record(3, P3, payload=None),
            record(3, P3, sha=P2),
            record("3", P3),
            record(0, P3),
            "synthetic-private-value",
        ]
        for value in malformed:
            with self.subTest(value=value):
                self.assert_refused(FakeApi([value, record(2, P2)]), "PRIVATE_SOURCE_RECORD_INVALID")

    def test_a_parent_off_the_source_history_is_skipped(self):
        for status in ("behind", "diverged"):
            with self.subTest(status=status):
                api = FakeApi([record(3, P3), record(2, P2)], comparisons={(P3, SOURCE): status})
                self.assertEqual(self.released(api), (A2, P2))
                self.assertNotIn(BASE + "/contents/private?ref=" + P3, api.requests)

    def test_a_record_whose_parent_pins_another_commit_fails_closed(self):
        self.assert_refused(FakeApi([record(3, P3, A2), record(2, P2)]), "PRIVATE_SOURCE_RECORD_INVALID")
        # The second verified record must pin its own commit as well.
        self.assert_refused(FakeApi([record(3, P3), record(2, P2, A1)]), "PRIVATE_SOURCE_RECORD_INVALID")

        class NotSubmodule(FakeApi):
            def __call__(self, path):
                if path.startswith(BASE + "/contents/private?ref="):
                    self.requests.append(path)
                    return {"type": "file", "sha": A3}
                return super().__call__(path)

        self.assert_refused(NotSubmodule([record(3, P3)]), "PRIVATE_SOURCE_RECORD_INVALID")

    def test_a_newer_record_naming_an_older_parent_fails_closed(self):
        self.assert_refused(FakeApi([record(3, P2), record(2, P3)]), "PRIVATE_SOURCE_RECORD_INVALID")
        # Failed or foreign records in between do not hide it.
        api = FakeApi(
            [record(4, P1), record(3, P3, A1, creator="synthetic-user"), record(2, P3), record(1, P2)],
            statuses={2: [{"state": "inactive"}, {"state": "success"}]},
        )
        self.assert_refused(api, "PRIVATE_SOURCE_RECORD_INVALID")
        # A repeated release of the same parent is not older.
        self.assertEqual(self.released(FakeApi([record(3, P3), record(2, P3)])), (A3, P3))
        # Neither is a parent that the newest record's parent does not contain.
        api = FakeApi([record(3, P3), record(2, P2)], comparisons={(P3, P2): "diverged"})
        self.assertEqual(self.released(api), (A3, P3))

    def test_unreadable_answers_are_unavailable(self):
        for path, failure in (
            ("/deployments?", Refused("PRIVATE_SOURCE_UNAVAILABLE")),
            ("/deployments/3/statuses", Refused("PRIVATE_SOURCE_UNAVAILABLE")),
            ("/compare/", Refused("PRIVATE_SOURCE_UNAVAILABLE")),
        ):
            with self.subTest(path=path):
                api = FakeApi([record(3, P3), record(2, P2)], failures={BASE + path: failure})
                self.assert_refused(api, "PRIVATE_SOURCE_UNAVAILABLE")

        class Shapes(FakeApi):
            def __init__(self, answers):
                super().__init__([record(3, P3), record(2, P2)])
                self.answers = answers

            def __call__(self, path):
                for prefix, answer in self.answers.items():
                    if path.startswith(BASE + prefix):
                        self.requests.append(path)
                        return answer
                return super().__call__(path)

        for answers in (
            {"/deployments?": {"records": []}},
            {"/deployments/3/statuses": {"state": "success"}},
            {"/deployments/3/statuses": ["success"]},
            {"/compare/": {"status": "synthetic"}},
            {"/compare/": []},
        ):
            with self.subTest(answers=answers):
                self.assert_refused(Shapes(answers), "PRIVATE_SOURCE_UNAVAILABLE")

    def test_inputs_are_checked_before_any_request(self):
        for repository, source in (
            ("synthetic", SOURCE),
            ("owner/repo/extra", SOURCE),
            (REPOSITORY, SOURCE.upper()),
            (REPOSITORY, ""),
            (REPOSITORY, None),
        ):
            with self.subTest(repository=repository, source=source):
                api = FakeApi([record(3, P3)])
                with self.assertRaises(Refused) as caught:
                    private_source.released(api, repository, source)
                self.assertEqual(str(caught.exception), "PRIVATE_SOURCE_INPUT_INVALID")
                self.assertEqual(api.requests, [])


class Pending(unittest.TestCase):
    def test_pending_only_when_the_gitlink_is_not_the_released_source(self):
        api = FakeApi([record(3, P3), record(2, P2)])
        self.assertFalse(private_source.pending(api, REPOSITORY, SOURCE, A3))
        self.assertTrue(private_source.pending(api, REPOSITORY, SOURCE, A2))
        for gitlink in ("", A3.upper(), None):
            with self.subTest(gitlink=gitlink):
                self.assertTrue(private_source.pending(api, REPOSITORY, SOURCE, gitlink))

    def test_any_failure_counts_as_pending(self):
        failing = [
            FakeApi([]),
            FakeApi([record(3, P3, A2)]),
            FakeApi([record(3, P3)], failures={BASE: Refused("PRIVATE_SOURCE_UNAVAILABLE")}),
            FakeApi([record(3, P3)], failures={BASE: RuntimeError("synthetic-private-value")}),
        ]
        for api in failing:
            with self.subTest(requests=len(api.requests)):
                self.assertTrue(private_source.pending(api, REPOSITORY, SOURCE, A3))
        self.assertTrue(private_source.pending(FakeApi([record(3, P3)]), "synthetic", SOURCE, A3))


class Forward(unittest.TestCase):
    """A release inside the private-production lock: its source must be on main and never older than the newest
    released parent."""

    def forward(self, api, source=SOURCE):
        try:
            private_source.forward(api, REPOSITORY, source)
        except Refused as refused:
            return str(refused)
        return None

    def test_a_source_on_main_at_or_after_the_newest_release_goes(self):
        for source, head in ((SOURCE, SOURCE), (P3, SOURCE), (P3, P3)):
            with self.subTest(source=source, head=head):
                api = FakeApi([record(3, P3), record(2, P2)], head=head)
                self.assertIsNone(self.forward(api, source))
                self.assertEqual(api.requests[0], BASE + "/git/ref/heads/main")
        # The source is main's head: no comparison with it is needed.
        api = FakeApi([record(3, P3), record(2, P2)])
        self.forward(api)
        self.assertNotIn(f"{BASE}/compare/{SOURCE}...{SOURCE}?per_page=1&page=2", api.requests)
        # Nothing released yet: any source on main goes.
        self.assertIsNone(self.forward(FakeApi([]), P1))

    def test_an_older_source_or_one_off_main_is_refused(self):
        self.assertEqual(self.forward(FakeApi([record(3, P3), record(2, P2)]), P2), "PRIVATE_SOURCE_SUPERSEDED")
        self.assertEqual(self.forward(FakeApi([record(3, P3)], head=P2)), "PRIVATE_SOURCE_NOT_ON_MAIN")
        other = "e" * 40
        self.assertEqual(self.forward(FakeApi([record(3, P3)]), other), "PRIVATE_SOURCE_NOT_ON_MAIN")
        api = FakeApi([record(3, P3)], comparisons={(P3, SOURCE): "diverged"}, head="f" * 40)
        self.assertEqual(self.forward(api, P3), "PRIVATE_SOURCE_NOT_ON_MAIN")

    def test_unreadable_answers_fail_closed(self):
        for head in ({}, {"object": {"type": "tag", "sha": SOURCE}}, {"object": {"type": "commit", "sha": "x"}}, []):
            with self.subTest(head=head):
                self.assertEqual(self.forward(FakeApi([record(3, P3)], head=head)), "PRIVATE_SOURCE_UNAVAILABLE")
        api = FakeApi([record(3, P3)], head="f" * 40, comparisons={(SOURCE, "f" * 40): "unknown"})
        self.assertEqual(self.forward(api), "PRIVATE_SOURCE_UNAVAILABLE")
        self.assertEqual(self.forward(FakeApi([record(3, P2), record(2, P3)])), "PRIVATE_SOURCE_RECORD_INVALID")
        failing = FakeApi([record(3, P3)], failures={BASE + "/deployments": Refused("PRIVATE_SOURCE_UNAVAILABLE")})
        self.assertEqual(self.forward(failing), "PRIVATE_SOURCE_UNAVAILABLE")
        for repository, source in (("synthetic", SOURCE), (REPOSITORY, SOURCE.upper()), (REPOSITORY, "")):
            with self.subTest(repository=repository, source=source):
                api = FakeApi([record(3, P3)])
                with self.assertRaisesRegex(Refused, "^PRIVATE_SOURCE_INPUT_INVALID$"):
                    private_source.forward(api, repository, source)
                self.assertEqual(api.requests, [])


class Service:
    """A loopback server answering each request with the next scripted response."""

    def __init__(self, responses):
        self.responses = list(responses)
        self.requests = []
        service = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def answer(self):
                service.requests.append((self.command, self.path, self.headers.get("Authorization")))
                status, body, headers = service.responses.pop(0)
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                for name, value in headers.items():
                    self.send_header(name, value)
                self.end_headers()
                self.wfile.write(body)

            do_GET = do_POST = answer

            def log_message(self, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *args):
        self.server.shutdown()
        self.server.server_close()


def reply(status=200, document=None, headers=None, body=None):
    return (
        status,
        json.dumps(document if document is not None else []).encode() if body is None else body,
        headers or {},
    )


class GitHubReads(unittest.TestCase):
    PATH = BASE + "/deployments?environment=private&per_page=100"

    def read(self, *responses, path=None):
        sleeps = []
        opener = urllib.request.build_opener(private_source._NoRedirect, urllib.request.ProxyHandler({}))
        with Service(responses) as service:
            api = private_source.GitHub("synthetic-token", base=service.url, opener=opener, sleep=sleeps.append)
            try:
                result = api(path or self.PATH)
            except Refused as refused:
                result = str(refused)
        return result, service.requests, sleeps

    def test_reads_with_the_token_and_get_only(self):
        result, requests, sleeps = self.read(reply(document=[{"id": 1}]))
        self.assertEqual(result, [{"id": 1}])
        self.assertEqual(requests, [("GET", self.PATH, "Bearer synthetic-token")])
        self.assertEqual(sleeps, [])

    def test_server_errors_and_rate_limits_are_retried_twice(self):
        result, requests, sleeps = self.read(reply(502, body=b"gateway"), reply(document=[]))
        self.assertEqual((result, len(requests), sleeps), ([], 2, [2]))
        result, requests, sleeps = self.read(reply(429, body=b"{}"), reply(503, body=b"{}"), reply(document=[]))
        self.assertEqual((result, len(requests), sleeps), ([], 3, [2, 5]))
        result, requests, sleeps = self.read(*[reply(500, body=b"synthetic-private-value")] * 3)
        self.assertEqual((result, len(requests), sleeps), ("PRIVATE_SOURCE_UNAVAILABLE", 3, [2, 5]))

    def test_client_errors_are_not_retried(self):
        for status in (404, 401, 403, 422):
            with self.subTest(status=status):
                result, requests, sleeps = self.read(reply(status, body=b"{}"))
                self.assertEqual((result, len(requests), sleeps), ("PRIVATE_SOURCE_UNAVAILABLE", 1, []))

    def test_actions_run_jobs_404_is_retried(self):
        jobs_path = BASE + "/actions/runs/99/jobs?filter=latest&per_page=100&page=1"
        result, requests, sleeps = self.read(
            reply(404, body=b"{}"), reply(404, body=b"{}"), reply(document={"jobs": []}), path=jobs_path
        )
        self.assertEqual((result, len(requests), sleeps), ({"jobs": []}, 3, [2, 5]))

        result, requests, sleeps = self.read(*[reply(404, body=b"{}")] * 4, path=jobs_path)
        self.assertEqual((result, len(requests), sleeps), ("PRIVATE_SOURCE_UNAVAILABLE", 4, [2, 5, 15]))

        for status in (401, 403, 422):
            with self.subTest(status=status):
                result, requests, sleeps = self.read(reply(status, body=b"{}"), path=jobs_path)
                self.assertEqual((result, len(requests), sleeps), ("PRIVATE_SOURCE_UNAVAILABLE", 1, []))

    def test_a_redirect_is_refused_without_following_it(self):
        for status in (301, 302, 307):
            with self.subTest(status=status):
                result, requests, sleeps = self.read(
                    reply(status, body=b"{}", headers={"Location": "/synthetic-elsewhere"}), reply(document=[])
                )
                self.assertEqual((result, sleeps), ("PRIVATE_SOURCE_UNAVAILABLE", []))
                self.assertEqual([path for _, path, _ in requests], [self.PATH])

    def test_the_default_opener_refuses_a_redirect(self):
        # The opener GitHub() builds for production, not one the test builds: a redirect would carry the token.
        handlers = private_source.GitHub("synthetic-token").opener.handlers
        self.assertTrue(any(isinstance(handler, private_source._NoRedirect) for handler in handlers))
        self.assertFalse(any(type(handler) is urllib.request.HTTPRedirectHandler for handler in handlers))
        sleeps = []
        loopback = {"no_proxy": "127.0.0.1", "NO_PROXY": "127.0.0.1"}
        responses = [reply(302, body=b"{}", headers={"Location": "/synthetic-elsewhere"}), reply(document=[])]
        with patch.dict(os.environ, loopback), Service(responses) as service:
            api = private_source.GitHub("synthetic-token", base=service.url, sleep=sleeps.append)
            with self.assertRaises(Refused) as caught:
                api(self.PATH)
        self.assertEqual((str(caught.exception), sleeps), ("PRIVATE_SOURCE_UNAVAILABLE", []))
        self.assertEqual(service.requests, [("GET", self.PATH, "Bearer synthetic-token")])

    def test_unreadable_bodies_are_unavailable(self):
        for body in (b"synthetic-private-value", b"[" * 100000, b" " * (private_source.MAX_BYTES + 1)):
            with self.subTest(size=len(body)):
                result, requests, _ = self.read(reply(body=body))
                self.assertEqual((result, len(requests)), ("PRIVATE_SOURCE_UNAVAILABLE", 1))

    def test_transport_failures_are_retried_with_a_timeout(self):
        calls = []

        class Opener:
            def open(self, request, timeout):
                calls.append((request.get_method(), timeout))
                raise TimeoutError("synthetic-private-value")

        sleeps = []
        api = private_source.GitHub(
            "synthetic-token", base="https://api.example.invalid", opener=Opener(), sleep=sleeps.append
        )
        with self.assertRaises(Refused) as caught:
            api(self.PATH)
        self.assertEqual(str(caught.exception), "PRIVATE_SOURCE_UNAVAILABLE")
        self.assertEqual(calls, [("GET", 20)] * 3)
        self.assertEqual(sleeps, [2, 5])

    def test_requests_need_a_token_and_a_repository_path(self):
        with self.assertRaises(Refused) as caught:
            private_source.GitHub("")
        self.assertEqual(str(caught.exception), "PRIVATE_SOURCE_INPUT_INVALID")
        api = private_source.GitHub("synthetic-token", base="https://api.example.invalid")
        for path in ("/user", "https://example.invalid/repos/x", BASE + "/x\n", BASE + "/x y", BASE + "#x"):
            with self.subTest(path=path), self.assertRaises(Refused) as caught:
                api(path)
            self.assertEqual(str(caught.exception), "PRIVATE_SOURCE_INPUT_INVALID")


class CommandLine(unittest.TestCase):
    def run_main(self, argv, api):
        output = io.StringIO()
        with (
            patch.dict("os.environ", {"GITHUB_REPOSITORY": REPOSITORY, "GH_TOKEN": "synthetic-token"}),
            contextlib.redirect_stdout(output),
            contextlib.redirect_stderr(output),
        ):
            code = private_source.main(argv, api)
        return code, output.getvalue()

    def test_output_is_fixed_codes_and_shas_only(self):
        self.assertEqual(
            self.run_main(["released", "--source-sha", SOURCE], FakeApi([record(3, P3), record(2, P2)])),
            (0, f"private_sha={A3}\nparent_sha={P3}\n"),
        )
        self.assertEqual(
            self.run_main(["pending", "--source-sha", SOURCE, "--gitlink", A3], FakeApi([record(3, P3)])),
            (0, "pending=false\n"),
        )
        self.assertEqual(
            self.run_main(["pending", "--source-sha", SOURCE, "--gitlink", A2], FakeApi([])),
            (0, "pending=true\n"),
        )
        for api, code in (
            (FakeApi([]), "PRIVATE_SOURCE_UNRELEASED"),
            (FakeApi([record(3, P3, A2)]), "PRIVATE_SOURCE_RECORD_INVALID"),
            (
                FakeApi([record(3, P3)], failures={BASE: Refused("synthetic-private-value")}),
                "PRIVATE_SOURCE_UNAVAILABLE",
            ),
            (
                FakeApi([record(3, P3)], failures={BASE: RuntimeError("synthetic-private-value")}),
                "PRIVATE_SOURCE_UNAVAILABLE",
            ),
        ):
            with self.subTest(code=code):
                self.assertEqual(
                    self.run_main(["released", "--source-sha", SOURCE], api), (1, "::error::" + code + "\n")
                )
        self.assertEqual(
            self.run_main(["released", "--source-sha", SOURCE, "--gitlink", A3], FakeApi([record(3, P3)])),
            (1, "::error::PRIVATE_SOURCE_INPUT_INVALID\n"),
        )
        self.assertEqual(
            self.run_main(["forward", "--source-sha", SOURCE], FakeApi([record(3, P3)])),
            (0, "PRIVATE_SOURCE_FORWARD\n"),
        )
        self.assertEqual(
            self.run_main(["forward", "--source-sha", P2], FakeApi([record(3, P3)])),
            (1, "::error::PRIVATE_SOURCE_SUPERSEDED\n"),
        )
        self.assertEqual(
            self.run_main(["forward", "--source-sha", SOURCE, "--gitlink", A3], FakeApi([record(3, P3)])),
            (1, "::error::PRIVATE_SOURCE_INPUT_INVALID\n"),
        )
        self.assertEqual(
            self.run_main(["released", "--source-sha", "synthetic-private-value"], FakeApi([])),
            (1, "::error::PRIVATE_SOURCE_INPUT_INVALID\n"),
        )


if __name__ == "__main__":
    unittest.main()
