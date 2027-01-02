"""Synthetic private output cannot carry messages, identities or counts into public logs."""

import json
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import jobkit
import private_diagnostics as diagnostics


def event(**changes):
    return {
        "event": "private_ingress_collector_logs_probe",
        "phase": "verification",
        "available": True,
        "current": {
            "available": True,
            "line_count": 17,
            "codes": {"STORAGE_RECOVERY_REQUIRED": 1},
            "exception_classes": {"duckdb_memory": 1},
            "durable_failures": {"causes": {"local_io": 1}},
            "traceback_count": 1,
        },
        "previous": {"available": False},
        **changes,
    }


class PrivateDiagnosticsTests(unittest.TestCase):
    def project(self, content):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "private.log"
            path.write_bytes(content)
            return diagnostics.project(path)

    def test_phase_and_log_generation_remain_separate_and_deduplicated(self):
        before, current = event(phase="before_rollout"), event()
        before["previous"] = before["current"]
        result = self.project((json.dumps(before) + "\n" + json.dumps(current) + "\n" + json.dumps(current)).encode())
        expected = {
            (phase, tail, code)
            for phase, tail in (
                ("BEFORE_ROLLOUT", "ACTIVE_LOG"),
                ("BEFORE_ROLLOUT", "PRIOR_LOG"),
                ("VERIFICATION", "ACTIVE_LOG"),
            )
            for code in (
                "DATABASE_MEMORY",
                "LOCAL_IO",
                "RECOVERY_REQUIRED",
                "TRACEBACK_PRESENT",
            )
        }
        self.assertEqual(result, expected)

    def test_unknown_fields_and_exception_messages_never_leave_the_boundary(self):
        value = event(secret="secret-canary https://private.invalid SELECT * FROM secret")
        value["current"]["exception_classes"]["secret-canary"] = 1
        value["current"]["codes"]["secret-canary"] = 1
        self.assertEqual(diagnostics.observations(value), diagnostics.observations(event()))
        for changes in (
            {"phase": "secret-canary"},
            {"phase": []},
            {"event": "secret-canary"},
            {"available": 1},
            {"current": "secret-canary"},
        ):
            with self.subTest(changes=changes):
                self.assertFalse(self.project((json.dumps(event(**changes)) + "\n").encode()))

    def test_boolean_unbounded_and_wrong_type_counts_are_rejected(self):
        for invalid in (True, False, -1, 18, 101, "1", None, {}, []):
            value = event()
            value["current"].update(
                exception_classes={"duckdb_memory": invalid},
                codes={"STORAGE_RECOVERY_REQUIRED": invalid},
                durable_failures={"causes": {"local_io": invalid}},
                traceback_count=invalid,
            )
            with self.subTest(invalid=invalid):
                self.assertFalse(diagnostics.observations(value))
        for invalid in (True, -1, 101, "17", None):
            value = event()
            value["current"]["line_count"] = invalid
            self.assertFalse(diagnostics.observations(value))

    def test_malformed_overlarge_and_partial_lines_do_not_hide_later_safe_observations(
        self,
    ):
        safe = json.dumps(event()).encode()
        content = b'{"event":\n\xff\n' + b"x" * 65537 + safe + b"\n" + safe + b"\n{"
        self.assertEqual(self.project(content), diagnostics.observations(event()))
        self.assertFalse(diagnostics.project("/missing/private-canary"))

    def test_runtime_auth_probe_projects_allowlisted_codes_and_drops_secrets(self):
        probe = {
            "event": "private_runtime_auth_probe",
            "phase": "verification",
            "codes": [
                "ORIGIN_UNAUTHENTICATED",
                "TOKEN_COOKIE_PRESENT",
                "POD_IAT_ERROR",
                "secret-canary https://private.invalid",
            ],
        }
        self.assertEqual(
            self.project((json.dumps(probe) + "\n").encode()),
            {
                ("VERIFICATION", "AUTH_PROBE", "ORIGIN_UNAUTHENTICATED"),
                ("VERIFICATION", "AUTH_PROBE", "TOKEN_COOKIE_PRESENT"),
                ("VERIFICATION", "AUTH_PROBE", "POD_IAT_ERROR"),
            },
        )
        for bad_codes in (
            [],
            "ORIGIN_UNAUTHENTICATED",
            {"code": "ORIGIN_UNAUTHENTICATED"},
            [1],
            ["ORIGIN_UNAUTHENTICATED"] * 33,
        ):
            with self.subTest(bad_codes=bad_codes):
                self.assertFalse(diagnostics.observations({**probe, "codes": bad_codes}))

    def test_release_admission_exposes_only_fixed_flags_and_a_public_reason(self):
        observed = {
            "event": "private_release_admission",
            "admitted": False,
            "observed": True,
            "bypass": False,
            "reason": "collection_active",
            "bypass_reason": "private-canary",
        }
        for reason in ("collection_active", "research_execution_active", "release_locked", "administration_pending"):
            self.assertEqual(
                diagnostics.observations(observed | {"reason": reason}),
                {("RELEASE", "private_release_admission", "admitted=false observed=true bypass=false reason=busy")},
            )
        for field in ("admitted", "observed", "bypass", "reason"):
            self.assertEqual(diagnostics.observations(observed | {field: "private-canary"}), set())
            self.assertEqual(diagnostics.observations(observed | {field: None}), set())

    def test_release_retry_projects_fixed_codes(self):
        cases = (
            (
                {"dependency": "registry", "operation": "read", "reason": "http_503", "attempt": 1},
                "REGISTRY_READ_HTTP_503",
            ),
            (
                {"dependency": "registry", "operation": "login", "reason": "command", "attempt": 2},
                "REGISTRY_LOGIN_COMMAND",
            ),
            ({"dependency": "worker", "operation": "read", "reason": "timeout", "attempt": 9}, "WORKER_READ_TIMEOUT"),
        )
        for fields, code in cases:
            with self.subTest(code=code):
                retry = {"event": "private_release_retry", **fields}
                self.assertEqual(diagnostics.observations(retry), {("RELEASE", "RETRY", code)})
                # A phase or unknown extra fields change nothing and never leave the boundary.
                noisy = {**retry, "phase": "verification", "url": "https://private.invalid/secret-canary"}
                self.assertEqual(diagnostics.observations(noisy), {("RELEASE", "RETRY", code)})

    def test_release_retry_rejects_unknown_values(self):
        retry = {
            "event": "private_release_retry",
            "dependency": "registry",
            "operation": "read",
            "reason": "http_503",
            "attempt": 1,
        }
        for changes in (
            {"dependency": "secret-canary"},
            {"dependency": "REGISTRY"},
            {"dependency": ["registry"]},
            {"operation": "write"},
            {"operation": None},
            {"reason": "http_404"},
            {"reason": "https://private.invalid/secret-canary"},
            {"reason": "http_503 secret-canary"},
            {"attempt": 0},
            {"attempt": 10},
            {"attempt": -1},
            {"attempt": True},
            {"attempt": "1"},
            {"attempt": 1.0},
            {"attempt": None},
        ):
            with self.subTest(changes=changes):
                self.assertFalse(diagnostics.observations({**retry, **changes}))
        for missing in ("dependency", "operation", "reason", "attempt"):
            with self.subTest(missing=missing):
                event = dict(retry)
                del event[missing]
                self.assertFalse(diagnostics.observations(event))

    def test_retry_duplicates_collapse(self):
        def line(attempt, reason="http_503"):
            return json.dumps(
                {
                    "event": "private_release_retry",
                    "dependency": "registry",
                    "operation": "read",
                    "reason": reason,
                    "attempt": attempt,
                }
            )

        content = "\n".join([line(1), line(2), line(3), line(1), line(1, "timeout")]) + "\n"
        self.assertEqual(
            self.project(content.encode()),
            {
                ("RELEASE", "RETRY", "REGISTRY_READ_HTTP_503"),
                ("RELEASE", "RETRY", "REGISTRY_READ_TIMEOUT"),
            },
        )

    def test_release_retry_notice_shape(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "private.log"
            path.write_text(
                json.dumps(
                    {
                        "event": "private_release_retry",
                        "dependency": "registry",
                        "operation": "read",
                        "reason": "http_503",
                        "attempt": 1,
                        "host": "private.invalid",
                    }
                )
                + "\n"
            )
            result = subprocess.run(
                [sys.executable, str(Path(diagnostics.__file__)), str(path)],
                capture_output=True,
                text=True,
                check=False,
            )
        self.assertEqual(
            (result.returncode, result.stdout, result.stderr),
            (0, "::notice::PRIVATE_DIAGNOSTIC=RELEASE,RETRY,REGISTRY_READ_HTTP_503\n", ""),
        )

    def test_every_code_of_the_job_framework_is_a_step(self):
        declared = Path(__file__).absolute().parents[3] / "packages/go-jobkit/durable/job.go"
        codes = re.findall(r'^\t\t"([a-z_]+)":', declared.read_text(encoding="utf-8"), re.MULTILINE)
        self.assertIn("job_busy", codes)
        self.assertEqual(sorted(codes), sorted(diagnostics.JOB_FRAMEWORK_CODES))
        for code in codes:
            with self.subTest(code=code):
                self.assertEqual(
                    diagnostics.observations({"event": "private_step", "step": "job_" + code, "outcome": "failed"}),
                    {("STEP", "JOB_" + code.upper(), "FAILED")},
                )

    def test_operation_steps_project_only_fixed_names_and_outcomes(self):
        """A private operation's progress leaves the boundary as STEP,<STEP>,<OUTCOME>; any other value stays."""
        self.assertEqual(
            diagnostics.observations({"event": "private_step", "step": "rollout", "outcome": "ok", "extra": "x"}),
            {("STEP", "ROLLOUT", "OK")},
        )
        self.assertEqual(
            diagnostics.observations({"event": "private_step", "step": "access_boundary", "outcome": "failed"}),
            {("STEP", "ACCESS_BOUNDARY", "FAILED")},
        )
        self.assertEqual(
            diagnostics.observations({"event": "private_step", "step": "gateway_health", "outcome": "failed"}),
            {("STEP", "GATEWAY_HEALTH", "FAILED")},
        )
        for step in (
            "oidc_client",
            "oidc_secret",
            "owner",
            "service_tokens",
            "repo_key",
            "image",
            "restore",
            "archive_layout",
            "replica",
            "weekly",
            "structure",
            "job_job_busy",
            "job_upload_refused",
            "job_restore_pending",
            "job_workspace_diverged",
            "job_tags_unreadable",
            "job_tag_failed",
            "job_tag_snapshot_missing",
            "job_object_refused",
            "job_chain_broken",
            "job_digest_mismatch",
            "job_text_missing",
            "job_notes_unavailable",
            "job_replica_unavailable",
            "job_deadline",
            "job_internal",
            "job_no_reason",
            "job_still_copying",
            "job_still_pruning",
            "job_still_retiring",
            "job_still_running",
        ):
            with self.subTest(step=step):
                self.assertEqual(
                    diagnostics.observations({"event": "private_step", "step": step, "outcome": "failed"}),
                    {("STEP", step.upper(), "FAILED")},
                )
        # Every code of the job kit leaves the boundary as a step at once (a code the kit adds is known here); the
        # private jobs' own list repeats none of them.
        for code in jobkit.FAILURE_CODES:
            with self.subTest(code=code):
                self.assertEqual(
                    diagnostics.observations({"event": "private_step", "step": "job_" + code, "outcome": "failed"}),
                    {("STEP", "JOB_" + code.upper(), "FAILED")},
                )
        self.assertFalse(set(diagnostics.PRIVATE_JOB_CODES) & set(jobkit.FAILURE_CODES))
        self.assertEqual(len(diagnostics.JOB_CODES), len(set(diagnostics.JOB_CODES)))
        for changes in (
            {"step": "synthetic-private-name"},
            {"step": "job_synthetic"},
            {"step": "job_store_busy"},
            {"step": "ROLLOUT"},
            {"outcome": "done"},
            {"step": ["rollout"]},
            {"outcome": None},
        ):
            with self.subTest(changes=changes):
                self.assertFalse(
                    diagnostics.observations({"event": "private_step", "step": "rollout", "outcome": "ok", **changes})
                )

    def test_cluster_scope_and_failed_commands_project_fixed_codes(self):
        """The private cluster session's scope and failed commands leave the boundary only as fixed words; the
        command's exit status, budget and anything else stay behind."""
        for scope in ("administrator", "administration", "rehearsal", "release"):
            with self.subTest(scope=scope):
                self.assertEqual(
                    diagnostics.observations({"event": "k3s_identity", "scope": scope, "host": "private.invalid"}),
                    {("K3S", "SCOPE", scope.upper())},
                )
        failure = {
            "event": "k3s_kubectl_failure",
            "operation": "patch",
            "reason": "permission",
            "exit_code": 1,
            "timed_out": False,
            "timeout_seconds": 360,
        }
        self.assertEqual(diagnostics.observations(failure), {("K3S", "FAILURE", "PATCH_PERMISSION")})
        self.assertEqual(
            diagnostics.observations({**failure, "operation": "apply_kustomize", "reason": "progress_deadline"}),
            {("K3S", "FAILURE", "APPLY_KUSTOMIZE_PROGRESS_DEADLINE")},
        )
        for changes in (
            {"scope": "cluster-admin"},
            {"scope": "REHEARSAL"},
            {"scope": None},
            {"event": "k3s_identity", "scope": ["rehearsal"]},
        ):
            with self.subTest(changes=changes):
                self.assertFalse(diagnostics.observations({"event": "k3s_identity", **changes}))
        for changes in (
            {"operation": "exec"},
            {"operation": "secret-canary"},
            {"reason": "Forbidden: secret-canary"},
            {"reason": None},
            {"operation": ["patch"]},
        ):
            with self.subTest(changes=changes):
                self.assertFalse(diagnostics.observations({**failure, **changes}))
        content = "\n".join(
            json.dumps(item)
            for item in (
                {"event": "k3s_identity", "scope": "rehearsal"},
                failure,
                failure,
                {**failure, "operation": "get"},
            )
        )
        self.assertEqual(
            self.project(content.encode() + b"\n"),
            {
                ("K3S", "SCOPE", "REHEARSAL"),
                ("K3S", "FAILURE", "PATCH_PERMISSION"),
                ("K3S", "FAILURE", "GET_PERMISSION"),
            },
        )

    def test_token_claim_comparison_projects_only_the_result_and_rule_names(self):
        """The check's comparison of the issued token with the cluster's policy leaves the boundary as the result,
        whether the token is the administration workflow's, and the names of the rules that did not match."""
        claims = {
            "repository_id": True,
            "repository_owner_id": True,
            "repository": True,
            "ref": True,
            "environment": True,
            "job_workflow_ref": True,
            "administration_dispatch": True,
        }
        report = {
            "event": "k3s_actions_claim_metadata",
            "claim_matches": claims,
            "issuer_matches": True,
            "audience_matches": True,
            "matches": True,
            "administrator": True,
        }
        self.assertEqual(
            diagnostics.observations(report),
            {("K3S", "CLAIMS", "MATCH"), ("K3S", "CLAIMS", "ADMINISTRATOR")},
        )
        mismatch = {
            **report,
            "claim_matches": {**claims, "administration_dispatch": False, "ref": False},
            "audience_matches": False,
            "matches": False,
            "administrator": False,
        }
        self.assertEqual(
            diagnostics.observations(mismatch),
            {
                ("K3S", "CLAIMS", "MISMATCH"),
                ("K3S", "CLAIMS", "ADMINISTRATION_DISPATCH_MISMATCH"),
                ("K3S", "CLAIMS", "REF_MISMATCH"),
                ("K3S", "CLAIMS", "AUDIENCE_MISMATCH"),
            },
        )
        # Unknown rule names, values and malformed reports stay behind.
        self.assertEqual(
            diagnostics.observations(
                {**report, "claim_matches": {"secret-canary": False, "ref": "refs/heads/other"}, "sub": "repo:x"}
            ),
            {("K3S", "CLAIMS", "MATCH"), ("K3S", "CLAIMS", "ADMINISTRATOR")},
        )
        for changes in ({"matches": "true"}, {"matches": None}, {"claim_matches": ["ref"]}, {"claim_matches": None}):
            with self.subTest(changes=changes):
                self.assertFalse(diagnostics.observations({**report, **changes}))
        self.assertEqual(
            self.project(json.dumps(mismatch).encode() + b"\n"),
            diagnostics.observations(mismatch),
        )


if __name__ == "__main__":
    unittest.main()
