"""deploy-state reads GitHub's records, compares the variables and commits only a changed record."""

import base64
import hashlib
import json
import tempfile
import unittest
from datetime import UTC, datetime
from pathlib import Path
from typing import ClassVar

import state
from api import ReleaseError
from deployments import VPS_UNITS

REPO = "owner/cloud"
BASE = "/repos/owner/cloud"
NOW = datetime(2026, 12, 14, 12, 0, tzinfo=UTC)
A, B, C = "a" * 40, "b" * 40, "c" * 40


class FakeApi:
    """Answers GET paths from `answers` (an exception is raised) and keeps every write."""

    def __init__(self, answers: dict[str, object]) -> None:
        self.answers = answers
        self.reads: list[str] = []
        self.writes: list[tuple[str, str, object]] = []
        self.write_errors: list[ReleaseError] = []

    def call(self, path: str, *, method: str = "GET", body: object = None) -> object:
        if method != "GET":
            self.writes.append((method, path, body))
            if self.write_errors:
                raise self.write_errors.pop(0)
            if path.endswith("/git/trees"):
                return {"sha": "1" * 40}
            if path.endswith("/git/commits"):
                return {"sha": "2" * 40}
            return {}
        self.reads.append(path)
        answer = self.answers.get(path, ReleaseError("PROVIDER_HTTP_404"))
        if isinstance(answer, Exception):
            raise answer
        return answer


def receipt(identifier: int, sha: str, payload: dict | None = None) -> dict:
    return {
        "id": identifier,
        "sha": sha,
        "created_at": "2026-12-14T10:00:00Z",
        "payload": payload or {"format": "personal-cloud-release-v1", "workers": [{"script": "x", "version_id": "v"}]},
    }


def deployments(unit: str, records: list[dict], environment: str = "production") -> dict[str, object]:
    if environment == "private":
        return {f"{BASE}/deployments?environment=private&per_page={state.STATUS_READS}": records}
    task = "website-release" if unit == "website" else "deploy:" + unit
    return {f"{BASE}/deployments?environment=production&task={task}&per_page={state.RECEIPTS}": records}


def statuses(identifier: int, states: list[str]) -> dict[str, object]:
    return {
        f"{BASE}/deployments/{identifier}/statuses?per_page=10": [
            {"state": name, "created_at": "2026-12-14T11:0" + str(index) + ":00Z", "log_url": "https://run/" + name}
            for index, name in enumerate(states)
        ]
    }


def deploy_state_branch(desired: dict) -> dict[str, object]:
    """The deploy-state branch holding this desired.json."""
    text = json.dumps(desired)
    blob = state.blob_sha(text)
    return {
        f"{BASE}/git/ref/heads/deploy-state": {"object": {"sha": "a" * 40}},
        f"{BASE}/git/commits/{'a' * 40}": {"tree": {"sha": "b" * 40}},
        f"{BASE}/git/trees/{'b' * 40}?recursive=1": {"tree": [{"path": "desired.json", "type": "blob", "sha": blob}]},
        f"{BASE}/git/blobs/{blob}": {"content": base64.b64encode(text.encode()).decode()},
    }


class Variables(unittest.TestCase):
    def test_the_repository_file_declares_valid_variables(self):
        declared = state.load_declared()
        self.assertIn("VPS_DEPLOY_ENABLED", declared)
        self.assertEqual(declared["OPS_FIX_GRANT_PUBLIC_KEY"].digest, "required")
        self.assertEqual(declared["DASHBOARD_PASSKEY_REGISTRATION_UNTIL"].scope, "environment")

    def test_a_declaration_needs_exactly_one_of_value_and_digest(self):
        for table in (
            'scope = "repository"\nwhy = "w"',
            'scope = "repository"\nvalue = "x"\ndigest = "required"\nwhy = "w"',
            'scope = "repository"\ndigest = "sometimes"\nwhy = "w"',
            'scope = "organization"\nvalue = "x"\nwhy = "w"',
            'scope = "repository"\nvalue = "x"',
            'scope = "repository"\ndigest = "optional"\npast_instant = true\nwhy = "w"',
            'scope = "repository"\nvalue = "x"\nextra = 1\nwhy = "w"',
        ):
            with self.subTest(table=table), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "variables.toml"
                path.write_text("[variables.SWITCH]\n" + table + "\n")
                with self.assertRaisesRegex(state.StateError, "DECLARED_VARIABLE_INVALID"):
                    state.load_declared(path)

    def test_values_match_exactly_or_through_their_equivalents(self):
        window = state.Variable("W", "environment", value="closed", same=("",), past_instant=True)
        self.assertTrue(state.matches(window, "closed", NOW))
        self.assertTrue(state.matches(window, "", NOW))
        self.assertTrue(state.matches(window, "2026-12-14T11:59:59Z", NOW))
        self.assertFalse(state.matches(window, "2026-12-14T12:30:00Z", NOW))
        self.assertFalse(state.matches(window, "2026-13-14T11:00:00Z", NOW))
        self.assertFalse(state.matches(window, "open", NOW))
        switch = state.Variable("S", "repository", value="true")
        self.assertFalse(state.matches(switch, "", NOW))
        self.assertFalse(state.matches(switch, "2026-12-14T11:59:59Z", NOW))

    def test_keys_are_recorded_as_digests_and_drift_is_named(self):
        declared = {
            "KEY": state.Variable("KEY", "repository", digest="required"),
            "CERT": state.Variable("CERT", "environment", digest="optional"),
            "SWITCH": state.Variable("SWITCH", "repository", value="false"),
        }
        environ = {"DEPLOY_STATE_VAR_KEY": "", "DEPLOY_STATE_VAR_CERT": "pem", "DEPLOY_STATE_VAR_SWITCH": "true"}
        records, drift = state.observe_variables(declared, environ, NOW)
        self.assertEqual(drift, ["KEY", "SWITCH"])
        self.assertEqual(records["KEY"], {"scope": "repository", "sha256": None, "state": "drift"})
        self.assertEqual(records["CERT"]["sha256"], hashlib.sha256(b"pem").hexdigest())
        self.assertNotIn("pem", json.dumps(records))
        self.assertEqual(
            records["SWITCH"], {"scope": "repository", "value": "true", "expected": "false", "state": "drift"}
        )

    def test_a_variable_the_workflow_does_not_pass_fails(self):
        declared = {"SWITCH": state.Variable("SWITCH", "repository", value="false")}
        with self.assertRaisesRegex(state.StateError, "VARIABLE_NOT_PASSED"):
            state.observe_variables(declared, {}, NOW)


class Releases(unittest.TestCase):
    def test_the_newest_verified_receipt_is_what_runs(self):
        api = FakeApi(
            deployments("tasks", [receipt(3, C), receipt(2, B), receipt(1, A)])
            | statuses(3, ["pending"])
            | statuses(2, ["inactive", "success"])
        )
        found = state.release(api, REPO, "tasks")
        self.assertEqual(found["source"], B)
        self.assertEqual(found["verified_at"], "2026-12-14T11:01:00Z")
        self.assertEqual(found["run"], "https://run/success")
        self.assertEqual(found["kind"], "worker")
        self.assertEqual(found["versions"], {"x": "v"})
        self.assertEqual(found["unverified"]["source"], C)
        self.assertEqual(found["unverified"]["state"], "pending")
        self.assertNotIn(f"{BASE}/deployments/1/statuses?per_page=10", api.reads)

    def test_a_vps_receipt_records_its_release_and_images(self):
        payload = {
            "format": "personal-cloud-release-v1",
            "runtime": {
                "release": "releases/00000000-0000-4000-8000-000000000000",
                "targets": [{"workload_key": "newsletter", "image_digest": "sha256:" + "d" * 64}],
            },
        }
        api = FakeApi(deployments("platform", [receipt(5, A, payload)]) | statuses(5, ["success"]))
        found = state.release(api, REPO, "platform")
        self.assertEqual(found["kind"], "vps")
        self.assertEqual(found["release"], payload["runtime"]["release"])
        self.assertEqual(found["images"], {"newsletter": "sha256:" + "d" * 64})
        self.assertNotIn("unverified", found)

    def test_the_website_receipt_records_its_code_and_content(self):
        payload = {"task": "website-release", "identity": {"codeSha": B, "contentHash": "e" * 64}}
        api = FakeApi(deployments("website", [receipt(6, A, payload)]) | statuses(6, ["success", "in_progress"]))
        found = state.release(api, REPO, "website")
        self.assertEqual((found["kind"], found["source"], found["code"]), ("website", A, B))
        self.assertEqual(found["content"], "e" * 64)
        other = FakeApi(deployments("website", [receipt(6, A)]))
        self.assertEqual(state.release(other, REPO, "website"), {"state": "none"})

    def test_records_of_other_formats_and_units_without_receipts(self):
        other = {"id": 9, "sha": A, "payload": {}}
        api = FakeApi(deployments("links", [other]))
        self.assertEqual(state.release(api, REPO, "links"), {"state": "none"})
        failed = FakeApi(deployments("links", [receipt(4, A)]) | statuses(4, ["failure"]))
        self.assertEqual(state.release(failed, REPO, "links")["unverified"]["state"], "failure")

    @staticmethod
    def lane(runs: list[tuple[int, str, str, list[tuple[str, str | None]]]]) -> dict[str, object]:
        """Lane runs on main (id, status, conclusion, jobs), newest last, as GitHub lists them newest first."""
        path = f"{BASE}/actions/workflows/private-deploy.yml/runs?branch=main&per_page={state.LANE_PAGE}"
        answers: dict[str, object] = {
            **deployments("", [], "private"),
            path: {
                "workflow_runs": [
                    {
                        "id": identifier,
                        "head_branch": "main",
                        "status": status,
                        "conclusion": conclusion or None,
                        "created_at": f"2026-12-14T1{identifier % 10}:00:00Z",
                        "updated_at": f"2026-12-14T1{identifier % 10}:30:00Z",
                        "html_url": f"https://run/{identifier}",
                    }
                    for identifier, status, conclusion, _ in reversed(runs)
                ]
            },
        }
        for identifier, _, _, jobs in runs:
            answers[f"{BASE}/actions/runs/{identifier}/jobs?filter=latest&per_page=100"] = {
                "jobs": [{"name": name, "conclusion": conclusion} for name, conclusion in jobs]
            }
        return answers

    def test_the_private_application_runs_what_the_lane_last_settled(self):
        settled = [("Private lane source " + B, "success"), ("Admit the private release", "success")]
        settled.append(("Private lane settled", "success"))
        runs = [
            (31, "completed", "success", settled),
            (32, "completed", "skipped", []),
            # Stopped by select: no source, nothing decided.
            (33, "completed", "success", [("Select the private lane run", "success")]),
        ]
        api = FakeApi(self.lane(runs))
        found = state.private_release(api, REPO)
        self.assertEqual(
            found, {"kind": "private", "source": B, "verified_at": "2026-12-14T11:30:00Z", "run": "https://run/31"}
        )
        self.assertNotIn(f"{BASE}/actions/runs/32/jobs?filter=latest&per_page=100", api.reads)

    def test_a_newer_lane_run_in_flight_deferred_or_failed_is_unverified(self):
        settled = [("Private lane source " + A, "success"), ("Private lane settled", "success")]
        later = [("Private lane source " + B, "success"), ("Admit the private release", "success")]
        cases = {
            "in_progress": [(41, "completed", "failure", later), (42, "in_progress", "", later)],
            "failure": [(41, "completed", "success", later), (42, "completed", "cancelled", later)],
            "deferred": [(42, "completed", "success", [*later, ("Private lane deferred", "success")])],
        }
        for decision, newer in cases.items():
            with self.subTest(decision=decision):
                found = state.private_release(FakeApi(self.lane([(40, "completed", "success", settled), *newer])), REPO)
                self.assertEqual(found["source"], A)
                ended = {"ended_at": "2026-12-14T12:30:00Z"} if decision == "failure" else {}
                self.assertEqual(
                    found["unverified"],
                    {"source": B, "state": decision, "created_at": "2026-12-14T12:00:00Z", "run_id": 42, **ended},
                )

    def test_without_a_settled_lane_run_in_reach_the_newest_release_record_stands_in(self):
        record = {"id": 7, "sha": A, "payload": {"closures": {"x": "y"}}}
        failed = [("Private lane source " + B, "success")]
        runs = [(50 + index, "completed", "failure", failed) for index in range(state.LANE_JOB_READS + 1)]
        runs[0] = (
            50,
            "completed",
            "success",
            [("Private lane source " + C, "success"), ("Private lane settled", "success")],
        )
        api = FakeApi(self.lane(runs) | deployments("", [record], "private") | statuses(7, ["success"]))
        found = state.private_release(api, REPO)
        self.assertEqual(
            {key: value for key, value in found.items() if key != "unverified"},
            {"kind": "private", "source": A, "verified_at": "2026-12-14T11:00:00Z"},
        )
        self.assertEqual((found["unverified"]["state"], found["unverified"]["run_id"]), ("failure", 56))

    def test_private_release_carries_validated_opaque_units_and_workflows(self):
        settled = [("Private lane source " + B, "success"), ("Private lane settled", "success")]
        unit_a, unit_b, wf_a = "0123456789abcdef", "fedcba9876543210", "abcdef0123456789"
        record = {
            "id": 9,
            "sha": B,
            "payload": {
                "units": {
                    unit_a: {
                        "source": A,
                        "desired": B,
                        "verified_at": "2026-12-14T09:00:00Z",
                        "run_id": "410",
                        "action": "held",
                        "reason": "hold",
                        "duration_s": 0,
                        "extra_leaked_text": "never kept",
                    },
                    unit_b: {
                        "source": B,
                        "desired": B,
                        "verified_at": "2026-12-14T11:25:00Z",
                        "run_id": "411",
                        "action": "released",
                        "reason": "changed",
                        "duration_s": 18,
                    },
                    "not-a-hex-key": {"source": B, "action": "released", "reason": "changed"},
                    "1111111111111111": {"source": B, "action": "released", "reason": "FREE TEXT!"},
                },
                "workflows": {
                    wf_a: {"conclusion": "success", "at": "2026-12-14T08:00:00Z", "title": "dropped"},
                    "bad-wf-key": {"conclusion": "failure", "at": "2026-12-14T08:00:00Z"},
                },
            },
        }
        api = FakeApi(
            self.lane([(31, "completed", "success", settled)])
            | deployments("", [record], "private")
            | statuses(9, ["success"])
        )
        found = state.private_release(api, REPO)
        self.assertEqual(
            found["private_units"],
            {
                unit_a: {
                    "source": A,
                    "desired": B,
                    "verified_at": "2026-12-14T09:00:00Z",
                    "run_id": "410",
                    "action": "held",
                    "reason": "hold",
                    "duration_s": 0,
                },
                unit_b: {
                    "source": B,
                    "desired": B,
                    "verified_at": "2026-12-14T11:25:00Z",
                    "run_id": "411",
                    "action": "released",
                    "reason": "changed",
                    "duration_s": 18,
                },
            },
        )
        self.assertEqual(found["private_workflows"], {wf_a: {"conclusion": "success", "at": "2026-12-14T08:00:00Z"}})
        self.assertEqual(found["released_source"], B)

    def test_a_private_application_the_newest_release_left_unchanged_keeps_its_row(self):
        def row(action: str, reason: str, source: str) -> dict:
            return {"source": source, "desired": B, "action": action, "reason": reason}

        rows = {
            "0123456789abcdef": row("released", "changed", B),
            "1111111111111111": row("unchanged", "unchanged", A),
            "fedcba9876543210": row("unchanged", "unchanged", C),
        }
        rows["3333333333333333"] = row("deferred", "busy", A)
        words = {"2222222222222222": row("skipped", "x", A), "4444444444444444": row("unknown", "x", A)}
        record = {"id": 9, "sha": B, "payload": {"units": rows | words}}
        api = FakeApi(self.lane([]) | deployments("", [record], "private") | statuses(9, ["success"]))
        # A successful batch may still owe one unit. Other actions are not part of the receipt contract.
        self.assertEqual(state.private_release(api, REPO)["private_units"], rows)

    def test_two_verified_receipts_of_one_commit_are_no_retry(self):
        api = FakeApi(
            deployments("tasks", [receipt(8, A), receipt(7, A)])
            | statuses(8, ["success"])
            | statuses(7, ["inactive", "success"])
        )
        self.assertNotIn("attempt", state.release(api, REPO, "tasks"))

    def test_units_are_the_manifests_release_units_and_the_vps_receipts(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "tasks").mkdir()
            (root / "tasks/app.toml").write_text('id = "tasks"\n[[workers]]\nconfig = "tasks/wrangler.toml"\n')
            self.assertEqual(state.units(root), sorted({*VPS_UNITS, "tasks"}))


class Checks(unittest.TestCase):
    def runs(self, workflow: str, status: str, runs: list[dict]) -> dict[str, object]:
        page = state.RECONCILE_PAGE if workflow == "personal-cloud-reconcile.yml" else state.RUN_PAGE
        del status  # the listing is not filtered: the record picks the completed or successful runs itself
        path = f"{BASE}/actions/workflows/{workflow}/runs?branch=main&per_page={page}"
        return {path: {"workflow_runs": runs}}

    def test_main_runs_that_decided(self):
        run = {"head_sha": A, "event": "push", "updated_at": "t", "html_url": "https://run"}
        api = FakeApi(
            self.runs(
                "ci.yml",
                "completed",
                [run | {"conclusion": "cancelled", "id": 9}, run | {"conclusion": "success", "id": 8}],
            )
            | {
                f"{BASE}/actions/runs/8/jobs?per_page=100": {
                    "jobs": [
                        {"name": "Changes", "conclusion": "success"},
                        {"name": "tasks deploy / ${{ inputs.app }} receipt only", "conclusion": "skipped"},
                        {"name": "tasks deploy / tasks production release", "conclusion": "success"},
                        {"name": "Model Router deploy / model-router production release", "conclusion": "failure"},
                        {"name": "Model Router deploy / ${{ inputs.app }} receipt only", "conclusion": "skipped"},
                        {"name": "Codex gateway deploy", "conclusion": "skipped"},
                        {"name": "Platform deploy", "conclusion": "success"},
                        {"name": "Dashboard deploy", "conclusion": None},
                        {"name": "Elsewhere deploy", "conclusion": "success"},
                        {"name": "Platform deploy bundle", "conclusion": "success"},
                    ]
                },
                f"{BASE}/actions/workflows/ci.yml/runs?branch=main&per_page={state.PENDING_PAGE}": {
                    "workflow_runs": [
                        {"id": 11, "status": "in_progress", "head_sha": C, "run_started_at": "s", "html_url": "u"},
                        {"id": 10, "status": "queued", "head_sha": B},
                        {"id": 9, "status": "completed", "conclusion": "cancelled"},
                    ]
                },
            }
            | self.runs(
                "personal-cloud-reconcile.yml",
                "completed",
                [
                    run | {"conclusion": "skipped", "id": 1},
                    run | {"conclusion": "success", "id": 2},
                    run | {"conclusion": "success", "id": 6},
                    run | {"conclusion": "failure", "id": 3, "head_sha": B},
                ],
            )
            | {
                # Superseded: the comparison found a newer main under its lock and compared nothing.
                f"{BASE}/actions/runs/6/jobs?per_page=100": {
                    "jobs": [
                        {
                            "name": state.INFRA_JOB,
                            "conclusion": "success",
                            "steps": [{"name": state.INFRA_COMPARE, "conclusion": "skipped"}],
                        },
                        {"name": state.INFRA_RESULT, "conclusion": "success"},
                    ]
                }
            }
            | {
                f"{BASE}/actions/runs/2/jobs?per_page=100": {
                    "jobs": [{"name": state.INFRA_RESULT, "conclusion": "skipped"}]
                }
            }
            | {
                f"{BASE}/actions/runs/3/jobs?per_page=100": {
                    "jobs": [
                        {
                            "name": state.INFRA_JOB,
                            "conclusion": "success",
                            "steps": [{"name": state.INFRA_COMPARE, "conclusion": "success"}],
                        },
                        {"name": state.INFRA_RESULT, "conclusion": "failure"},
                    ]
                }
            }
            | self.runs("infra-apply.yml", "success", [])
            | deploy_state_branch({"units": {"infra": {"applied": {"source": B, "verified_at": "t", "run": "u"}}}})
        )
        known = {"tasks", "model-router", "codex-gateway", "platform", "dashboard"}
        found = state.checks(api, REPO, known)
        self.assertEqual(found["ci"]["conclusion"], "success")
        # A unit's most telling job: a failed release beats its skipped receipt-only variant; other names are no unit.
        self.assertEqual(
            found["ci"]["deploy_jobs"],
            {"codex-gateway": "skipped", "model-router": "failure", "platform": "success", "tasks": "success"},
        )
        self.assertEqual(found["ci_pending"], {"source": C, "started_at": "s", "run": "u"})
        self.assertEqual(found["reconcile"]["source"], B)
        self.assertEqual(found["reconcile"]["infrastructure"], "failure")
        self.assertEqual(found["reconcile"]["comparison"], "success")
        self.assertIsNone(found["infra_apply"])
        self.assertEqual(
            found["infra_auto_apply"],
            {"source": B, "event": None, "conclusion": "success", "finished_at": "t", "run": "u"},
        )
        # A plan that was held applied nothing.
        held = {"source": B, "verified_at": "t", "run": "u", "held": True}
        api.answers |= deploy_state_branch({"units": {"infra": {"applied": held}}})
        self.assertEqual(state.checks(api, REPO)["infra_auto_apply"]["conclusion"], "skipped")
        # Before Deploy applied anything itself there is none.
        api.answers |= deploy_state_branch({"units": {"infra": {"source": A}}})
        self.assertIsNone(state.checks(api, REPO)["infra_auto_apply"])
        self.assertNotIn(f"{BASE}/actions/runs/1/jobs?per_page=100", api.reads)
        # GitHub's status-filtered run listing lags the runs: no listing asks for one.
        self.assertEqual([path for path in api.reads if "status=" in path], [])


class Publish(unittest.TestCase):
    FILES: ClassVar[dict[str, str]] = {"README.md": "x\n", "releases.json": "{}\n"}

    def branch(self, files: dict[str, str]) -> dict[str, object]:
        return {
            f"{BASE}/git/ref/heads/deploy-state": {"object": {"sha": A}},
            f"{BASE}/git/commits/{A}": {"tree": {"sha": B}},
            f"{BASE}/git/trees/{B}?recursive=1": {
                "tree": [{"path": path, "type": "blob", "sha": state.blob_sha(text)} for path, text in files.items()]
            },
        }

    def test_blob_identity_is_gits(self):
        self.assertEqual(state.blob_sha("hello\n"), "ce013625030ba8dba906f756967f9e9ca394464a")

    def test_the_first_record_creates_the_orphan_branch(self):
        api = FakeApi({})
        self.assertEqual(state.publish(api, REPO, self.FILES, "m"), "2" * 40)
        [tree, commit, ref] = api.writes
        self.assertEqual([entry["path"] for entry in tree[2]["tree"]], ["README.md", "releases.json"])
        self.assertEqual(commit[2]["parents"], [])
        self.assertEqual(ref, ("POST", f"{BASE}/git/refs", {"ref": "refs/heads/deploy-state", "sha": "2" * 40}))

    def test_an_unchanged_record_commits_nothing(self):
        api = FakeApi(self.branch(self.FILES))
        self.assertIsNone(state.publish(api, REPO, self.FILES, "m"))
        self.assertEqual(api.writes, [])

    def test_a_change_or_a_left_over_file_moves_the_branch_forward_only(self):
        for held in ({"README.md": "x\n", "releases.json": "{ }\n"}, self.FILES | {"old.json": "{}\n"}):
            with self.subTest(held=sorted(held)):
                api = FakeApi(self.branch(held))
                self.assertEqual(state.publish(api, REPO, self.FILES, "m"), "2" * 40)
                self.assertEqual(api.writes[1][2]["parents"], [A])
                self.assertEqual(
                    api.writes[2], ("PATCH", f"{BASE}/git/refs/heads/deploy-state", {"sha": "2" * 40, "force": False})
                )

    def test_the_other_writers_file_is_carried_over_by_its_blob(self):
        desired = {"desired.json": "{}\n"}
        api = FakeApi(self.branch(self.FILES | desired | {"old.json": "{}\n"}))
        self.assertEqual(state.publish(api, REPO, self.FILES, "m", keep=state.DESIRED_FILES), "2" * 40)
        self.assertEqual(
            api.writes[0][2]["tree"][0], {"path": "README.md", "mode": "100644", "type": "blob", "content": "x\n"}
        )
        self.assertIn(
            {"path": "desired.json", "mode": "100644", "type": "blob", "sha": state.blob_sha("{}\n")},
            api.writes[0][2]["tree"],
        )
        self.assertNotIn("old.json", [entry["path"] for entry in api.writes[0][2]["tree"]])
        unchanged = FakeApi(self.branch(self.FILES | desired))
        self.assertIsNone(state.publish(unchanged, REPO, self.FILES, "m", keep=state.DESIRED_FILES))
        self.assertEqual(unchanged.writes, [])

    def test_the_units_recorded_before_are_read_from_the_branch(self):
        text = json.dumps({"units": {"model-router": {"source": A}}})
        blob = f"{BASE}/git/blobs/{state.blob_sha(text)}"
        branch = self.branch({"releases.json": text})
        content = {"content": base64.b64encode(text.encode()).decode()}
        self.assertEqual(state.recorded_units(FakeApi(branch | {blob: content}), REPO), {"model-router": {"source": A}})
        for answers in ({}, branch | {blob: {"content": "e30="}}, branch | {blob: []}):
            with self.subTest(answers=len(answers)):
                self.assertEqual(state.recorded_units(FakeApi(answers), REPO), {})

    def test_a_concurrent_commit_is_read_again(self):
        api = FakeApi(self.branch({}))
        api.write_errors = [ReleaseError("PROVIDER_HTTP_422")]
        self.assertEqual(state.publish(api, REPO, self.FILES, "m"), "2" * 40)
        self.assertEqual(api.reads.count(f"{BASE}/git/ref/heads/deploy-state"), 2)
        failing = FakeApi(self.branch({}))
        failing.write_errors = [ReleaseError("PROVIDER_HTTP_500")]
        with self.assertRaisesRegex(ReleaseError, "PROVIDER_HTTP_500"):
            state.publish(failing, REPO, self.FILES, "m")


class Settings(unittest.TestCase):
    """A newly recorded release starts the workflow whose setting may have waited for it."""

    IMAGE = "sha256:" + "1" * 64

    def units(self, router: str | None, newsletter: str | None) -> dict:
        return {"model-router": {"source": router}, "newsletter": {"images": {"newsletter": newsletter}}}

    def test_only_a_reader_that_changed_starts_its_workflow(self):
        live = self.units(A, self.IMAGE)
        for before, now, expected in (
            (live, live, []),
            (live, self.units(B, self.IMAGE), ["settings.yml"]),
            (live, self.units(A, "sha256:" + "2" * 64), ["content-config.yml"]),
            # The first record knows no earlier version; a unit without a verified receipt names none now.
            ({}, live, ["content-config.yml", "settings.yml"]),
            (live, self.units(None, None), []),
            (live, {"platform": None}, []),
        ):
            with self.subTest(before=before, now=now):
                self.assertEqual(state.settings_to_publish(before, now), expected)


class Main(unittest.TestCase):
    def test_publishing_needs_the_variables_and_a_repository(self):
        self.assertEqual(state.main(["--publish"], {"GITHUB_REPOSITORY": REPO, "GITHUB_TOKEN": "t"}), 2)
        self.assertEqual(state.main([], {"GITHUB_REPOSITORY": "not a repository", "GITHUB_TOKEN": "t"}), 2)


if __name__ == "__main__":
    unittest.main()
