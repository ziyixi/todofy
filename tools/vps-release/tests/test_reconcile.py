"""Typed Actions repair/resume, independent ready evidence and no-op boundaries."""

import json
import stat
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path

import httpx
import test_deploy as support
from evidence import write_evidence
from reconcile import execute
from test_deploy import NAME, TARGETS, TIME, Clock, node, release
from transport import ReleaseFailure
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb
from ziyixi_proto.wire_json import to_wire

REPAIR = "6f58d2d3-18b1-4681-a3bd-742c9b6e57ee"
RESUME = "5bcbb789-0248-4777-b099-c9c2a86b80ea"
REPAIR_NAME = "releases/" + REPAIR
REPAIRED_TARGETS = tuple(replace(x, request_id=REPAIR) for x in TARGETS)


def plan(state="repairable", reason_code=None):
    return pb.ReconcilePlan(
        name="reconcilePlan",
        state=state,
        base_release=NAME,
        base_etag="revision-3",
        fingerprint="f" * 64 if state in {"clean", "repairable"} else None,
        observed_at=TIME,
        reason_code=reason_code,
        changes=(
            pb.ReconcileChange(
                resource_key="platform-observer",
                action="update",
                reason_code="RUNTIME_FIELDS_CHANGED",
            ),
        )
        if state == "repairable"
        else (),
    )


def repaired(phase="ready", error_code=None):
    return replace(
        release(),
        name=REPAIR_NAME,
        request_id=REPAIR,
        targets=REPAIRED_TARGETS,
        source_release=NAME,
        phase=phase,
        error_code=error_code,
    )


def repaired_node():
    value = node()
    workloads = tuple(
        replace(
            x,
            release=replace(
                x.release,
                actual=replace(x.release.actual, request_id=REPAIR),
                desired=replace(x.release.desired, request_id=REPAIR),
            ),
        )
        for x in value.workloads
    )
    return replace(
        value,
        workloads=workloads,
        current_release=replace(value.current_release, name=REPAIR_NAME, request_id=REPAIR),
    )


class ActionRepair(unittest.TestCase):
    def client(self, handler, clock=None):
        return support.ActionDeployment.client(self, handler, clock=clock)

    def test_plan_and_clean_repair_never_write_evidence_or_post(self):
        for operation in ("plan", "repair"):
            requests = []

            def handler(request, requests=requests):
                requests.append(request)
                return httpx.Response(200, json=to_wire(plan("clean")))

            with tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "receipt.json"
                result = execute(self.client(handler), operation, REPAIR, evidence_file=path)
                self.assertFalse(path.exists())
            self.assertEqual(result["state"], "clean")
            # A comparison also reads the host view for its report (here an answer it cannot read); a clean repair
            # needs no hold check.
            self.assertEqual([x.method for x in requests], ["GET"] * (2 if operation == "plan" else 1))
            if operation == "plan":
                self.assertEqual(result["host"], {"read": "DEPLOYMENT_RESPONSE_INVALID"})

    def test_repair_freezes_source_and_writes_only_verified_public_evidence(self):
        requests = []

        def handler(request):
            requests.append(request)
            if request.url.path.endswith("reconcilePlan"):
                return httpx.Response(200, json=to_wire(plan()))
            if request.url.path == "/api/v1/" + NAME:
                return httpx.Response(200, json=to_wire(release()))
            if request.method == "POST":
                self.assertEqual(request.url.path, "/api/v1/" + NAME + ":reconcile")
                self.assertEqual(
                    json.loads(request.content),
                    {
                        "etag": "revision-3",
                        "fingerprint": "f" * 64,
                        "request_id": REPAIR,
                    },
                )
                return httpx.Response(200, json=to_wire(repaired("accepted")))
            if request.url.path.endswith("nodeStatus"):
                return httpx.Response(200, json=to_wire(repaired_node()))
            return httpx.Response(200, json=to_wire(repaired()))

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "receipt.json"
            result = execute(self.client(handler), "repair", REPAIR, evidence_file=path)
            wire = json.loads(path.read_text())
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertEqual(set(wire), {"source_sha", "release", "etag", "phase", "targets"})
            self.assertEqual(wire["release"], REPAIR_NAME)
            self.assertEqual(wire["source_sha"], TARGETS[0].source_sha)
            self.assertTrue(
                all(set(x) == {"workload_key", "source_sha", "image_digest", "request_id"} for x in wire["targets"])
            )
        self.assertEqual(result["source_release"], NAME)
        self.assertEqual(len([x for x in requests if x.method == "POST"]), 1)

    def test_explicit_resume_keeps_the_held_repair_targets_and_operation_identity(self):
        requests = []

        def handler(request):
            requests.append(request)
            if request.method == "POST":
                self.assertEqual(request.url.path, "/api/v1/" + REPAIR_NAME + ":resume")
                self.assertEqual(
                    json.loads(request.content),
                    {"etag": "revision-3", "request_id": RESUME},
                )
                return httpx.Response(200, json=to_wire(repaired("accepted")))
            if request.url.path.endswith("nodeStatus"):
                return httpx.Response(200, json=to_wire(repaired_node()))
            return httpx.Response(
                200,
                json=to_wire(repaired("held") if len(requests) == 1 else repaired()),
            )

        result = execute(self.client(handler), "resume", RESUME, release_name=REPAIR_NAME)
        self.assertEqual((result["release"], result["source_release"]), (REPAIR_NAME, NAME))
        self.assertFalse(any(x.url.path.endswith(":reconcile") for x in requests))

    def test_held_repair_and_manual_plan_never_resume_automatically(self):
        for state in ("manual", "held"):
            posts = []

            def handler(request, posts=posts, state=state):
                if request.url.path.endswith("reconcilePlan"):
                    value = plan("manual_required", "BUSINESS_PAUSED") if state == "manual" else plan()
                elif request.url.path == "/api/v1/" + NAME:
                    value = release()
                else:
                    posts.append(request.url.path)
                    value = repaired("held", "RELEASE_HELD")
                return httpx.Response(200, json=to_wire(value))

            with self.assertRaises(ReleaseFailure):
                execute(self.client(handler), "repair", REPAIR)
            self.assertFalse(any(x.endswith(":resume") for x in posts))

    def test_wrong_actual_digest_cannot_write_a_ready_receipt(self):
        clock = Clock()

        def handler(request):
            if request.url.path.endswith("reconcilePlan"):
                value = plan()
            elif request.url.path == "/api/v1/" + NAME:
                value = release()
            elif request.url.path.endswith("nodeStatus"):
                value = repaired_node()
                workload = value.workloads[0]
                value = replace(
                    value,
                    workloads=(
                        replace(
                            workload,
                            release=replace(
                                workload.release,
                                actual=replace(
                                    workload.release.actual,
                                    image_digest="sha256:" + "d" * 64,
                                ),
                            ),
                        ),
                        *value.workloads[1:],
                    ),
                )
            else:
                value = repaired()
            return httpx.Response(200, json=to_wire(value))

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "receipt.json"
            with self.assertRaisesRegex(ReleaseFailure, "RELEASE_OBSERVATION_TIMEOUT"):
                execute(
                    self.client(handler, clock),
                    "repair",
                    REPAIR,
                    timeout=30,
                    evidence_file=path,
                )
            self.assertFalse(path.exists())

    def test_receipt_refuses_overwrite_and_unready_operation(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "receipt.json"
            path.write_bytes(b"original")
            with self.assertRaisesRegex(ReleaseFailure, "RELEASE_EVIDENCE_WRITE_FAILED"):
                write_evidence(path, repaired())
            self.assertEqual(path.read_bytes(), b"original")
            with self.assertRaisesRegex(ReleaseFailure, "RELEASE_EVIDENCE_INVALID"):
                write_evidence(Path(directory) / "new.json", repaired("held"))

    def test_duplicate_old_release_accepts_verified_ready_repair_without_draining(self):
        requests = []

        def handler(request):
            requests.append(request)
            if request.method == "POST":
                self.assertFalse(request.url.path.endswith(":resume"))
                self.assertFalse(request.url.path.endswith(":reconcile"))
                return httpx.Response(200, json=to_wire(release()))
            if request.url.path.endswith("nodeStatus"):
                return httpx.Response(200, json=to_wire(repaired_node()))
            return httpx.Response(200, json=to_wire(repaired()))

        result = self.client(handler).execute(TARGETS[0].source_sha, {x.workload_key: x.image_digest for x in TARGETS})
        self.assertEqual(result.name, REPAIR_NAME)
        self.assertEqual(len(requests), 3)


def held_node(holding=True):
    """The host view while a host converge attempt holds releases (or after it ended)."""
    converge = pb.HostConverge(
        name="hostConverge",
        request_id="7d3c1a52-5b8e-4d0e-9a51-6f0f3e2b9c11",
        phase="running" if holding else "finished",
        code=None if holding else "CONVERGED",
        audience_sha256="a" * 64,
        create_time=TIME,
        update_time=TIME,
        hold_expire_time="2026-10-03T01:00:00Z" if holding else None,
        agent_request_id="0b6d0a3e-7c8f-4f7e-8a2b-3c4d5e6f7a8b",
    )
    return replace(node(), host=pb.HostStatus(armed=True, converge=converge))


def refused_held():
    return httpx.Response(
        400,
        json={
            "error": {
                "code": 9,
                "message": "synthetic",
                "status": "FAILED_PRECONDITION",
                "details": [
                    {
                        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                        "reason": "HOST_CONVERGE_IN_PROGRESS",
                        "domain": "platform.ziyixi.science",
                    }
                ],
            }
        },
    )


class HostHold(unittest.TestCase):
    """A host converge holds releases: a repair waits for it or answers not_compared, a resume waits or fails, and the
    reconcile never starts or stores a host converge."""

    def client(self, handler, clock=None):
        return support.ActionDeployment.client(self, handler, clock=clock)

    def daemon(self, *, held_views, refusals=0):
        """A repairable plan; the host view holds for `held_views` reads; the reconcile is refused `refusals` times."""
        state = {"views": 0, "refusals": refusals, "plans": 0}
        requests = []

        def handler(request):
            requests.append(request)
            path = request.url.path
            self.assertNotIn("host", path.lower().replace("nodestatus", ""))
            if path.endswith("nodeStatus") and request.url.params.get("view") == "host":
                state["views"] += 1
                return httpx.Response(200, json=to_wire(held_node(state["views"] <= held_views)))
            if path.endswith("reconcilePlan"):
                state["plans"] += 1
                return httpx.Response(200, json=to_wire(plan()))
            if path == "/api/v1/" + NAME:
                return httpx.Response(200, json=to_wire(release()))
            if request.method == "POST":
                if state["refusals"]:
                    state["refusals"] -= 1
                    return refused_held()
                return httpx.Response(200, json=to_wire(repaired("accepted")))
            if path.endswith("nodeStatus"):
                return httpx.Response(200, json=to_wire(repaired_node()))
            return httpx.Response(200, json=to_wire(repaired()))

        return handler, requests, state

    def test_a_repair_waits_for_the_hold_then_reads_the_plan_again(self):
        clock = Clock()
        handler, requests, state = self.daemon(held_views=3)
        result = execute(self.client(handler, clock), "repair", REPAIR)
        self.assertEqual(result["result"], "repaired")
        self.assertEqual(state["plans"], 2)
        self.assertEqual(len([x for x in requests if x.method == "POST"]), 1)

    def test_a_hold_past_the_repair_s_own_budget_is_not_compared_and_not_red(self):
        clock = Clock()
        handler, requests, _ = self.daemon(held_views=10_000)
        result = execute(self.client(handler, clock), "repair", REPAIR)
        self.assertEqual((result["result"], result["reason_code"]), ("not_compared", "HOST_CONVERGE_IN_PROGRESS"))
        self.assertFalse([x for x in requests if x.method == "POST"])
        # It waited no longer than its budget less the repair's reserve.
        self.assertLessEqual(clock.time, 1800 - 900)

    def test_a_repair_refused_for_a_hold_waits_and_retries_the_same_request(self):
        clock = Clock()
        handler, requests, state = self.daemon(held_views=0, refusals=2)
        result = execute(self.client(handler, clock), "repair", REPAIR)
        self.assertEqual(result["result"], "repaired")
        posts = [x for x in requests if x.method == "POST"]
        self.assertEqual(len(posts), 3)
        self.assertEqual({json.loads(x.content)["request_id"] for x in posts}, {REPAIR})
        self.assertEqual(state["plans"], 3)

    def test_an_explicit_resume_waits_for_the_hold_and_fails_when_its_budget_ends(self):
        # The hold ends after three host views; with a short budget it outlasts the resume.
        for budget, held_views in ((1800, 3), (120, 10_000)):
            clock = Clock()
            state = {"views": 0}
            requests = []

            def handler(request, state=state, requests=requests, held_views=held_views):
                requests.append(request)
                held = state["views"] < held_views
                if request.url.params.get("view") == "host":
                    state["views"] += 1
                    return httpx.Response(200, json=to_wire(held_node(held)))
                if request.method == "POST":
                    return refused_held() if held else httpx.Response(200, json=to_wire(repaired("accepted")))
                if request.url.path.endswith("nodeStatus"):
                    return httpx.Response(200, json=to_wire(repaired_node()))
                return httpx.Response(200, json=to_wire(repaired("held") if held else repaired()))

            with self.subTest(budget=budget):
                client = self.client(handler, clock)
                if budget < 1800:
                    with self.assertRaisesRegex(ReleaseFailure, "^HOST_CONVERGE_IN_PROGRESS$"):
                        execute(client, "resume", RESUME, timeout=budget, release_name=REPAIR_NAME)
                else:
                    result = execute(client, "resume", RESUME, timeout=budget, release_name=REPAIR_NAME)
                    self.assertEqual(result["release"], REPAIR_NAME)
                    posts = [x for x in requests if x.method == "POST"]
                    self.assertEqual({json.loads(x.content)["request_id"] for x in posts}, {RESUME})
                self.assertFalse(any(x.url.path.endswith(":reconcile") for x in requests))

    def test_a_comparison_reports_the_host_and_never_starts_a_converge(self):
        def handler(request):
            if request.url.params.get("view") == "host":
                return httpx.Response(200, json=to_wire(held_node(False)))
            return httpx.Response(200, json=to_wire(plan("clean")))

        result = execute(self.client(handler), "plan", REPAIR)
        self.assertEqual(
            result["host"],
            {"armed": True, "intent": False, "converge": "finished", "code": "CONVERGED", "holding": False},
        )
        source = (Path(__file__).absolute().parents[1] / "reconcile.py").read_text()
        for method in ("SetHostIntent", "StartHostConverge", "hostConverge:start", "hostIntent:set"):
            self.assertNotIn(method, source)
