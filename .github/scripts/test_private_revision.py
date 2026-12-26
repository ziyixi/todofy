"""The scheduled reconciliation compares live private source identities with the pinned gitlink."""

import contextlib
import datetime
import hashlib
import http.server
import io
import json
import re
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import patch

import private_lane
import private_revision
from private_revision import Refused

PINNED, RELEASED, OTHER = "a" * 40, "b" * 40, "c" * 40
SOURCE, PARENT, SETTLED, NEWER = "d" * 40, "e" * 40, "1" * 40, "2" * 40
LANE_OLD, LANE_NEW = "4" * 40, "5" * 40
HOST = "synthetic-private.example.invalid"
REPOSITORY = "synthetic-owner/synthetic-repository"
BASE = "/repos/" + REPOSITORY
# Successful CI runs' IDs by commit.
RUN_IDS = {SETTLED: 601, NEWER: 602}
NOW = datetime.datetime(2026, 12, 4, 12, 0, tzinfo=datetime.UTC)


def stamp(hours):
    """A GitHub API timestamp `hours` before NOW."""
    return (NOW - datetime.timedelta(hours=hours)).strftime("%Y-%m-%dT%H:%M:%SZ")


def catalogue(*statuses, domains=(HOST,)):
    entries = [{"id": f"entry-{index}", "status": status} for index, status in enumerate(statuses)]
    return {
        "registry": {"entries": entries, "workers": [], "resources": []},
        "desired": {
            "version": 1,
            "zones": ["example.invalid"],
            "workers": {"synthetic-worker": {"custom_domains": list(domains)}},
        },
    }


def health(url="https://" + HOST + "/healthz", **extra):
    return {
        "type": "public_http",
        "enabled": True,
        "url": url,
        "expect": [200],
        "content_type": "application/json",
        "outside_access": True,
        **extra,
    }


class ProbeSelection(unittest.TestCase):
    def test_selects_only_enabled_health_probes_on_registered_domains(self):
        value = catalogue(
            health(),
            health(),
            health("https://" + HOST + "/healthz/freshness"),
            health("https://" + HOST + "/healthz", enabled=False),
            {"type": "link_only"},
            None,
        )
        self.assertEqual(private_revision.probe_urls(value), ["https://" + HOST + "/healthz"])
        ops_only = catalogue(health("https://" + HOST + "/healthz/ops"))
        self.assertEqual(private_revision.probe_urls(ops_only), ["https://" + HOST + "/healthz"])

    def test_a_probe_outside_the_catalogues_own_https_domains_is_refused(self):
        for url in (
            "http://" + HOST + "/healthz",
            "https://" + HOST + ":8443/healthz",
            "https://user@" + HOST + "/healthz",
            "https://" + HOST + "/healthz?x=1",
            "https://" + HOST + "/healthz#x",
            "https://other.example.invalid/healthz",
            "https://" + HOST.upper() + "/healthz",
        ):
            with self.subTest(url=url), self.assertRaisesRegex(Refused, "^PRIVATE_REVISION_CATALOG_INVALID$"):
                private_revision.probe_urls(catalogue(health(url)))

    def test_missing_or_malformed_registrations_fail_instead_of_passing_vacuously(self):
        with self.assertRaisesRegex(Refused, "^PRIVATE_REVISION_PROBE_MISSING$"):
            private_revision.probe_urls(catalogue(health("https://" + HOST + "/healthz/freshness")))
        for value in (
            {},
            {"registry": {"entries": []}},
            catalogue(health(url=7)),
            catalogue(health(), domains=(7,)),
            {"registry": {"entries": [7]}, "desired": {"workers": {}}},
        ):
            with self.subTest(value=value), self.assertRaisesRegex(Refused, "^PRIVATE_REVISION_CATALOG_INVALID$"):
                private_revision.probe_urls(value)


class FakeService:
    """A loopback server answering each request with the next scripted response."""

    def __init__(self, responses):
        self.responses = list(responses)
        self.paths = []
        service = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                service.paths.append((self.path, self.headers.get("Authorization"), self.headers.get("Cookie")))
                status, content_type, body, headers = service.responses.pop(0)
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(body)))
                for name, value in headers.items():
                    self.send_header(name, value)
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/healthz"
        self.thread = threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *args):
        self.server.shutdown()
        self.server.server_close()


def answer(status=200, document=None, content_type="application/json", headers=None, body=None):
    if body is None:
        body = json.dumps(document if document is not None else {}).encode()
    return status, content_type, body, headers or {}


def identities(worker=PINNED, collector=PINNED, **extra):
    return {"status": "healthy", "worker_sha": worker, "collector_sha": collector, **extra}


class LiveSources(unittest.TestCase):
    def probe(self, *responses):
        sleeps = []
        opener = urllib.request.build_opener(private_revision._NoRedirect, urllib.request.ProxyHandler({}))
        with FakeService(responses) as service:
            try:
                return private_revision.live_sources(service.url, opener, sleeps.append), service.paths, sleeps
            except Refused as refused:
                return str(refused), service.paths, sleeps

    def test_reads_both_identities_anonymously(self):
        sources, paths, _ = self.probe(answer(document=identities(PINNED, RELEASED)))
        self.assertEqual(sources, {PINNED, RELEASED})
        self.assertEqual(paths, [("/healthz", None, None)])

    def test_a_degraded_json_answer_still_reports_identities_but_needs_both(self):
        sources, _, _ = self.probe(answer(503, identities(status="degraded")))
        self.assertEqual(sources, {PINNED})
        # A briefly unreachable collector reports no identity; it is retried like a gateway error.
        unreachable = answer(503, identities(collector="", status="degraded"))
        sources, paths, sleeps = self.probe(unreachable, answer(document=identities()))
        self.assertEqual((sources, len(paths), sleeps), ({PINNED}, 2, [10]))
        sources, paths, _ = self.probe(*[unreachable] * 3)
        self.assertEqual((sources, len(paths)), ("PRIVATE_REVISION_UNAVAILABLE", 3))

    def test_reads_gateway_build_identity_and_leaves_unidentified_services_out(self):
        sources, paths, sleeps = self.probe(answer(document={"status": "healthy", "build": PINNED}))
        self.assertEqual((sources, len(paths), sleeps), ({PINNED}, 1, []))
        sources, paths, sleeps = self.probe(answer(503, {"status": "unreachable", "build": RELEASED}))
        self.assertEqual((sources, len(paths), sleeps), ({RELEASED}, 1, []))
        empty_build = answer(503, {"status": "unreachable", "build": ""})
        sources, paths, sleeps = self.probe(empty_build, answer(document={"status": "healthy", "build": PINNED}))
        self.assertEqual((sources, len(paths), sleeps), ({PINNED}, 2, [10]))
        for response in (answer(document={"status": "ok"}), answer(document={})):
            with self.subTest(response=response[:2]):
                sources, paths, sleeps = self.probe(response)
                self.assertEqual((sources, len(paths), sleeps), (set(), 1, []))

    def test_gateway_errors_retry_a_bounded_number_of_times(self):
        sources, paths, sleeps = self.probe(
            answer(502, body=b"gateway"), answer(504, body=b"gateway"), answer(document=identities())
        )
        self.assertEqual((sources, len(paths), sleeps), ({PINNED}, 3, [10, 10]))
        sources, paths, _ = self.probe(*[answer(503, content_type="text/html", body=b"<html>")] * 3)
        self.assertEqual((sources, len(paths)), ("PRIVATE_REVISION_UNAVAILABLE", 3))

    def test_redirects_other_errors_and_unexpected_bodies_are_unavailable_at_once(self):
        for response in (
            answer(302, headers={"Location": "https://login.example.invalid/"}),
            answer(404, identities()),
            answer(204, body=b""),
            answer(document=identities(), content_type="text/html"),
            answer(body=b"{" * 10),
            answer(body=b" " * (private_revision.MAX_BODY_BYTES + 1)),
            answer(document=[PINNED]),
            answer(document=identities(worker=PINNED.upper())),
            answer(document={"worker_sha": PINNED}),
        ):
            with self.subTest(response=response[:2]):
                sources, paths, _ = self.probe(response)
                self.assertEqual((sources, len(paths)), ("PRIVATE_REVISION_UNAVAILABLE", 1))

    def test_an_unreachable_service_is_unavailable_after_the_retries(self):
        with FakeService([]) as service:
            url = service.url
        sleeps = []
        with self.assertRaisesRegex(Refused, "^PRIVATE_REVISION_UNAVAILABLE$"):
            private_revision.live_sources(
                url, urllib.request.build_opener(urllib.request.ProxyHandler({})), sleeps.append
            )
        self.assertEqual(sleeps, [10, 10])


class GitHubApi(unittest.TestCase):
    def test_a_redirect_is_refused_without_sending_the_token_on(self):
        with FakeService([answer(document={})]) as target, FakeService([]) as api:
            api.responses.append(answer(302, headers={"Location": target.url}))
            environment = {"GITHUB_API_URL": api.url.removesuffix("/healthz"), "GH_TOKEN": "synthetic-token"}
            with (
                patch.dict("os.environ", environment),
                patch.object(urllib.request, "getproxies", return_value={}),
                self.assertRaises(urllib.error.HTTPError) as raised,
            ):
                private_revision.github("/repos/" + REPOSITORY + "/deployments")
            raised.exception.close()
        self.assertEqual(api.paths, [("/repos/" + REPOSITORY + "/deployments", "Bearer synthetic-token", None)])
        self.assertEqual(target.paths, [])


class Comparison(unittest.TestCase):
    """The live sources against the pin and the newest verified release; the private lane settled the pin at
    SETTLED, a later commit on this source's history."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.catalogue = Path(directory.name) / "catalogue.json"
        self.catalogue.write_text(json.dumps(catalogue(health(), health("https://" + HOST + "/healthz/freshness"))))
        self.calls = []
        self.records = [
            {
                "id": 41,
                "sha": PARENT,
                "environment": "private",
                "payload": {"private_sha": RELEASED, "parent_sha": PARENT},
            }
        ]
        self.statuses = [{"state": "success"}, {"state": "in_progress"}]
        self.comparison = {"status": "ahead"}
        self.contents = {"type": "submodule", "sha": RELEASED}
        # The newest lane run on main settled at SETTLED, which pins the current gitlink.
        self.lane_runs = {"workflow_runs": [self.lane_run(901, SETTLED)]}
        self.lane_jobs = {"jobs": [{"name": private_lane.SETTLED_JOB, "conclusion": "success"}]}
        self.settled_on_source = {"status": "ahead"}
        self.release_before_settled = {"status": "ahead"}
        self.settled_contents = {"type": "submodule", "sha": PINNED}
        # The newest successful main push run of CI, which that lane run followed.
        self.runs = {"workflow_runs": [self.ci_run(SETTLED)]}

        def git(root, *arguments):
            self.assertEqual(root, "selected-source")
            return {("ls-tree", "HEAD", "private"): f"160000 commit {PINNED}\tprivate", ("rev-parse", "HEAD"): SOURCE}[
                arguments
            ]

        patcher = patch.object(private_revision.private_catalog, "git", side_effect=git)
        patcher.start()
        self.addCleanup(patcher.stop)

    @staticmethod
    def ci_run(head, **extra):
        return {
            "id": RUN_IDS.get(head, 699),
            "head_sha": head,
            "head_branch": "main",
            "event": "push",
            "conclusion": "success",
            "run_started_at": stamp(80 / 60),
            "updated_at": stamp(70 / 60),
            **extra,
        }

    @staticmethod
    def lane_run(identifier, head):
        return {
            "id": identifier,
            "head_sha": head,
            "head_branch": "main",
            "status": "completed",
            "conclusion": "success",
            "created_at": stamp(1),
        }

    def api(self, path):
        self.calls.append(path)
        base = "/repos/" + REPOSITORY
        responses = {
            base + "/deployments?environment=private&per_page=1": self.records,
            base + "/deployments/41/statuses?per_page=10": self.statuses,
            base + f"/compare/{PARENT}...{SOURCE}?per_page=1&page=2": self.comparison,
            base + f"/contents/private?ref={PARENT}": self.contents,
            base + f"/compare/{SOURCE}...{SOURCE}?per_page=1&page=2": {"status": "identical"},
            base + f"/contents/private?ref={SOURCE}": self.settled_contents,
            base + "/actions/workflows/private-deploy.yml/runs?branch=main&per_page=30": self.lane_runs,
            base + "/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=5": self.runs,
            base + f"/compare/{NEWER}...{SOURCE}?per_page=1&page=2": {"status": "behind"},
            base + f"/compare/{SETTLED}...{SOURCE}?per_page=1&page=2": self.settled_on_source,
            base + f"/compare/{PARENT}...{SETTLED}?per_page=1&page=2": self.release_before_settled,
            base + f"/contents/private?ref={SETTLED}": self.settled_contents,
            base + "/actions/runs/901/jobs?filter=latest&per_page=100&page=1": self.lane_jobs,
        }
        if re.fullmatch(
            re.escape(base) + r"/actions/workflows/(ci|private-deploy)\.yml/runs\?branch=main&status=\w+"
            r"&per_page=100",
            path,
        ):
            # Nothing in flight on main.
            return {"workflow_runs": []}
        value = responses[path]
        if isinstance(value, Exception):
            raise value
        return value

    def check(self, *live):
        probes = []

        def probe(url):
            probes.append(url)
            return set(live)

        try:
            code = private_revision.check(
                "selected-source", self.catalogue, repository=REPOSITORY, api=self.api, probe=probe, now=NOW
            )
        except Refused as refused:
            code = str(refused)
        self.assertEqual(probes, ["https://" + HOST + "/healthz"])
        return code

    def test_live_sources_at_the_pinned_gitlink_need_no_release_record(self):
        self.assertEqual(self.check(PINNED), "PRIVATE_REVISION_MATCHES_PIN")
        self.assertFalse(any("/deployments" in path for path in self.calls))
        # The lane's runs, CI's newest runs, and the settled run's place on this main, jobs and gitlink.
        self.assertEqual(len(self.calls), 5)

    def test_an_unpublished_pin_matches_the_newest_verified_release_on_this_main(self):
        self.assertEqual(self.check(RELEASED), "PRIVATE_REVISION_MATCHES_RELEASE")
        # The record's four reads, the lane's five, and the release's place on the settled run's history.
        self.assertEqual(len(self.calls), 10)
        self.assertIn(BASE + f"/compare/{PARENT}...{SETTLED}?per_page=1&page=2", self.calls)
        self.calls.clear()
        self.statuses = [{"state": "inactive"}, {"state": "success"}]
        self.comparison = {"status": "identical"}
        self.settled_on_source = {"status": "identical"}
        self.release_before_settled = {"status": "identical"}
        # A settled lane run for a newer main than this source is skipped.
        self.lane_runs = {"workflow_runs": [self.lane_run(902, NEWER), self.lane_run(901, SETTLED)]}
        self.assertEqual(self.check(RELEASED), "PRIVATE_REVISION_MATCHES_RELEASE")
        self.assertNotIn(BASE + "/actions/runs/902/jobs?filter=latest&per_page=100&page=1", self.calls)

    def test_a_pin_the_lane_has_not_settled_since_the_release_is_pending(self):
        cases = [
            # The pin advanced, and no lane run has settled it.
            ("settled_contents", {"type": "submodule", "sha": RELEASED}),
            ("lane_jobs", {"jobs": [{"name": private_lane.SETTLED_JOB, "conclusion": "failure"}]}),
            ("lane_jobs", {"jobs": []}),
            ("settled_on_source", {"status": "behind"}),
            # A later lane run published a source that no lane run has settled.
            ("release_before_settled", {"status": "behind"}),
        ]
        for name, value in cases:
            with self.subTest(name=name, value=value):
                original = getattr(self, name)
                setattr(self, name, value)
                try:
                    self.assertEqual(self.check(RELEASED), "PRIVATE_REVISION_RELEASE_PENDING")
                finally:
                    setattr(self, name, original)
        # A successful CI push run nothing on the lane followed for over an hour is missing.
        self.lane_runs = {"workflow_runs": []}
        self.assertEqual(self.check(RELEASED), "PRIVATE_REVISION_LANE_MISSING")

    def test_malformed_run_answers_are_invalid(self):
        for value in (
            {},
            {"workflow_runs": [{"head_sha": SETTLED}]},
            {"workflow_runs": [self.ci_run(7)]},
            {"workflow_runs": [self.ci_run(SETTLED, id="601")]},
            {"workflow_runs": [self.ci_run(SETTLED, event="workflow_dispatch")]},
            {"workflow_runs": [self.ci_run(SETTLED, conclusion="failure")]},
        ):
            with self.subTest(value=value):
                self.runs = value
                self.assertEqual(self.check(RELEASED), "PRIVATE_REVISION_RECORD_INVALID")
        self.runs = {"workflow_runs": [self.ci_run(SETTLED)]}
        self.settled_contents = {"type": "submodule", "sha": PINNED.upper()}
        self.assertEqual(self.check(RELEASED), "PRIVATE_REVISION_RECORD_INVALID")

    def test_a_service_that_reports_no_source_identity_is_left_out(self):
        other = "other-private.example.invalid"
        self.catalogue.write_text(
            json.dumps(catalogue(health(), health("https://" + other + "/healthz"), domains=(HOST, other)))
        )
        answers = {"https://" + HOST + "/healthz": {PINNED}, "https://" + other + "/healthz": set()}

        def check():
            try:
                return private_revision.check(
                    "selected-source",
                    self.catalogue,
                    repository=REPOSITORY,
                    api=self.api,
                    probe=answers.__getitem__,
                    now=NOW,
                )
            except Refused as refused:
                return str(refused)

        self.assertEqual(check(), "PRIVATE_REVISION_MATCHES_PIN")
        answers["https://" + other + "/healthz"] = {OTHER}
        self.assertEqual(check(), "PRIVATE_REVISION_MISMATCH")
        # With no answer reporting the identities, nothing was compared.
        answers.update({url: set() for url in answers})
        self.calls.clear()
        self.assertEqual(check(), "PRIVATE_REVISION_PROBE_MISSING")
        self.assertEqual(self.calls, [])

    def test_per_endpoint_receipt_verifies_selective_per_app_releases(self):
        second = "second-private.example.invalid"
        url1 = "https://" + HOST + "/healthz"
        url2 = "https://" + second + "/healthz"
        self.catalogue.write_text(
            json.dumps(catalogue(health(url1), health("https://" + second + "/healthz/ops"), domains=(HOST, second)))
        )
        self.records = [
            {
                "id": 41,
                "sha": PARENT,
                "environment": "private",
                "payload": {
                    "private_sha": RELEASED,
                    "parent_sha": PARENT,
                    "endpoints": {
                        hashlib.sha256(url1.encode()).hexdigest(): PINNED,
                        hashlib.sha256(url2.encode()).hexdigest(): RELEASED,
                    },
                },
            }
        ]
        answers = {url1: {PINNED}, url2: {RELEASED}}

        def run_check():
            try:
                return private_revision.check(
                    "selected-source",
                    self.catalogue,
                    repository=REPOSITORY,
                    api=self.api,
                    probe=answers.__getitem__,
                    now=NOW,
                )
            except Refused as refused:
                return str(refused)

        self.assertEqual(run_check(), "PRIVATE_REVISION_MATCHES_RELEASE")
        answers[url2] = {OTHER}
        self.assertEqual(run_check(), "PRIVATE_REVISION_MISMATCH")
        answers[url2] = {RELEASED}
        self.records[0]["payload"]["endpoints"] = {hashlib.sha256(url1.encode()).hexdigest(): PINNED}
        self.assertEqual(run_check(), "PRIVATE_REVISION_MISMATCH")
        self.records[0]["payload"]["endpoints"] = {"not-sha256": PINNED}
        self.assertEqual(run_check(), "PRIVATE_REVISION_RECORD_INVALID")

    def test_salted_endpoint_keys_match_salted_deployment_endpoints(self):
        host2 = "synthetic-second.example.invalid"
        url1, url2 = "https://" + HOST + "/healthz", "https://" + host2 + "/healthz"
        key1, key2 = "1" * 64, "2" * 64
        doc = catalogue(health(url1), health(url2), domains=(HOST, host2))
        doc["endpoint_keys"] = {url1: key1, url2: key2}
        self.catalogue.write_text(json.dumps(doc))
        self.records = [
            {
                "id": 41,
                "sha": PARENT,
                "environment": "private",
                "payload": {
                    "private_sha": RELEASED,
                    "parent_sha": PARENT,
                    "endpoints": {key1: PINNED, key2: RELEASED},
                },
            }
        ]
        answers = {url1: {PINNED}, url2: {RELEASED}}

        def run_check():
            try:
                return private_revision.check(
                    "selected-source",
                    self.catalogue,
                    repository=REPOSITORY,
                    api=self.api,
                    probe=answers.__getitem__,
                    now=NOW,
                )
            except Refused as refused:
                return str(refused)

        self.assertEqual(run_check(), "PRIVATE_REVISION_MATCHES_RELEASE")
        self.records[0]["payload"]["deferred"] = True
        for _ in range(7):
            self.assertEqual(run_check(), "PRIVATE_REVISION_MATCHES_RELEASE")
        answers[url2] = {OTHER}
        self.assertEqual(run_check(), "PRIVATE_REVISION_MISMATCH")

    def test_mixed_or_other_live_sources_are_a_mismatch(self):
        for live in ((PINNED, RELEASED), (OTHER,), (RELEASED, OTHER)):
            with self.subTest(live=live):
                self.assertEqual(self.check(*live), "PRIVATE_REVISION_MISMATCH")

    def test_only_the_admitted_publisher_can_explain_an_in_progress_receipt(self):
        # The daily check can meet a rollout with one endpoint intentionally left at its previous source.
        key = hashlib.sha256(f"https://{HOST}/healthz".encode()).hexdigest()
        units = {"a" * 16: {"action": "released", "run_id": "901"}, "b" * 16: {"action": "deferred", "run_id": "800"}}
        payload = {"parent_sha": SOURCE, "private_sha": PINNED, "endpoints": {key: RELEASED}, "units": units}
        record = self.records[0]
        record.update(sha=SOURCE, payload=payload, creator={"login": "github-actions[bot]"})
        self.statuses = [{"state": "in_progress"}]
        run = self.lane_runs["workflow_runs"][0]
        run.update(status="in_progress", conclusion=None, head_sha=SOURCE)
        self.lane_jobs["jobs"] = [
            {"name": private_lane.ADMIT_JOB, "conclusion": "success"},
            {"name": f"{private_lane.SOURCE_JOB} {SOURCE}", "conclusion": "success"},
        ]
        for _ in range(7):
            self.assertEqual(self.check(RELEASED), private_revision.RELEASE_IN_FLIGHT)
        self.assertEqual(self.check(OTHER), private_revision.MISMATCH)
        with self.assertRaisesRegex(Refused, private_revision.RELEASE_UNVERIFIED):
            private_revision.released_source(self.api, REPOSITORY, SOURCE)

        for field, value in (
            ("status", "completed"),
            ("head_branch", "other"),
            ("id", 902),
        ):
            with self.subTest(field=field), patch.dict(run, {field: value}):
                self.assertEqual(self.check(RELEASED), private_revision.RELEASE_UNVERIFIED)
        with patch.dict(record, creator={"login": "unknown"}):
            self.assertEqual(self.check(RELEASED), private_revision.RELEASE_UNVERIFIED)
        with patch.dict(record, sha=OTHER):
            self.assertEqual(self.check(RELEASED), private_revision.RECORD_INVALID)
        with patch.dict(self.settled_contents, sha=OTHER):
            self.assertEqual(self.check(RELEASED), private_revision.RECORD_INVALID)
        with patch.dict(units, {"c" * 16: {"action": "released", "run_id": "902"}}):
            self.assertEqual(self.check(RELEASED), private_revision.RELEASE_UNVERIFIED)
        with patch.dict(units, {"a" * 16: {"action": "held", "run_id": "901"}}):
            self.assertEqual(self.check(RELEASED), private_revision.RELEASE_UNVERIFIED)
        with patch.dict(self.lane_jobs["jobs"][1], name=f"{private_lane.SOURCE_JOB} {PARENT}"):
            self.assertEqual(self.check(RELEASED), private_revision.RELEASE_UNVERIFIED)
        with patch.dict(self.lane_jobs["jobs"][0], conclusion="skipped"):
            self.assertEqual(self.check(RELEASED), private_revision.RELEASE_UNVERIFIED)
        with patch.dict(payload, private_sha=OTHER):
            self.assertEqual(self.check(RELEASED), private_revision.RELEASE_UNVERIFIED)
        self.statuses = [{"state": "failure"}, {"state": "in_progress"}]
        self.assertEqual(self.check(RELEASED), private_revision.RELEASE_UNVERIFIED)

    def test_an_unverified_newest_release_does_not_stand_in_for_the_pin(self):
        for states in (["failure", "success"], ["in_progress"], ["inactive"], ["error"], []):
            with self.subTest(states=states):
                self.statuses = [{"state": state} for state in states]
                self.assertEqual(self.check(RELEASED), "PRIVATE_REVISION_RELEASE_UNVERIFIED")

    def test_a_record_outside_this_main_or_its_gitlink_is_invalid(self):
        cases = [
            ("records", []),
            ("records", [{**self.records[0], "sha": OTHER}]),
            ("records", [{**self.records[0], "id": "41"}]),
            ("records", [{**self.records[0], "payload": {"private_sha": RELEASED.upper(), "parent_sha": PARENT}}]),
            ("records", [{"id": 41}]),
            ("comparison", {"status": "diverged"}),
            ("comparison", {"status": "behind"}),
            ("contents", {"type": "submodule", "sha": OTHER}),
            ("contents", {"type": "file", "sha": RELEASED}),
            ("statuses", OSError("synthetic-private-host")),
        ]
        for name, value in cases:
            with self.subTest(name=name, value=value):
                original = getattr(self, name)
                setattr(self, name, value)
                try:
                    self.assertEqual(self.check(RELEASED), "PRIVATE_REVISION_RECORD_INVALID")
                finally:
                    setattr(self, name, original)

    def test_source_and_catalogue_failures_have_fixed_codes(self):
        with self.assertRaisesRegex(Refused, "^PRIVATE_REVISION_SOURCE_INVALID$"):
            private_revision.check(
                "selected-source",
                self.catalogue,
                repository="not a repository",
                api=self.api,
                probe=lambda url: {PINNED},
            )
        self.catalogue.write_text("{")
        with self.assertRaisesRegex(Refused, "^PRIVATE_REVISION_CATALOG_INVALID$"):
            private_revision.check(
                "selected-source", self.catalogue, repository=REPOSITORY, api=self.api, probe=lambda url: {PINNED}
            )
        with (
            patch.object(private_revision.private_catalog, "git", side_effect=ValueError("synthetic")),
            self.assertRaisesRegex(Refused, "^PRIVATE_REVISION_SOURCE_INVALID$"),
        ):
            private_revision.check(
                "selected-source", self.catalogue, repository=REPOSITORY, api=self.api, probe=lambda url: {PINNED}
            )
        self.assertEqual(self.calls, [])


class LaneSettlement(unittest.TestCase):
    """The private lane settles the pin: deferrals, runs in flight and a missing lane run."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.catalogue = Path(directory.name) / "catalogue.json"
        self.catalogue.write_text(json.dumps(catalogue(health())))
        self.calls = []
        # Newest first: a settled run at this source, an older settled run and a newer main's run.
        self.lane = [self.lane_run(901, SOURCE, hours=1)]
        self.jobs = {901: self.lane_jobs(settled="success")}
        # Commits on this source's history, and those after the newest private release record's parent.
        self.history = {SOURCE, LANE_OLD}
        self.after_release = {SOURCE, LANE_OLD}
        self.gitlinks = {SOURCE: PINNED, LANE_OLD: PINNED, LANE_NEW: PINNED, PARENT: RELEASED}
        # The newest successful CI push run on main started 80 minutes ago and completed 70 minutes ago, before the
        # lane run was created.
        self.ci = [
            {
                "id": 601,
                "head_sha": SOURCE,
                "head_branch": "main",
                "event": "push",
                "conclusion": "success",
                "run_started_at": self.stamp(hours=80 / 60),
                "updated_at": self.stamp(hours=70 / 60),
            }
        ]
        self.active = {}

        def git(root, *arguments):
            return {("ls-tree", "HEAD", "private"): f"160000 commit {PINNED}\tprivate", ("rev-parse", "HEAD"): SOURCE}[
                arguments
            ]

        patcher = patch.object(private_revision.private_catalog, "git", side_effect=git)
        patcher.start()
        self.addCleanup(patcher.stop)

    stamp = staticmethod(stamp)

    def lane_run(self, identifier, head, hours, status="completed", conclusion="success"):
        return {
            "id": identifier,
            "head_sha": head,
            "head_branch": "main",
            "status": status,
            "conclusion": conclusion,
            "created_at": self.stamp(hours),
        }

    @staticmethod
    def lane_jobs(settled=None, deferred=None, source=None):
        jobs = [
            {"name": "Select the private lane run", "conclusion": "success"},
            {"name": "Admit the private release", "conclusion": "success"},
        ]
        if source:
            jobs.append({"name": f"{private_lane.SOURCE_JOB} {source}", "conclusion": "success"})
        if settled:
            jobs.append({"name": private_lane.SETTLED_JOB, "conclusion": settled})
        if deferred:
            jobs.append({"name": private_lane.DEFERRED_JOB, "conclusion": deferred})
        return {"jobs": jobs}

    def api(self, path):
        self.calls.append(path)
        if path == BASE + "/actions/workflows/private-deploy.yml/runs?branch=main&per_page=30":
            value = self.lane if not isinstance(self.lane, list) else {"workflow_runs": self.lane}
        elif path == BASE + "/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=5":
            value = self.ci if not isinstance(self.ci, list) else {"workflow_runs": self.ci}
        elif match := re.fullmatch(
            re.escape(BASE) + r"/actions/runs/(\d+)/jobs\?filter=latest&per_page=100&page=1", path
        ):
            # A failed run's listing (startup failures list none) is read for its source.
            value = self.jobs.get(int(match[1]), {"jobs": []})
        elif match := re.fullmatch(re.escape(BASE) + r"/compare/(\w+)\.\.\.(\w+)\?per_page=1&page=2", path):
            older, newer = match[1], match[2]
            if older == PARENT:
                value = {"status": "ahead" if newer in self.after_release else "behind"}
            else:
                self.assertEqual(newer, SOURCE)
                value = {"status": "identical" if older == SOURCE else "ahead" if older in self.history else "behind"}
        elif match := re.fullmatch(re.escape(BASE) + r"/contents/private\?ref=(\w+)", path):
            value = {"type": "submodule", "sha": self.gitlinks[match[1]]}
        elif match := re.fullmatch(
            re.escape(BASE) + r"/actions/workflows/(ci\.yml|private-deploy\.yml)/runs"
            r"\?branch=main&status=(\w+)&per_page=100",
            path,
        ):
            value = {"workflow_runs": self.active.get((match[1], match[2]), [])}
        elif path == BASE + "/deployments?environment=private&per_page=1":
            value = [{"id": 41, "sha": PARENT, "payload": {"private_sha": RELEASED, "parent_sha": PARENT}}]
        elif path == BASE + "/deployments/41/statuses?per_page=10":
            value = [{"state": "success"}]
        else:
            raise AssertionError("unexpected read")
        if isinstance(value, Exception):
            raise value
        return value

    def check(self, live=PINNED):
        try:
            return private_revision.check(
                "selected-source",
                self.catalogue,
                repository=REPOSITORY,
                api=self.api,
                probe=lambda url: {live},
                now=NOW,
            )
        except Refused as refused:
            return str(refused)

    def reads_active_runs(self):
        return any("/runs?branch=main&status=" in path for path in self.calls)

    def test_a_settled_run_at_the_pin_matches(self):
        self.assertEqual(self.check(), "PRIVATE_REVISION_MATCHES_PIN")
        self.assertFalse(self.reads_active_runs())
        # The live sources at the newest release match once a settled run on its history pins the gitlink.
        self.assertEqual(self.check(RELEASED), "PRIVATE_REVISION_MATCHES_RELEASE")

    def test_matches_pin_still_needs_a_settled_run_at_the_pin(self):
        self.jobs[901] = self.lane_jobs()
        self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_PENDING")
        # No lane run at all, with the CI run completed within the hour.
        self.ci[0]["updated_at"] = self.stamp(hours=0.5)
        self.lane = []
        self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_PENDING")

    def test_a_settled_run_at_an_older_pin_is_pending(self):
        self.gitlinks[SOURCE] = OTHER
        # An older run settled at the pin does not count past a newer one that settled another pin.
        self.lane.append(self.lane_run(900, LANE_OLD, hours=3))
        self.jobs[900] = self.lane_jobs(settled="success")
        self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_PENDING")
        self.assertNotIn(BASE + "/actions/runs/900/jobs?filter=latest&per_page=100&page=1", self.calls)
        self.assertTrue(self.reads_active_runs())

    def test_a_settled_run_counts_for_the_source_it_named_not_its_own_commit(self):
        # The run started when main was at SOURCE but worked on an older green commit that pins another gitlink: it
        # released that one, so this pin is still pending.
        self.gitlinks[LANE_OLD] = OTHER
        self.jobs[901] = self.lane_jobs(settled="success", source=LANE_OLD)
        self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_PENDING")
        # Its listing is read once, for both what it decided and its source.
        self.assertEqual(self.calls.count(BASE + "/actions/runs/901/jobs?filter=latest&per_page=100&page=1"), 1)
        # An older source that pins this gitlink settles it.
        self.gitlinks[LANE_OLD] = PINNED
        self.assertEqual(self.check(), "PRIVATE_REVISION_MATCHES_PIN")
        # With the live sources at an earlier release, the source must be on that release's history.
        self.after_release = {SOURCE}
        self.assertEqual(self.check(RELEASED), "PRIVATE_REVISION_RELEASE_PENDING")
        self.after_release = {SOURCE, LANE_OLD}
        self.assertEqual(self.check(RELEASED), "PRIVATE_REVISION_MATCHES_RELEASE")

    def test_a_deferral_counts_for_the_source_it_named(self):
        self.deferred_lane(3)
        # The deferred run named a source that pins another gitlink: no deferral of this pin.
        self.gitlinks[LANE_OLD] = OTHER
        self.jobs[910] = self.lane_jobs(deferred="success", source=LANE_OLD)
        self.jobs[900] = self.lane_jobs(settled="success", source=LANE_OLD)
        self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_PENDING")
        self.jobs[910] = self.lane_jobs(deferred="success", source=SOURCE)
        self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_DEFERRED")

    def test_a_release_after_the_settled_run_is_pending(self):
        # A later run published the release but failed to settle; the older settled run is not on its history.
        self.lane = [self.lane_run(902, SOURCE, hours=1, conclusion="failure"), self.lane_run(900, LANE_OLD, hours=3)]
        self.jobs = {900: self.lane_jobs(settled="success")}
        self.assertEqual(self.check(RELEASED), "PRIVATE_REVISION_MATCHES_RELEASE")
        self.after_release = {SOURCE}
        self.assertEqual(self.check(RELEASED), "PRIVATE_REVISION_RELEASE_PENDING")

    def test_runs_that_neither_settled_nor_describe_this_main_are_passed_over(self):
        self.lane = [
            # A newer main's settled run, a superseded run, a failed run and one in progress.
            self.lane_run(905, LANE_NEW, hours=0.5),
            self.lane_run(904, SOURCE, hours=1),
            self.lane_run(903, SOURCE, hours=2, conclusion="failure"),
            self.lane_run(902, SOURCE, hours=2.5, status="in_progress", conclusion=None),
            self.lane_run(900, LANE_OLD, hours=3),
        ]
        self.jobs = {
            905: self.lane_jobs(settled="success"),
            904: self.lane_jobs(),
            903: self.lane_jobs(),
            900: self.lane_jobs(settled="success"),
        }
        self.assertEqual(self.check(), "PRIVATE_REVISION_MATCHES_PIN")
        self.assertNotIn(BASE + "/actions/runs/902/jobs?filter=latest&per_page=100&page=1", self.calls)
        self.assertNotIn(BASE + "/actions/runs/905/jobs?filter=latest&per_page=100&page=1", self.calls)
        # The failed run's listing is read once, for the source it tried.
        self.assertEqual(self.calls.count(BASE + "/actions/runs/903/jobs?filter=latest&per_page=100&page=1"), 1)
        # A settled run whose job failed did not settle.
        self.jobs[900] = self.lane_jobs(settled="failure")
        self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_PENDING")

    def deferred_lane(self, *hours):
        """Deferred runs of this pin (newest first), after a run that settled another pin."""
        self.gitlinks[LANE_OLD] = OTHER
        self.lane = [self.lane_run(910 + index, SOURCE, hours=age) for index, age in enumerate(hours)]
        self.lane.append(self.lane_run(900, LANE_OLD, hours=max(hours) + 1))
        self.jobs = {910 + index: self.lane_jobs(deferred="success") for index in range(len(hours))}
        self.jobs[900] = self.lane_jobs(settled="success")
        # The newest CI run started and completed before the newest deferral's run was created.
        self.ci[0]["run_started_at"] = self.stamp(min(hours) + 0.5)
        self.ci[0]["updated_at"] = self.stamp(min(hours) + 0.25)

    def test_a_recent_deferral_of_the_pin_is_a_warning(self):
        self.deferred_lane(2)
        self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_DEFERRED")
        self.deferred_lane(2, 30)
        self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_DEFERRED")

    def test_a_deferral_older_than_the_window_fails(self):
        # Counted from the pin's first deferral since the settled run, however recent the latest one is.
        self.deferred_lane(2, 37)
        self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_PENDING")
        self.deferred_lane(40)
        self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_PENDING")
        # A deferral of another pin does not explain this one.
        self.deferred_lane(2)
        self.gitlinks[SOURCE] = OTHER
        self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_PENDING")

    def test_the_deferral_window_is_36_hours(self):
        for age, expected in ((35.9, "PRIVATE_REVISION_RELEASE_DEFERRED"), (36.1, "PRIVATE_REVISION_RELEASE_PENDING")):
            with self.subTest(age=age):
                self.deferred_lane(age)
                self.assertEqual(self.check(), expected)
                self.deferred_lane(2, age)
                self.assertEqual(self.check(), expected)

    def test_a_failed_run_at_the_pin_after_its_deferral_ends_the_warning(self):
        """The release was tried after it was deferred and did not settle: pending (or in flight), never deferred."""
        select = {"name": "Select the private lane run", "conclusion": "success"}
        for label, conclusion, jobs in (
            ("failed", "failure", None),
            ("timed out", "timed_out", None),
            ("failed to start", "startup_failure", None),
            ("cancelled after admit answered", "cancelled", self.lane_jobs()),
            (
                "cancelled while admit failed",
                "cancelled",
                {"jobs": [select, {"name": "Admit the private release", "conclusion": "failure"}]},
            ),
        ):
            with self.subTest(run=label):
                self.deferred_lane(3)
                self.lane.insert(0, self.lane_run(920, SOURCE, hours=1, conclusion=conclusion))
                if jobs is not None:
                    self.jobs[920] = jobs
                self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_PENDING")
                self.assertEqual(self.check(RELEASED), "PRIVATE_REVISION_RELEASE_PENDING")
                # Every deferral since the settled run is ended, the oldest included.
                self.deferred_lane(3, 30)
                self.lane.insert(0, self.lane_run(920, SOURCE, hours=1, conclusion=conclusion))
                if jobs is not None:
                    self.jobs[920] = jobs
                self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_PENDING")
                # A run still in flight on main is the warning left.
                self.active = {
                    ("private-deploy.yml", "in_progress"): [
                        {"id": 950, "run_number": 12, "event": "workflow_dispatch", "status": "in_progress"}
                    ]
                }
                self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_IN_FLIGHT")
                self.active = {}

    def test_a_deferral_still_counts_past_runs_that_did_not_try_this_pin(self):
        select = {"name": "Select the private lane run", "conclusion": "success"}
        for label, run, jobs in (
            # Cancelled before admit (a pending run another replaced), a failure on a newer main, one at another pin,
            # one in progress, and one older than the deferral.
            ("cancelled before admit", self.lane_run(920, SOURCE, hours=1, conclusion="cancelled"), {"jobs": [select]}),
            ("a newer main", self.lane_run(920, LANE_NEW, hours=1, conclusion="failure"), None),
            ("another pin", self.lane_run(920, LANE_OLD, hours=1, conclusion="failure"), None),
            ("in progress", self.lane_run(920, SOURCE, hours=1, status="in_progress", conclusion=None), None),
        ):
            with self.subTest(run=label):
                self.deferred_lane(3)
                self.lane.insert(0, run)
                if jobs is not None:
                    self.jobs[920] = jobs
                self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_DEFERRED")
        # A failure between two deferrals: the newest deferral is still waiting, counted from the first.
        self.deferred_lane(2, 30)
        self.lane.insert(1, self.lane_run(920, SOURCE, hours=10, conclusion="failure"))
        self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_DEFERRED")
        self.deferred_lane(2, 37)
        self.lane.insert(1, self.lane_run(920, SOURCE, hours=10, conclusion="failure"))
        self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_PENDING")

    def test_a_run_in_flight_on_main_is_a_warning(self):
        self.jobs[901] = self.lane_jobs()
        for workflow, state in (
            ("ci.yml", "queued"),
            ("ci.yml", "in_progress"),
            ("private-deploy.yml", "waiting"),
            ("private-deploy.yml", "in_progress"),
        ):
            with self.subTest(workflow=workflow, state=state):
                self.active = {(workflow, state): [{"id": 950, "run_number": 12, "event": "push", "status": state}]}
                self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_IN_FLIGHT")
        # A run listed in flight that has completed since does not count.
        self.active = {("ci.yml", "queued"): [{"id": 950, "run_number": 12, "event": "push", "status": "completed"}]}
        self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_PENDING")
        # A recent deferral is reported first.
        self.deferred_lane(2)
        self.active = {("ci.yml", "queued"): [{"id": 950, "run_number": 12, "event": "push", "status": "queued"}]}
        self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_DEFERRED")

    def test_a_successful_ci_run_no_lane_run_followed_is_missing(self):
        # The lane run was created before the CI run started 80 minutes ago (it completed 70 minutes ago), so nothing
        # followed it.
        self.lane = [self.lane_run(901, SOURCE, hours=1.5)]
        self.assertEqual(self.check(), "PRIVATE_REVISION_LANE_MISSING")
        self.assertEqual(self.check(RELEASED), "PRIVATE_REVISION_LANE_MISSING")
        # Within the hour it may still come.
        self.ci[0]["updated_at"] = self.stamp(hours=50 / 60)
        self.assertEqual(self.check(), "PRIVATE_REVISION_MATCHES_PIN")
        self.ci[0]["updated_at"] = self.stamp(hours=59 / 60)
        self.assertEqual(self.check(), "PRIVATE_REVISION_MATCHES_PIN")
        self.ci[0]["updated_at"] = self.stamp(hours=61 / 60)
        self.assertEqual(self.check(), "PRIVATE_REVISION_LANE_MISSING")
        # A lane run created at most two minutes before the CI run started followed it (the clocks differ).
        self.ci[0]["updated_at"] = self.stamp(hours=1.5 - 1 / 60)
        self.ci[0]["run_started_at"] = self.stamp(hours=1.5 - 1 / 60)
        self.assertEqual(self.check(), "PRIVATE_REVISION_MATCHES_PIN")
        self.ci[0]["updated_at"] = self.stamp(hours=1.5 - 3 / 60)
        self.ci[0]["run_started_at"] = self.stamp(hours=1.5 - 3 / 60)
        self.assertEqual(self.check(), "PRIVATE_REVISION_LANE_MISSING")
        # Any lane run created since counts, whatever it concluded; with no successful CI run there is nothing to
        # follow.
        self.lane.insert(0, self.lane_run(902, SOURCE, hours=0.5, conclusion="skipped"))
        self.assertEqual(self.check(), "PRIVATE_REVISION_MATCHES_PIN")
        self.lane.pop(0)
        self.ci = []
        self.assertEqual(self.check(), "PRIVATE_REVISION_MATCHES_PIN")

    def test_a_later_updated_at_only_delays_the_missing_check(self):
        """GitHub moves a completed run's `updated_at` (deleting its logs, for one): the lane run its completion created
        still followed it, since that lane run came after the CI run started."""
        # The CI run started 3 hours ago and its completion created a lane run 2.9 hours ago, which settled the pin.
        self.ci[0]["run_started_at"] = self.stamp(hours=3)
        self.lane = [self.lane_run(901, SOURCE, hours=2.9)]
        for updated in (2.9, 2, 1.5, 61 / 60):
            with self.subTest(updated=updated):
                # updated_at moved hours after the lane run was created, and more than the grace ago.
                self.ci[0]["updated_at"] = self.stamp(hours=updated)
                self.assertEqual(self.check(), "PRIVATE_REVISION_MATCHES_PIN")
                self.assertEqual(self.check(RELEASED), "PRIVATE_REVISION_MATCHES_RELEASE")
        # Not settled after all: pending, still not missing.
        self.jobs[901] = self.lane_jobs()
        self.assertEqual(self.check(), "PRIVATE_REVISION_RELEASE_PENDING")

    def test_only_a_lane_run_created_since_the_ci_run_started_follows_it(self):
        self.ci[0]["run_started_at"] = self.stamp(hours=3)
        self.ci[0]["updated_at"] = self.stamp(hours=2.9)
        # The newest lane run was created three minutes before the CI run started, past the allowance: it followed an
        # earlier run, and none followed this one.
        self.lane = [self.lane_run(901, SOURCE, hours=3 + 3 / 60)]
        self.assertEqual(self.check(), "PRIVATE_REVISION_LANE_MISSING")
        self.assertEqual(self.check(RELEASED), "PRIVATE_REVISION_LANE_MISSING")
        # However late its updated_at moved, once that is past the grace.
        self.ci[0]["updated_at"] = self.stamp(hours=61 / 60)
        self.assertEqual(self.check(), "PRIVATE_REVISION_LANE_MISSING")
        # Within the grace from its updated_at the check waits.
        self.ci[0]["updated_at"] = self.stamp(hours=59 / 60)
        self.assertEqual(self.check(), "PRIVATE_REVISION_MATCHES_PIN")
        # One minute before the start is within the allowance for the two clocks.
        self.ci[0]["updated_at"] = self.stamp(hours=2.9)
        self.lane = [self.lane_run(901, SOURCE, hours=3 + 1 / 60)]
        self.assertEqual(self.check(), "PRIVATE_REVISION_MATCHES_PIN")
        # Only the newest successful CI push run is followed: an older one's start does not count.
        self.lane = [self.lane_run(901, SOURCE, hours=3 + 3 / 60)]
        self.ci.append({**self.ci[0], "id": 600, "run_started_at": self.stamp(hours=4)})
        self.assertEqual(self.check(), "PRIVATE_REVISION_LANE_MISSING")

    def test_malformed_answers_are_invalid(self):
        cases = [
            ("lane", {}),
            ("lane", [{**self.lane_run(901, SOURCE, hours=1), "id": "901"}]),
            ("lane", [{**self.lane_run(901, SOURCE, hours=1), "head_sha": SOURCE.upper()}]),
            ("lane", [{**self.lane_run(901, SOURCE, hours=1), "head_branch": "feature"}]),
            ("lane", [{**self.lane_run(901, SOURCE, hours=1), "created_at": "yesterday"}]),
            ("lane", [{**self.lane_run(901, SOURCE, hours=1), "status": None}]),
            ("lane", OSError("synthetic-private-host")),
            ("ci", [{**self.ci[0], "updated_at": None}]),
            ("ci", [{key: value for key, value in self.ci[0].items() if key != "run_started_at"}]),
            ("ci", [{**self.ci[0], "run_started_at": None}]),
            ("ci", [{**self.ci[0], "run_started_at": "yesterday"}]),
            # Read up front: within the grace, and on an older run.
            ("ci", [{**self.ci[0], "updated_at": self.stamp(hours=0.5), "run_started_at": None}]),
            ("ci", [self.ci[0], {**self.ci[0], "id": 600, "run_started_at": None}]),
            ("ci", [{**self.ci[0], "event": "workflow_dispatch"}]),
            ("jobs", {901: {"jobs": [{"conclusion": "success"}]}}),
            ("jobs", {901: {}}),
            ("gitlinks", {SOURCE: PINNED.upper()}),
        ]
        for name, value in cases:
            with self.subTest(name=name, value=value):
                original = getattr(self, name)
                setattr(self, name, value)
                try:
                    self.assertEqual(self.check(), "PRIVATE_REVISION_RECORD_INVALID")
                finally:
                    setattr(self, name, original)
        self.jobs[901] = self.lane_jobs()
        self.active = {("ci.yml", "queued"): [{"id": "950", "run_number": 12, "event": "push", "status": "queued"}]}
        self.assertEqual(self.check(), "PRIVATE_REVISION_RECORD_INVALID")


class PublicOutput(unittest.TestCase):
    def run_main(self, outcome, variable=""):
        arguments = []

        def check(*args, **kwargs):
            arguments.append(kwargs)
            if isinstance(outcome, Exception):
                raise outcome
            return outcome

        stdout, stderr = io.StringIO(), io.StringIO()
        argv = ["private_revision.py", "--source-root", ".", "--catalog-file", "synthetic.json"]
        with (
            patch.object(private_revision, "check", side_effect=check),
            patch("sys.argv", argv),
            patch.dict("os.environ", {"PRIVATE_LANE": variable, "GITHUB_REPOSITORY": REPOSITORY}),
            contextlib.redirect_stdout(stdout),
            contextlib.redirect_stderr(stderr),
        ):
            status = private_revision.main()
        self.arguments = arguments
        return status, stdout.getvalue() + stderr.getvalue()

    def test_only_fixed_codes_reach_the_log(self):
        self.assertEqual(self.run_main("PRIVATE_REVISION_MATCHES_PIN"), (0, "::notice::PRIVATE_REVISION_MATCHES_PIN\n"))
        self.assertEqual(
            self.run_main("PRIVATE_REVISION_MATCHES_RELEASE"), (0, "::notice::PRIVATE_REVISION_MATCHES_RELEASE\n")
        )
        self.assertEqual(
            self.run_main(Refused("PRIVATE_REVISION_MISMATCH")), (1, "::error::PRIVATE_REVISION_MISMATCH\n")
        )
        self.assertEqual(
            self.run_main(RuntimeError("https://" + HOST + "/healthz")), (1, "::error::PRIVATE_REVISION_CHECK_FAILED\n")
        )
        self.assertEqual(
            self.run_main(Refused("PRIVATE_REVISION_LANE_MISSING")), (1, "::error::PRIVATE_REVISION_LANE_MISSING\n")
        )

    def test_the_lane_has_yet_to_settle_is_a_warning(self):
        for code in ("PRIVATE_REVISION_RELEASE_DEFERRED", "PRIVATE_REVISION_RELEASE_IN_FLIGHT"):
            with self.subTest(code=code):
                self.assertEqual(self.run_main(Refused(code)), (0, "::warning::" + code + "\n"))
        self.assertEqual(
            private_revision.WARNINGS, ("PRIVATE_REVISION_RELEASE_DEFERRED", "PRIVATE_REVISION_RELEASE_IN_FLIGHT")
        )

    def test_the_check_has_one_path_and_reads_no_repository_variable(self):
        # A leftover PRIVATE_LANE value, whatever it is, changes nothing.
        for value in ("", "old", "new", "New"):
            with self.subTest(value=value):
                self.assertEqual(
                    self.run_main("PRIVATE_REVISION_MATCHES_PIN", value),
                    (0, "::notice::PRIVATE_REVISION_MATCHES_PIN\n"),
                )
                self.assertEqual(self.arguments, [{"repository": REPOSITORY}])
        source = Path(private_revision.__file__).read_text()
        self.assertNotIn("PRIVATE_LANE", source)
        self.assertNotIn("MODE_INVALID", source)


if __name__ == "__main__":
    unittest.main()
