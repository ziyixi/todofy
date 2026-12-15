"""The release ledger (deployment/store.py) against contracts/release-ledger-v2: Lean exports traces of calls (create,
the controller's checkpoints, holds and rollbacks, resume, reconcile), each with the answer and the ledger expected
after it. Each trace replays on a fresh Store, calling it the way the controller and the release client do, and the
answer, every release (with the source it deploys and, once it went back, the one it was created with), the active and
newest release and each workload's deployed source must match after every call. Synthetic identities only."""

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from personal_cloud.deployment.store import Record, Store
from ziyixi_proto.rpc_status import RpcError


def contract() -> Path:
    """The contract's directory: in the runfiles (the test's cwd), where Bazel builds cases.json, or in a checkout.
    Never through the resolved source file: the cases are built, not committed."""
    for root in (Path.cwd(), Path(__file__).parents[3]):
        if (root / "contracts/release-ledger-v2/cases.json").is_file():
            return root / "contracts/release-ledger-v2"
    raise FileNotFoundError("contracts/release-ledger-v2/cases.json: build //contracts/release-ledger-v2:cases")


CASES = json.loads((contract() / "cases.json").read_text())
WORKLOADS = CASES["workloads"]


def uuid(n: int) -> str:
    return f"00000000-0000-4000-8000-{n:012d}"


def body(request: int, workloads: list[int], source: int) -> dict:
    """The frozen body Controller.create and Controller.reconcile store: targets sorted by workload."""
    return {
        "request_id": uuid(request),
        "targets": [
            {"workload_key": key, "source_sha": f"{source:040x}", "request_id": uuid(request)}
            for key in sorted(WORKLOADS[w] for w in workloads)
        ],
    }


def etag(release: int, revision: int) -> str:
    return Record(uuid(release), {}, "", "", revision, "", "", "", ()).etag


def call(store: Store, step: dict) -> Record:
    match step["call"]:
        case "create":
            return store.create(uuid(step["release"]), body(step["request"], step["workloads"], step["source"]))
        case "checkpoint":
            # Controller._next: only ever the active release.
            record = store.active()
            assert record is not None, "the contract checkpoints only an active release"
            store.checkpoint(record.identity, step["phase"], step["checkpoint"])
            return record
        case "hold":
            # Controller._hold: the active release stops at the checkpoint it reached.
            record = store.active()
            assert record is not None, "the contract holds only an active release"
            store.checkpoint(record.identity, step["phase"], record.checkpoint, error_code="RELEASE_HELD")
            return record
        case "resume":
            return store.resume(uuid(step["release"]), etag(step["release"], step["revision"]), uuid(step["request"]))
        case "roll_back":
            # Controller._roll_back: the admission key is the controller's, not the ledger's.
            release = uuid(step["release"])
            return store.roll_back(release, etag(step["release"], step["revision"]), "", step["checkpoint"])
        case "reconcile":
            request = {
                "request_id": uuid(step["request"]),
                "name": "releases/" + uuid(step["release"]),
                "etag": etag(step["release"], step["revision"]),
            }
            repair = step["repair"]
            # Controller.reconcile: an earlier receipt answers first, then the store's own checks.
            previous = store.reconcile_receipt(request)
            if previous is not None:
                return previous
            return store.reconcile(request, repair and body(step["request"], repair["workloads"], repair["source"]))
    raise ValueError(step["call"])


def source(body: dict) -> int:
    """The one source a body's targets deploy."""
    [sha] = {target["source_sha"] for target in body["targets"]}
    return int(sha, 16)


def ledger(store: Store, step: dict, named: set[int]) -> dict:
    releases = []
    for release, *_ in step["releases"]:
        record = store.get(uuid(release))
        base = int(record.source_release.removeprefix("releases/").rsplit("-", 1)[1]) if record.source_release else None
        created = record.body.get("rolled_back_from")
        releases.append(
            [
                release,
                record.phase,
                record.checkpoint,
                record.revision,
                base,
                source(record.body),
                created and source(created),
            ]
        )
    missing = []
    for release in sorted(named - {release for release, *_ in step["releases"]}):
        try:
            store.get(uuid(release))
        except RpcError as error:
            missing.append(error.reason)
    active, latest = store.active(), store.latest()
    return {
        "releases": releases,
        "absent": missing,
        "active": active and int(active.identity.rsplit("-", 1)[1]),
        "latest": latest and int(latest.identity.rsplit("-", 1)[1]),
        "accepted": sorted(
            [WORKLOADS.index(target["workload_key"]), int(target["source_sha"], 16)]
            for target in store.accepted_targets(set(WORKLOADS))
        ),
    }


class ReleaseLedgerContract(unittest.TestCase):
    def setUp(self) -> None:
        # One creation time for every release: the newest is the last inserted (the store's rowid tiebreak).
        clock = patch("personal_cloud.deployment.store.now", return_value="2026-10-02T12:00:00Z")
        clock.start()
        self.addCleanup(clock.stop)

    def test_cases_have_every_answer(self) -> None:
        self.assertEqual(CASES["contract"], "release-ledger-v2")
        self.assertEqual(CASES["release"], ["id", "phase", "checkpoint", "revision", "base", "source", "from"])
        answers = {step["answer"].get("error", "ok") for case in CASES["cases"] for step in case["steps"]}
        calls = {(step["call"], step["answer"].get("error", "ok")) for case in CASES["cases"] for step in case["steps"]}
        self.assertLessEqual(
            {("roll_back", "ok"), ("roll_back", "RELEASE_NOT_HELD"), ("roll_back", "ETAG_MISMATCH")}, calls
        )
        self.assertLessEqual(
            {
                "ok",
                "RELEASE_CONFLICT",
                "RELEASE_HELD",
                "RELEASE_NOT_FOUND",
                "ETAG_MISMATCH",
                "RELEASE_NOT_HELD",
                "RESUME_CONFLICT",
                "RECONCILE_CONFLICT",
                "RECONCILE_PLAN_CHANGED",
            },
            answers,
        )

    def test_every_trace_matches_after_every_call(self) -> None:
        wrong = []
        for case in CASES["cases"]:
            with tempfile.TemporaryDirectory() as directory:
                store = Store(Path(directory) / "ledger.sqlite3")
                named: set[int] = set()
                for index, step in enumerate(case["steps"]):
                    # Every identity a call names, and the one a repair would create, is checked present or absent.
                    named |= {step["release"]} if "release" in step else set()
                    named |= {step["request"]} if step["call"] == "reconcile" and step["repair"] else set()
                    answer: dict[str, object]
                    try:
                        answer = {"ok": int(call(store, step).identity.rsplit("-", 1)[1])}
                    except RpcError as error:
                        answer = {"error": error.reason}
                    actual = {"answer": answer, **ledger(store, step, named)}
                    expected = {
                        "answer": step["answer"],
                        "releases": step["releases"],
                        "absent": ["RELEASE_NOT_FOUND"] * len(named - {release for release, *_ in step["releases"]}),
                        "active": step["active"],
                        "latest": step["latest"],
                        "accepted": sorted(step["accepted"]),
                    }
                    if actual != expected:
                        wrong.append(f"case {case['id']} call {index} ({step['call']}): {actual} != {expected}")
                        break
        self.assertEqual(wrong[:5], [])


if __name__ == "__main__":
    unittest.main()
